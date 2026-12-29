import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const firebaseConfigPath = path.join(__dirname, 'firebase-applet-config.json');
const firebaseConfig = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf8'));

const OWNER_EMAIL = 'amjad.pro.use@gmail.com';
const INITIAL_EDITOR_EMAIL = 'amj.gxg@gmail.com';

if (!getApps().length) {
  initializeApp({ projectId: firebaseConfig.projectId });
}

const adminAuth = getAuth();
const adminDb = getFirestore(firebaseConfig.firestoreDatabaseId);

async function ensureInitialEditorSeeded() {
  try {
    const markerRef = adminDb.collection('settings').doc('bootstrap');
    const markerSnap = await markerRef.get();
    if (markerSnap.exists && markerSnap.data()?.initialEditorSeeded === true) {
      return;
    }
    const editorRef = adminDb.collection('editors').doc(INITIAL_EDITOR_EMAIL);
    const editorSnap = await editorRef.get();
    const batch = adminDb.batch();
    if (!editorSnap.exists) {
      batch.set(editorRef, {
        email: INITIAL_EDITOR_EMAIL,
        role: 'editor',
        label: 'Owner Secondary Account',
        grantedBy: 'system-bootstrap',
        grantedAt: Date.now(),
      });
    }
    batch.set(
      markerRef,
      { initialEditorSeeded: true, seededAt: Date.now() },
      { merge: true }
    );
    await batch.commit();
  } catch (err) {
    console.warn('Initial editor seed skipped:', err?.message || err);
  }
}

let seedPromise = null;
function triggerInitialEditorSeed() {
  if (!seedPromise) {
    seedPromise = ensureInitialEditorSeeded();
  }
  return seedPromise;
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

// ==================== AUTH MIDDLEWARE ====================
async function verifyPublisherRequest(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return { ok: false, status: 401, error: 'Missing Authorization Bearer token' };
  }
  const idToken = header.slice(7).trim();
  if (!idToken) {
    return { ok: false, status: 401, error: 'Empty token' };
  }

  let decoded;
  try {
    decoded = await adminAuth.verifyIdToken(idToken);
  } catch {
    return { ok: false, status: 401, error: 'Invalid or expired ID token' };
  }

  const email = (decoded.email || '').toLowerCase();
  if (decoded.email_verified === true && email === OWNER_EMAIL) {
    await triggerInitialEditorSeed();
    return { ok: true, uid: decoded.uid, email, role: 'owner' };
  }

  if (decoded.email_verified === true && email) {
    try {
      await triggerInitialEditorSeed();
      const editorSnap = await adminDb.collection('editors').doc(email).get();
      if (editorSnap.exists && editorSnap.data()?.role === 'editor') {
        return { ok: true, uid: decoded.uid, email, role: 'editor' };
      }
    } catch (err) {
      console.error('Editor lookup failed:', err?.message || err);
    }
  }

  return { ok: false, status: 403, error: 'Account is not authorized as a library publisher' };
}

