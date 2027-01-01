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
const ALLOWED_AMAZON_HOST = /^(?:www\.|m\.|smile\.)?amazon\.[a-z.]{2,10}$|^(?:a\.co|amzn\.to|amzn\.eu|amzn\.asia)$/i;
const SHORT_AMAZON_HOST = /^(?:a\.co|amzn\.to|amzn\.eu|amzn\.asia)$/i;

const LANG_CODE_MAP = {
  en: 'English',
  ar: 'Arabic',
  fr: 'French',
  de: 'German',
  zh: 'Chinese',
  hi: 'Hindi',
  es: 'Spanish',
  it: 'Italian',
  pt: 'Portuguese',
  tr: 'Turkish',
  ja: 'Japanese',
};

function decodeHtmlEntities(str, preserveNewlines = false) {
  let decoded = String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; }
    })
    .replace(/&#([0-9]+);/g, (_, dec) => {
      try { return String.fromCodePoint(parseInt(dec, 10)); } catch { return ''; }
    })
    .replace(/[\u200E\u200F\u202A-\u202E\uFEFF]/g, '');

  if (preserveNewlines) {
    return decoded
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  return decoded.replace(/\s+/g, ' ').trim();
}

function stripTagsToText(html, preserveNewlines = true) {
  return decodeHtmlEntities(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|h[1-6]|tr|section|article|blockquote)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
    preserveNewlines
  );
}