// ==================== AMAZON METADATA PARSING ====================
const ALLOWED_AMAZON_HOST = /^(?:www\.|m\.|smile\.)?amazon\.[a-z.]{2,10}$|^(?:a\.co|amzn\.to|amzn\.eu)$/i;

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseAmazonUrlMeta(rawUrl) {
  let parsed;
  try {
    const normalized = /^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : `https://${rawUrl.trim()}`;
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!ALLOWED_AMAZON_HOST.test(parsed.hostname)) return null;

  const fullUrl = parsed.toString();
  const asinMatch = fullUrl.match(/(?:\/dp\/|\/gp\/product\/|\/product\/|\/ASIN\/)([A-Z0-9]{10})/i);
  const asin = asinMatch ? asinMatch[1].toUpperCase() : '';

  let currency = '$';
  if (/amazon\.sa/i.test(parsed.hostname)) currency = 'SAR ';
  else if (/amazon\.ae/i.test(parsed.hostname)) currency = 'AED ';
  else if (/amazon\.co\.uk/i.test(parsed.hostname)) currency = '£';
  else if (/amazon\.(de|fr|es|it|nl|be)/i.test(parsed.hostname)) currency = '€';
  else if (/amazon\.in/i.test(parsed.hostname)) currency = '₹';
  else if (/amazon\.cn|amazon\.co\.jp/i.test(parsed.hostname)) currency = '¥';

  const isKindleHint = /kindle|ebook|digital-text/i.test(fullUrl);
  let slugTitle = '';
  const slugMatch = parsed.pathname.match(/^\/([^/]+)\/(?:dp|gp)\//i);
  if (slugMatch && slugMatch[1] && !/^(dp|gp|product|s)$/i.test(slugMatch[1])) {
    try {
      slugTitle = decodeURIComponent(slugMatch[1]).replace(/[-_]+/g, ' ').trim();
    } catch {
      slugTitle = slugMatch[1].replace(/[-_]+/g, ' ').trim();
    }
  }

  const cleanUrl = asin && !/^(a\.co|amzn\.)/i.test(parsed.hostname)
    ? `https://${parsed.hostname}/dp/${asin}`
    : fullUrl;

  return { url: cleanUrl, rawUrl: fullUrl, hostname: parsed.hostname, asin, currency, isKindleHint, slugTitle };
}

function guessCategoryKey(text) {
  const s = String(text || '').toLowerCase();
  if (/(color|colour|coloring|activity|workbook|puzzle|maze|tracing|تلوين|أنشطة|نشاط)/i.test(s)) return 'coloring_activity';
  if (/(child|kid|bedtime|story|storybook|ages?\s*[0-9]|picture book|empathy|volcano|أطفال|قصة|قصص|تربوية)/i.test(s)) return 'children_stories';
  if (/(islam|muslim|quran|ramadan|prophet|moral|values|character|إسلام|قيم|أخلاق|تربية)/i.test(s)) return 'values_heritage';
  if (/(psycholog|mindset|habit|anxiety|anger|self-help|self-growth|mental|therapy|نفس|تطوير الذات|غضب)/i.test(s)) return 'psychology';
  if (/(health|medical|medicine|doctor|nutrition|wellness|anatomy|صحة|طبي|طب|علاج)/i.test(s)) return 'health_medical';
  if (/(science|math|history|learn|guide|study|handbook|education|تعليم|معرف|علم|دليل)/i.test(s)) return 'educational';
  return 'literature';
}

function extractFromRawText(rawText, currency = '$') {
  const text = String(rawText || '').replace(/\r/g, '\n');
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  let title = '';
  let author = '';
  let paperbackPrice = '';
  let kindlePrice = '';
  let pages = '';
  let age = '';
  let isbn = '';
  let bookLang = '';
  let published = '';

  const isbn13 = text.match(/ISBN-13\s*[:\s]*([0-9-]{13,17})/i) || text.match(/\b(97[89][-\s]?[0-9]{1,5}[-\s]?[0-9]{1,7}[-\s]?[0-9]{1,7}[-\s]?[0-9])\b/);
  if (isbn13) isbn = isbn13[1].replace(/\s+/g, '');

  const pagesMatch = text.match(/(?:Print length|Paperback|Hardcover|عدد الصفحات)\s*[:\s]*([0-9]{1,4})\s*(?:pages|صفحة)?/i)
    || text.match(/\b([0-9]{2,4})\s*(?:pages|صفحة)\b/i);
  if (pagesMatch) pages = pagesMatch[1];

  const ageMatch = text.match(/(?:Reading age|Ages?|الفئة العمرية)\s*[:\s]*([0-9]+\s*[–-]\s*[0-9]+\s*(?:years?|سنوات)?|[0-9]+\+\s*(?:years?)?)/i);
  if (ageMatch) age = ageMatch[1].trim();

  const langMatch = text.match(/(?:Language|اللغة)\s*[:\s]*(English|Arabic|French|German|Chinese|Hindi|Spanish|العربية|الإنجليزية)/i);
  if (langMatch) bookLang = langMatch[1].trim();

  const pubMatch = text.match(/(?:Publication date|Published|تاريخ النشر)[^\n]*?\b(19[89][0-9]|20[0-3][0-9])\b/i);
  if (pubMatch) published = pubMatch[1];

  const authorMatch = text.match(/(?:by|Author|تأليف)\s+([A-Z\u0600-\u06FF][^\n(|,]{1,60}?)(?:\s*\((?:Author|Illustrator)\)|\n|$)/i);
  if (authorMatch) author = authorMatch[1].trim();

  const pbPriceMatch = text.match(/(?:Paperback|Hardcover|غلاف ورقي)[\s\S]{0,60}?([$€£₹¥]\s?[0-9]+(?:[.,][0-9]{2})?|(?:SAR|AED|USD|EUR|GBP)\s?[0-9]+(?:[.,][0-9]{2})?)/i);
  if (pbPriceMatch) paperbackPrice = pbPriceMatch[1].replace(/\s+/g, ' ').trim();

  const kdPriceMatch = text.match(/(?:Kindle|eBook|كيندل)[\s\S]{0,60}?([$€£₹¥]\s?[0-9]+(?:[.,][0-9]{2})?|(?:SAR|AED|USD|EUR|GBP)\s?[0-9]+(?:[.,][0-9]{2})?)/i);
  if (kdPriceMatch) kindlePrice = kdPriceMatch[1].replace(/\s+/g, ' ').trim();

  if (!paperbackPrice && !kindlePrice) {
    const anyPrice = text.match(/([$€£₹¥]\s?[0-9]+(?:[.,][0-9]{2})?|(?:SAR|AED|USD|EUR|GBP)\s?[0-9]+(?:[.,][0-9]{2})?)/i);
    if (anyPrice) paperbackPrice = anyPrice[1].trim();
  }

  for (const line of lines) {
    if (line.length >= 4 && line.length <= 180 && !/^(amazon|skip to|deliver to|search|returns|cart|books|kindle|paperback)/i.test(line)) {
      title = line.replace(/\s*[:|–-]\s*Amazon\.[a-z.]+.*$/i, '').trim();
      break;
    }
  }

  const descCandidates = lines.filter((l) => l.length > 70 && l !== title && !/^(ISBN|Publisher|Language|Print length|Dimensions|Best Sellers Rank|Customer Reviews)/i.test(l));
  const description = descCandidates.slice(0, 3).join('\n\n').slice(0, 1200);

  return {
    title,
    author,
    description,
    paperbackPrice,
    kindlePrice,
    pages,
    age,
    isbn,
    bookLang,
    published,
    categoryKey: guessCategoryKey(`${title} ${description}`),
    currency,
  };
}

function parseAmazonHtml(html, meta) {
  if (!html || /Robot Check|Enter the characters you see below|api-services-support@amazon/i.test(html)) {
    return null;
  }

  const getMeta = (prop) => {
    const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i'))
      || html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, 'i'));
    return m ? decodeHtmlEntities(m[1]) : '';
  };

  let title = '';
  const productTitle = html.match(/id=["']productTitle["'][^>]*>([\s\S]*?)<\/span>/i);
  if (productTitle) title = decodeHtmlEntities(productTitle[1].replace(/<[^>]+>/g, ''));
  if (!title) title = getMeta('og:title').replace(/\s*[:|–-]\s*Amazon\.[a-z.]+.*$/i, '').trim();
  if (!title) {
    const tMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (tMatch) title = decodeHtmlEntities(tMatch[1]).replace(/\s*[:|–-]\s*Amazon\.[a-z.]+.*$/i, '').trim();
  }

  let author = '';
  const authorSpan = html.match(/class=["'][^"']*author[^"']*["'][\s\S]{0,400}?<a[^>]*>([\s\S]*?)<\/a>/i);
  if (authorSpan) author = decodeHtmlEntities(authorSpan[1].replace(/<[^>]+>/g, ''));

  let coverUrl = '';
  const imgDynamic = html.match(/data-a-dynamic-image=["']([^"']+)["']/i);
  if (imgDynamic) {
    try {
      const obj = JSON.parse(decodeHtmlEntities(imgDynamic[1]));
      const urls = Object.keys(obj).filter((u) => /^https:\/\//i.test(u));
      if (urls.length) coverUrl = urls[urls.length - 1];
    } catch {}
  }
  if (!coverUrl) {
    const landingImg = html.match(/id=["'](?:landingImage|imgBlkFront|ebooksImgBlkFront)["'][^>]+src=["'](https:\/\/[^"']+)["']/i);
    if (landingImg) coverUrl = landingImg[1];
  }
  if (!coverUrl) {
    const ogImg = getMeta('og:image');
    if (/^https:\/\//i.test(ogImg)) coverUrl = ogImg;
  }

  let description = '';
  const descBlock = html.match(/id=["']bookDescription_feature_div["'][\s\S]{0,3000}?<span[^>]*>([\s\S]*?)<\/span>/i);
  if (descBlock) {
    description = decodeHtmlEntities(descBlock[1].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).slice(0, 1500);
  }
  if (!description) description = getMeta('og:description') || getMeta('description');

  const plainText = decodeHtmlEntities(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, '\n'));
  const textParsed = extractFromRawText(plainText, meta.currency);

  return {
    title: title || textParsed.title,
    author: author || textParsed.author,
    description: description || textParsed.description,
    coverUrl,
    paperbackPrice: textParsed.paperbackPrice,
    kindlePrice: textParsed.kindlePrice,
    pages: textParsed.pages,
    age: textParsed.age,
    isbn: textParsed.isbn,
    bookLang: textParsed.bookLang,
    published: textParsed.published,
    categoryKey: guessCategoryKey(`${title} ${description}`),
  };
}

// ==================== API ROUTES ====================
app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/owner-status', async (req, res) => {
  const auth = await verifyPublisherRequest(req);
  if (!auth.ok) {
    return res.status(auth.status).json({ authorized: false, error: auth.error });
  }
  res.json({ authorized: true, role: auth.role, uid: auth.uid });
});

app.post('/api/amazon-autofill', async (req, res) => {
  const auth = await verifyPublisherRequest(req);
  if (!auth.ok) {
    return res.status(auth.status).json({ ok: false, error: auth.error });
  }

  const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  const pastedText = typeof req.body?.pastedText === 'string' ? req.body.pastedText.trim() : '';

  if (pastedText && !rawUrl) {
    const parsed = extractFromRawText(pastedText, '$');
    return res.json({ ok: true, source: 'paste', data: parsed });
  }

  const meta = rawUrl ? parseAmazonUrlMeta(rawUrl) : null;
  if (rawUrl && !meta) {
    return res.status(400).json({ ok: false, error: 'Please provide a valid Amazon book URL.' });
  }

  if (pastedText) {
    const parsed = extractFromRawText(pastedText, meta?.currency || '$');
    return res.json({ ok: true, source: 'paste', meta, data: parsed });
  }

  // Parallel fetch: Google Books + Amazon HTML with strict timeouts
  const gbQuery = meta.asin
    ? `isbn:${meta.asin}`
    : meta.slugTitle
      ? encodeURIComponent(meta.slugTitle)
      : '';

  const gbPromise = gbQuery
    ? fetch(`https://www.googleapis.com/books/v1/volumes?q=${gbQuery}&maxResults=1`, {
        signal: AbortSignal.timeout(6000),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d?.items?.[0]?.volumeInfo || null)
        .catch(() => null)
    : Promise.resolve(null);

  const amazonPromise = fetch(meta.url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(7000),
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9,ar;q=0.8',
    },
  })
    .then((r) => (r.ok ? r.text() : ''))
    .then((html) => parseAmazonHtml(html, meta))
    .catch(() => null);

  const [gbBook, amazonData] = await Promise.all([gbPromise, amazonPromise]);

  const isbnFromGb = gbBook?.industryIdentifiers?.find((x) => x.type === 'ISBN_13')?.identifier
    || gbBook?.industryIdentifiers?.[0]?.identifier
    || '';

  const merged = {
    title: amazonData?.title || gbBook?.title || meta.slugTitle || '',
    author: amazonData?.author || (Array.isArray(gbBook?.authors) ? gbBook.authors.join(', ') : ''),
    description: amazonData?.description || gbBook?.description || '',
    paperbackPrice: amazonData?.paperbackPrice || '',
    kindlePrice: amazonData?.kindlePrice || '',
    pages: amazonData?.pages || (gbBook?.pageCount ? String(gbBook.pageCount) : ''),
    age: amazonData?.age || '',
    isbn: amazonData?.isbn || isbnFromGb,
    bookLang: amazonData?.bookLang || (gbBook?.language ? gbBook.language.toUpperCase() : ''),
    published: amazonData?.published || (gbBook?.publishedDate ? String(gbBook.publishedDate).slice(0, 4) : ''),
    coverUrl: amazonData?.coverUrl || (gbBook?.imageLinks?.thumbnail ? gbBook.imageLinks.thumbnail.replace(/^http:/i, 'https:').replace('&edge=curl', '') : ''),
    categoryKey: amazonData?.categoryKey || guessCategoryKey(`${gbBook?.title || meta.slugTitle} ${gbBook?.description || ''}`),
  };

  const complete = Boolean(amazonData && (amazonData.title || amazonData.paperbackPrice || amazonData.kindlePrice));
  return res.json({
    ok: true,
    complete,
    source: complete ? 'amazon' : gbBook ? 'google-books' : 'url-slug',
    meta,
    data: merged,
  });
});

// ==================== STATIC ASSETS ====================
const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir, { maxAge: '5m' }));

app.get('*', (_req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

app.listen(PORT, HOST, () => {
  console.log(`Paper Wings Library running at http://localhost:${PORT}`);
  if (process.env.K_SERVICE) {
    triggerInitialEditorSeed();
  }
});