function cleanBookTitle(raw) {
  return String(raw || '')
    .replace(/^Amazon\.[a-z.]+\s*[:|–-]\s*/i, '')
    .replace(/\s*[:|–-]\s*Amazon\.[a-z.]+.*$/i, '')
    .replace(/\s*[:|–-]\s*(?:Books|Kindle Store|eBook)\s*$/i, '')
    .replace(/\s*\((?:Paperback|Hardcover|Kindle Edition|Board book)\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanAuthorName(raw) {
  return String(raw || '')
    .replace(/^(?:by|Author|تأليف|المؤلف|بقلم)\s*[:：]?\s*/i, '')
    .replace(/\s*\((?:Author|Illustrator|Editor|Translator|Creator|المؤلف|مؤلف)[^)]*\)/gi, '')
    .replace(/\s*(?:Visit Amazon's.*|›.*|\|.*|Follow.*|Format:.*)$/i, '')
    .replace(/[,;:\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizePriceToken(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.replace(/^([$€£₹¥])\s+/, '$1').replace(/^(SAR|AED|USD|EUR|GBP)\s*/i, (_, c) => `${c.toUpperCase()} `);
}

function parsePriceVal(raw) {
  const n = parseFloat(String(raw || '').replace(/,/g, '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseAmazonUrlMeta(rawUrl) {
  let parsed;
  try {
    const cleaned = String(rawUrl || '').trim();
    const urlMatch = cleaned.match(/https?:\/\/[^\s"'<>]+/i);
    const candidate = urlMatch ? urlMatch[0] : cleaned;
    const normalized = /^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`;
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!ALLOWED_AMAZON_HOST.test(parsed.hostname)) return null;

  const fullUrl = parsed.toString();
  const asinMatch = fullUrl.match(/(?:\/dp\/|\/gp\/product\/|\/gp\/aw\/d\/|\/product\/|\/ASIN\/)([A-Z0-9]{10})(?:[/?#]|$)/i);
  const asin = asinMatch ? asinMatch[1].toUpperCase() : '';

  let currency = '$';
  if (/amazon\.sa/i.test(parsed.hostname)) currency = 'SAR ';
  else if (/amazon\.ae/i.test(parsed.hostname)) currency = 'AED ';
  else if (/amazon\.co\.uk/i.test(parsed.hostname)) currency = '£';
  else if (/amazon\.(de|fr|es|it|nl|be)/i.test(parsed.hostname)) currency = '€';
  else if (/amazon\.in/i.test(parsed.hostname)) currency = '₹';
  else if (/amazon\.cn|amazon\.co\.jp/i.test(parsed.hostname)) currency = '¥';

  const isKindleHint = /kindle|ebook|digital-text/i.test(fullUrl) || /^B0[A-Z0-9]{8}$/i.test(asin);
  let slugTitle = '';
  const slugMatch = parsed.pathname.match(/^\/([^/]+)\/(?:dp|gp)\//i);
  if (slugMatch && slugMatch[1] && !/^(dp|gp|product|s|d)$/i.test(slugMatch[1])) {
    try {
      slugTitle = decodeURIComponent(slugMatch[1]).replace(/[-_]+/g, ' ').trim();
    } catch {
      slugTitle = slugMatch[1].replace(/[-_]+/g, ' ').trim();
    }
  }

  const isShort = SHORT_AMAZON_HOST.test(parsed.hostname);
  const cleanUrl = asin && !isShort
    ? `https://${parsed.hostname.replace(/^m\./i, 'www.')}/dp/${asin}`
    : fullUrl;

  return { url: cleanUrl, rawUrl: fullUrl, hostname: parsed.hostname, isShort, asin, currency, isKindleHint, slugTitle };
}

function guessCategoryKey(text) {
  const s = String(text || '').toLowerCase();
  if (/(color|colour|coloring|activity|workbook|puzzle|maze|tracing|dot-to-dot|تلوين|أنشطة|نشاط)/i.test(s)) return 'coloring_activity';
  if (/(child|kid|kids|bedtime|story|storybook|ages?\s*[0-9]|picture book|empathy|volcano|little|toddler|أطفال|قصة|قصص|تربوية|حكاية)/i.test(s)) return 'children_stories';
  if (/(islam|muslim|quran|ramadan|prophet|moral|values|character|virtue|إسلام|قيم|أخلاق|تربية|رمضان)/i.test(s)) return 'values_heritage';
  if (/(psycholog|mindset|habit|anxiety|anger|self-help|self-growth|mental|therapy|emotional|نفس|تطوير الذات|غضب|مشاعر)/i.test(s)) return 'psychology';
  if (/(health|medical|medicine|doctor|nutrition|wellness|anatomy|clinical|صحة|طبي|طب|علاج)/i.test(s)) return 'health_medical';
  if (/(science|math|history|learn|guide|study|handbook|education|encyclopedia|تعليم|معرف|علم|دليل)/i.test(s)) return 'educational';
  return 'literature';
}

const PRICE_RE = /(?:(?:US|CA|AU)?[$€£₹¥]\s?[0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,2})?|(?:SAR|AED|USD|EUR|GBP|ريال|ر\.س)\s?[0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,2})?|[0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,2})?\s?(?:SAR|AED|USD|EUR|GBP|ريال|ر\.س))/i;

const NOISE_LINE_RE = /^(?:amazon(?:\.[a-z.]+)?|skip to|deliver(?:ing)? to|update location|all|search|en|ar|hello,?\s*sign in|account\s*&\s*lists|returns?\s*&\s*orders|cart|books|kindle store|best sellers|new releases|today's deals|customer service|prime|see all formats|read sample|follow|share|report an issue|buy now|add to cart|add to list|in stock|ships from|sold by|free delivery|editorial reviews|product details|customer reviews|ratings?|out of 5 stars|see more|read more|read less|back to top|sponsored|frequently bought|customers also|compare with|videos|images|flip to back|roll over image|click to open|publisher|publication date|language|print length|dimensions|isbn|item weight|reading age|best sellers rank|file size|enhanced typesetting|screen reader|word wise|page flip|lending|simultaneous device|asin|تسجيل الدخول|السلة|اشترِ الآن|أضف إلى العربة|توصيل إلى|تفاصيل المنتج|تقييمات العملاء|اقرأ المزيد|مشاركة|الإبلاغ عن مشكلة)/i;

function extractFromRawText(rawText, currency = '$') {
  const text = String(rawText || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200E\u200F\u202A-\u202E\uFEFF]/g, '');
  const lines = text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);

  let title = '';
  let author = '';
  let paperbackPrice = '';
  let paperbackOriginalPrice = '';
  let kindlePrice = '';
  let kindleOriginalPrice = '';
  let pages = '';
  let age = '';
  let isbn = '';
  let bookLang = '';
  let published = '';
  let coverUrl = '';
  let detectedUrl = '';

  // Detect embedded Amazon URL or cover image URL inside pasted text
  const embeddedAmazon = text.match(/https?:\/\/(?:www\.|m\.)?amazon\.[a-z.]{2,10}\/[^\s"'<>]+|https?:\/\/(?:a\.co|amzn\.to|amzn\.eu)\/[^\s"'<>]+/i);
  if (embeddedAmazon) detectedUrl = embeddedAmazon[0];

  const embeddedCover = text.match(/https?:\/\/(?:m\.media-amazon\.com|images-[a-z]+\.ssl-images-amazon\.com)\/images\/I\/[^\s"'<>]+/i);
  if (embeddedCover) coverUrl = embeddedCover[0];

  // ISBN-13 preferred, then ISBN-10
  const isbn13 = text.match(/ISBN-13\s*[:：\s]*([0-9][0-9-\s]{11,17}[0-9])/i)
    || text.match(/\b(97[89][-\s]?[0-9]{1,5}[-\s]?[0-9]{1,7}[-\s]?[0-9]{1,7}[-\s]?[0-9])\b/);
  const isbn10 = text.match(/ISBN-10\s*[:：\s]*([0-9]{9}[0-9X])/i);
  if (isbn13) isbn = isbn13[1].replace(/\s+/g, '');
  else if (isbn10) isbn = isbn10[1].trim();

  // Page count (handles both inline and multi-line Amazon Product Details)
  const pagesMatch = text.match(/(?:Print length|Paperback|Hardcover|عدد الصفحات)\s*[:：\n\s]{1,12}([0-9]{1,4})\s*(?:pages|صفحة)/i)
    || text.match(/\b([0-9]{2,4})\s*(?:pages|صفحة)\b/i);
  if (pagesMatch) pages = pagesMatch[1];

  // Reading age
  const ageMatch = text.match(/(?:Reading age|Ages?|Suggested age|الفئة العمرية|العمر المقترح)\s*[:：\n\s]{1,12}([0-9]{1,2}\s*[–-]\s*[0-9]{1,2}\s*(?:years?|سنوات)?|[0-9]{1,2}\+\s*(?:years?|سنوات)?)/i)
    || text.match(/(?:for\s+)?(?:kids|children)\s+ages?\s+([0-9]{1,2}\s*[–-]\s*[0-9]{1,2})/i);
  if (ageMatch) {
    age = ageMatch[1].replace(/\s*-\s*/, '–').trim();
    if (/^[0-9]+–[0-9]+$/.test(age)) age = `${age} years`;
  }

  // Book Language
  const langMatch = text.match(/(?:Language|اللغة)\s*[:：\n\s]{1,12}(English|Arabic|French|German|Chinese|Hindi|Spanish|Italian|Turkish|العربية|الإنجليزية|الفرنسية)/i);
  if (langMatch) bookLang = langMatch[1].trim();

  // Publication Year
  const pubMatch = text.match(/(?:Publication date|Published|Release date|تاريخ النشر)[\s:：\n]{1,15}[^\n]{0,35}?\b(19[89][0-9]|20[0-3][0-9])\b/i)
    || text.match(/(?:Paperback|Hardcover|Kindle Edition)\s*[–—-]\s*(?:[A-Za-z]+\s+[0-9]{1,2},\s*)?(19[89][0-9]|20[0-3][0-9])\b/i);
  if (pubMatch) published = pubMatch[1];

  // Author extraction (prioritize explicit "(Author)" pattern, then "by Name", then Arabic "تأليف")
  const explicitAuthor = text.match(/(?:by\s+)?([A-Z\u0600-\u06FF][^(\n|]{1,65}?)\s*\((?:Author|المؤلف)\)/i);
  const byLineAuthor = text.match(/(?:^|\n)\s*(?:by|Author|تأليف|المؤلف|بقلم)\s*[:：]?\s*([^\n(|]{2,70})/i);
  if (explicitAuthor) author = cleanAuthorName(explicitAuthor[1]);
  else if (byLineAuthor) author = cleanAuthorName(byLineAuthor[1]);

  // Price extraction for Paperback, Kindle, and List/Was Original Prices
  const pbBlock = text.match(/(?:Paperback|Hardcover|غلاف ورقي|النسخة الورقية)[\s\S]{0,120}/i);
  if (pbBlock) {
    const m = pbBlock[0].match(PRICE_RE);
    if (m) paperbackPrice = normalizePriceToken(m[0]);
  }
  const kdBlock = text.match(/(?:Kindle(?:\s+Edition)?|eBook|كيندل|نسخة كيندل)[\s\S]{0,120}/i);
  if (kdBlock) {
    const m = kdBlock[0].match(PRICE_RE);
    if (m) kindlePrice = normalizePriceToken(m[0]);
  }

  // Original / List Price (before discount)
  const listPriceMatch = text.match(/(?:List Price|Was|RRP|M\.R\.P\.|Original Price|السعر الأصلي|قبل الخصم)\s*[:：\s]*([$€£₹¥]\s?[0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,2})?|(?:SAR|AED|USD|EUR|GBP)\s?[0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/i);
  const listPriceVal = listPriceMatch ? normalizePriceToken(listPriceMatch[1]) : '';

  if (!paperbackPrice && !kindlePrice) {
    const anyPrice = text.match(PRICE_RE);
    if (anyPrice) paperbackPrice = normalizePriceToken(anyPrice[0]);
  }

  if (listPriceVal) {
    const origNum = parsePriceVal(listPriceVal);
    const pbNum = parsePriceVal(paperbackPrice);
    const kdNum = parsePriceVal(kindlePrice);
    if (pbNum && origNum && origNum > pbNum) paperbackOriginalPrice = listPriceVal;
    else if (kdNum && origNum && origNum > kdNum) kindleOriginalPrice = listPriceVal;
  }

  // Smart Title selection:
  // 1) Look for a line immediately before a "(Author)" or "by ..." or "Paperback –" line
  for (let i = 1; i < Math.min(lines.length, 40); i++) {
    const ln = lines[i];
    if (/^(?:by\s+|Paperback\s*[–—-]|Hardcover\s*[–—-]|Kindle Edition\s*[–—-]|تأليف\s+)/i.test(ln) || /\(Author\)/i.test(ln)) {
      const prev = lines[i - 1];
      if (prev && prev.length >= 4 && prev.length <= 210 && !NOISE_LINE_RE.test(prev) && !/^https?:\/\//i.test(prev)) {
        title = cleanBookTitle(prev);
        break;
      }
    }
  }
  // 2) Fallback: first meaningful non-noise, non-breadcrumb, non-price line
  if (!title) {
    for (const line of lines.slice(0, 40)) {
      if (
        line.length >= 5 &&
        line.length <= 210 &&
        !NOISE_LINE_RE.test(line) &&
        !/^https?:\/\//i.test(line) &&
        !/›/.test(line) &&
        !/^[0-9.,\s$€£₹¥SAR]+$/i.test(line) &&
        !/^[0-9.]+\s*out of\s*5/i.test(line)
      ) {
        title = cleanBookTitle(line);
        break;
      }
    }
  }

  // Smart Description selection: prefer narrative paragraphs (skip nav, product details, ratings, shipping)
  const descCandidates = lines.filter((l) => {
    if (l.length < 55) return false;
    if (l === title) return false;
    if (NOISE_LINE_RE.test(l)) return false;
    if (/^https?:\/\//i.test(l)) return false;
    if (/›/.test(l)) return false;
    if (/(?:ISBN-13|ISBN-10|Best Sellers Rank|Customer Reviews|Add to Cart|FREE delivery|Ships from|Sold by|Returns policy|5 star|4 star|verified purchase)/i.test(l)) return false;
    return true;
  });
  const description = descCandidates.slice(0, 4).join('\n\n').slice(0, 1800);

  return {
    title,
    author,
    description,
    coverUrl,
    paperbackPrice,
    paperbackOriginalPrice,
    kindlePrice,
    kindleOriginalPrice,
    pages,
    age,
    isbn,
    bookLang,
    published,
    detectedUrl,
    categoryKey: guessCategoryKey(`${title} ${description}`),
    currency,
  };
}

function extractJsonLdBook(html) {
  const results = {};
  const matches = html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const m of matches) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const t = String(item['@type'] || '');
        if (/Book|Product/i.test(t)) {
          if (item.name && !results.title) results.title = cleanBookTitle(decodeHtmlEntities(item.name));
          if (item.description && !results.description) results.description = decodeHtmlEntities(item.description);
          if (item.isbn && !results.isbn) results.isbn = String(item.isbn).trim();
          if (item.numberOfPages && !results.pages) results.pages = String(item.numberOfPages);
          if (item.datePublished && !results.published) results.published = String(item.datePublished).slice(0, 4);
          if (item.inLanguage && !results.bookLang) results.bookLang = LANG_CODE_MAP[String(item.inLanguage).toLowerCase().slice(0, 2)] || String(item.inLanguage);
          if (item.author && !results.author) {
            const a = Array.isArray(item.author) ? item.author.map((x) => x?.name || x).filter(Boolean).join(', ') : (item.author.name || item.author);
            if (typeof a === 'string') results.author = cleanAuthorName(decodeHtmlEntities(a));
          }
          if (item.image && !results.coverUrl) {
            const img = Array.isArray(item.image) ? item.image[0] : (item.image.url || item.image);
            if (typeof img === 'string' && /^https:\/\//i.test(img)) results.coverUrl = img;
          }
        }
      }
    } catch {}
  }
  return results;
}

function parseAmazonHtml(html, meta) {
  if (!html || /Robot Check|Enter the characters you see below|api-services-support@amazon|validateCaptcha/i.test(html)) {
    return null;
  }

  const jsonLd = extractJsonLdBook(html);

  const getMeta = (prop) => {
    const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i'))
      || html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, 'i'));
    return m ? decodeHtmlEntities(m[1]) : '';
  };

  // Title
  let title = '';
  const productTitle = html.match(/id=["'](?:productTitle|ebooksProductTitle)["'][^>]*>([\s\S]*?)<\/span>/i);
  if (productTitle) title = cleanBookTitle(stripTagsToText(productTitle[1], false));
  if (!title && jsonLd.title) title = jsonLd.title;
  if (!title) title = cleanBookTitle(getMeta('og:title'));
  if (!title) {
    const tMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (tMatch) title = cleanBookTitle(stripTagsToText(tMatch[1], false));
  }

  // Author from #bylineInfo
  let author = '';
  const bylineBlock = html.match(/id=["']bylineInfo["'][^>]*>([\s\S]{0,4000}?)<\/div>/i);
  if (bylineBlock) {
    const links = [...bylineBlock[1].matchAll(/<a[^>]+class=["'][^"']*a-link-normal[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)]
      .map((m) => cleanAuthorName(stripTagsToText(m[1], false)))
      .filter((name) => name && !/^(?:Visit Amazon|Search|Learn more|Format|See all)/i.test(name));
    if (links.length) author = Array.from(new Set(links)).slice(0, 3).join(', ');
  }
  if (!author && jsonLd.author) author = jsonLd.author;

  // High-res Cover URL
  let coverUrl = '';
  const imgDynamic = html.match(/data-a-dynamic-image=["']([^"']+)["']/i);
  if (imgDynamic) {
    try {
      const obj = JSON.parse(decodeHtmlEntities(imgDynamic[1]));
      let bestArea = 0;
      for (const [u, dims] of Object.entries(obj)) {
        if (!/^https:\/\//i.test(u)) continue;
        const area = Array.isArray(dims) ? (Number(dims[0]) || 0) * (Number(dims[1]) || 0) : 1;
        if (area >= bestArea) {
          bestArea = area;
          coverUrl = u;
        }
      }
    } catch {}
  }
  if (!coverUrl) {
    const landingImg = html.match(/id=["'](?:landingImage|imgBlkFront|ebooksImgBlkFront)["'][^>]+(?:data-old-hires|src)=["'](https:\/\/[^"']+)["']/i);
    if (landingImg) coverUrl = landingImg[1];
  }
  if (!coverUrl && jsonLd.coverUrl) coverUrl = jsonLd.coverUrl;
  if (!coverUrl) {
    const ogImg = getMeta('og:image');
    if (/^https:\/\//i.test(ogImg)) coverUrl = ogImg;
  }

  // Full Book Description (extract entire bookDescription_feature_div instead of first span)
  let description = '';
  const descDiv = html.match(/id=["']bookDescription_feature_div["'][^>]*>([\s\S]{0,12000}?)<div[^>]+id=["'](?:bookDescription_feature_div_bottom|edp|detailBullets|averageCustomerReviews)/i)
    || html.match(/data-a-expander-name=["']book_description_expander["'][^>]*>([\s\S]{0,8000}?)<\/div>\s*<\/div>/i);
  if (descDiv) {
    description = stripTagsToText(descDiv[1], true)
      .replace(/\n*(?:Read more|Read less|See more)\s*$/i, '')
      .trim()
      .slice(0, 1800);
  }
  if (!description && jsonLd.description) description = jsonLd.description.slice(0, 1800);
  if (!description) {
    const metaDesc = getMeta('og:description') || getMeta('description');
    if (metaDesc && !/^Amazon\.[a-z.]+:/i.test(metaDesc)) description = metaDesc;
  }

  // Prices from Format Swatches (#tmmSwatches) & Buy Box
  let paperbackPrice = '';
  let kindlePrice = '';
  let paperbackOriginalPrice = '';
  let kindleOriginalPrice = '';

  const swatchesBlock = html.match(/id=["']tmmSwatches["'][^>]*>([\s\S]{0,18000}?)<\/ul>/i);
  if (swatchesBlock) {
    const items = swatchesBlock[1].match(/<li[\s\S]*?<\/li>/gi) || [];
    for (const li of items) {
      const liText = stripTagsToText(li, false);
      const priceMatch = liText.match(PRICE_RE);
      if (!priceMatch) continue;
      const pVal = normalizePriceToken(priceMatch[0]);
      if (/Kindle/i.test(liText) && !kindlePrice) kindlePrice = pVal;
      else if (/(?:Paperback|Hardcover)/i.test(liText) && !paperbackPrice) paperbackPrice = pVal;
    }
  }

  // Main Buy Box price + List/Was Price
  const corePriceBlock = html.match(/id=["'](?:corePriceDisplay_desktop_feature_div|corePrice_feature_div|buybox)["'][^>]*>([\s\S]{0,8000}?)<\/div>\s*<\/div>/i);
  if (corePriceBlock) {
    const offscreens = [...corePriceBlock[1].matchAll(/class=["'][^"']*a-offscreen[^"']*["'][^>]*>([^<]+)</gi)]
      .map((m) => normalizePriceToken(decodeHtmlEntities(m[1])))
      .filter((p) => parsePriceVal(p) !== null);
    const basisMatch = corePriceBlock[1].match(/basisPrice[\s\S]{0,400}?class=["'][^"']*a-offscreen[^"']*["'][^>]*>([^<]+)</i)
      || corePriceBlock[1].match(/a-text-price[\s\S]{0,200}?class=["'][^"']*a-offscreen[^"']*["'][^>]*>([^<]+)</i);
    const listPrice = basisMatch ? normalizePriceToken(decodeHtmlEntities(basisMatch[1])) : '';
    const activePrice = offscreens[0] || '';

    if (meta.isKindleHint) {
      if (!kindlePrice && activePrice) kindlePrice = activePrice;
      if (listPrice && parsePriceVal(listPrice) > (parsePriceVal(kindlePrice) || Infinity)) {
        kindleOriginalPrice = listPrice;
      }
    } else {
      if (!paperbackPrice && activePrice) paperbackPrice = activePrice;
      if (listPrice && parsePriceVal(listPrice) > (parsePriceVal(paperbackPrice) || Infinity)) {
        paperbackOriginalPrice = listPrice;
      }
    }
  }

  // Product details block (#detailBullets_feature_div + rpi attributes)
  const detailsBlock = html.match(/id=["']detailBullets_feature_div["'][^>]*>([\s\S]{0,12000}?)<\/div>\s*<\/div>/i);
  const rpiBlock = html.match(/id=["']richProductInformation_feature_div["'][^>]*>([\s\S]{0,12000}?)<\/div>\s*<\/div>/i);
  const combinedDetailsText = [
    detailsBlock ? stripTagsToText(detailsBlock[1], true) : '',
    rpiBlock ? stripTagsToText(rpiBlock[1], true) : '',
  ].filter(Boolean).join('\n');

  const detailsParsed = extractFromRawText(combinedDetailsText || stripTagsToText(html, true), meta.currency);

  return {
    title: title || detailsParsed.title,
    author: author || detailsParsed.author,
    description: description || detailsParsed.description,
    coverUrl,
    paperbackPrice: paperbackPrice || detailsParsed.paperbackPrice,
    paperbackOriginalPrice: paperbackOriginalPrice || detailsParsed.paperbackOriginalPrice,
    kindlePrice: kindlePrice || detailsParsed.kindlePrice,
    kindleOriginalPrice: kindleOriginalPrice || detailsParsed.kindleOriginalPrice,
    pages: jsonLd.pages || detailsParsed.pages,
    age: detailsParsed.age,
    isbn: jsonLd.isbn || detailsParsed.isbn,
    bookLang: jsonLd.bookLang || detailsParsed.bookLang,
    published: jsonLd.published || detailsParsed.published,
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

  // Pure Quick-Paste mode (no URL input, or extracts embedded URL from pasted text)
  if (pastedText && !rawUrl) {
    const parsed = extractFromRawText(pastedText, '$');
    const embeddedMeta = parsed.detectedUrl ? parseAmazonUrlMeta(parsed.detectedUrl) : null;
    return res.json({
      ok: true,
      complete: Boolean(parsed.title || parsed.paperbackPrice || parsed.kindlePrice || parsed.description),
      source: 'paste',
      meta: embeddedMeta,
      data: parsed,
    });
  }

  let meta = rawUrl ? parseAmazonUrlMeta(rawUrl) : null;
  if (rawUrl && !meta) {
    return res.status(400).json({ ok: false, error: 'Please provide a valid Amazon book URL.' });
  }

  // If user pasted text AND provided an Amazon URL, parse pasted text with URL currency & metadata
  if (pastedText) {
    const parsed = extractFromRawText(pastedText, meta?.currency || '$');
    if (!parsed.title && meta?.slugTitle) parsed.title = meta.slugTitle;
    return res.json({
      ok: true,
      complete: Boolean(parsed.title || parsed.paperbackPrice || parsed.kindlePrice || parsed.description),
      source: 'paste',
      meta,
      data: parsed,
    });
  }

  // Fetch Amazon page (follows short links like a.co / amzn.to and resolves final clean URL & ASIN)
  let amazonHtml = '';
  try {
    const resp = await fetch(meta.rawUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,ar;q=0.8',
        'Cache-Control': 'no-cache',
      },
    });
    if (resp.url) {
      const resolvedMeta = parseAmazonUrlMeta(resp.url);
      if (resolvedMeta) meta = resolvedMeta;
    }
    if (resp.ok) {
      amazonHtml = await resp.text();
    }
  } catch {}

  const amazonData = amazonHtml ? parseAmazonHtml(amazonHtml, meta) : null;

  // Smart Google Books lookup (use isbn: only for numeric ISBNs, otherwise intitle: with title or URL slug)
  const numericIsbn = (amazonData?.isbn || '').replace(/[^0-9X]/gi, '')
    || (/^[0-9]{9}[0-9X]$/i.test(meta.asin) ? meta.asin : '');
  const titleQuery = amazonData?.title || meta.slugTitle || '';
  const gbQuery = numericIsbn
    ? `isbn:${encodeURIComponent(numericIsbn)}`
    : titleQuery
      ? `intitle:${encodeURIComponent(titleQuery.slice(0, 90))}`
      : '';

  let gbBook = null;
  if (gbQuery) {
    try {
      const gbRes = await fetch(`https://www.googleapis.com/books/v1/volumes?q=${gbQuery}&maxResults=1`, {
        signal: AbortSignal.timeout(5000),
      });
      if (gbRes.ok) {
        const gbJson = await gbRes.json();
        gbBook = gbJson?.items?.[0]?.volumeInfo || null;
      }
    } catch {}
  }

  const isbnFromGb = gbBook?.industryIdentifiers?.find((x) => x.type === 'ISBN_13')?.identifier
    || gbBook?.industryIdentifiers?.[0]?.identifier
    || '';

  const gbLang = gbBook?.language ? (LANG_CODE_MAP[gbBook.language.toLowerCase().slice(0, 2)] || gbBook.language) : '';
  const gbCover = gbBook?.imageLinks?.thumbnail
    ? gbBook.imageLinks.thumbnail.replace(/^http:/i, 'https:').replace('&edge=curl', '').replace('zoom=1', 'zoom=2')
    : '';

  const merged = {
    title: amazonData?.title || gbBook?.title || meta.slugTitle || '',
    author: amazonData?.author || (Array.isArray(gbBook?.authors) ? gbBook.authors.join(', ') : ''),
    description: amazonData?.description || gbBook?.description || '',
    paperbackPrice: amazonData?.paperbackPrice || '',
    paperbackOriginalPrice: amazonData?.paperbackOriginalPrice || '',
    kindlePrice: amazonData?.kindlePrice || '',
    kindleOriginalPrice: amazonData?.kindleOriginalPrice || '',
    pages: amazonData?.pages || (gbBook?.pageCount ? String(gbBook.pageCount) : ''),
    age: amazonData?.age || '',
    isbn: amazonData?.isbn || isbnFromGb,
    bookLang: amazonData?.bookLang || gbLang,
    published: amazonData?.published || (gbBook?.publishedDate ? String(gbBook.publishedDate).slice(0, 4) : ''),
    coverUrl: amazonData?.coverUrl || gbCover,
    categoryKey: amazonData?.categoryKey || guessCategoryKey(`${amazonData?.title || gbBook?.title || meta.slugTitle} ${amazonData?.description || gbBook?.description || ''}`),
  };

  const filledFieldsCount = [
    merged.title,
    merged.author,
    merged.description,
    merged.paperbackPrice || merged.kindlePrice,
    merged.coverUrl,
    merged.pages,
    merged.isbn,
  ].filter(Boolean).length;

  const complete = Boolean(amazonData && filledFieldsCount >= 3);
  return res.json({
    ok: true,
    complete,
    filledFieldsCount,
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
