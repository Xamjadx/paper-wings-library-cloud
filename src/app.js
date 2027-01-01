import { LANGUAGES, BUILTIN_CATEGORIES, I18N } from './i18n.js';
import {
  auth,
  db,
  OperationType,
  handleFirestoreError,
  signInPublisherWithGoogle,
  signOut,
  onAuthStateChanged,
  collection,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot,
  writeBatch,
  query,
  orderBy,
} from './firebase.js';

const LANG_KEY = 'pwl_lang_v2';
const THEME_KEY = 'pwl_theme_v2';

// ==================== STATE ====================
let books = [];
let booksLoaded = false;
let customCategories = [];
let brandSettings = {
  name: 'PAPER WINGS',
  subtitle: 'LIBRARY',
  customLogoData: '',
  amazon: '',
  instagram: '',
  pinterest: '',
  youtube: '',
};
let currentLang = 'en';
let currentTheme = 'light';
let activeCategory = '__ALL__';
let viewMode = 'grid';
let searchQuery = '';
let sortBy = 'featured';
let isVisitorPreview = false;

let currentUser = null;
let publisherRole = null; // 'owner' | 'editor' | null
let editorsList = [];
let unsubEditors = null;

let activeAdminTab = 'add';
let activeDetailBookId = null;
let activeDetailFormat = 'paperback';
let pendingDeleteId = null;
let pendingResetConfirm = false;
let toastTimer = null;

// ==================== SECURITY & VALIDATION HELPERS ====================
function t(key) {
  return I18N[currentLang]?.[key] || I18N.en[key] || key;
}

function escapeHTML(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeExternalUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function sanitizeCoverUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed) && trimmed.length <= 350000) {
    return trimmed;
  }
  if (/^(?:javascript|vbscript|file|data):/i.test(trimmed) || trimmed.includes('..')) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}

function parsePriceNumber(priceStr) {
  if (priceStr === null || priceStr === undefined || priceStr === '') return null;
  const num = parseFloat(String(priceStr).replace(/[^0-9.]/g, ''));
  return Number.isFinite(num) ? num : null;
}

function getLowestPrice(book) {
  const prices = [parsePriceNumber(book.paperbackPrice), parsePriceNumber(book.kindlePrice)].filter((p) => p !== null);
  return prices.length ? Math.min(...prices) : Infinity;
}

function getDiscountPercent(originalPriceStr, currentPriceStr) {
  const orig = parsePriceNumber(originalPriceStr);
  const curr = parsePriceNumber(currentPriceStr);
  if (orig === null || curr === null || orig <= 0 || curr <= 0 || curr >= orig) return null;
  const pct = Math.round(((orig - curr) / orig) * 100);
  return pct >= 1 && pct <= 99 ? pct : null;
}

function renderPriceWithDiscountHTML(currentPrice, originalPrice, sizeClass = '') {
  const pct = getDiscountPercent(originalPrice, currentPrice);
  if (pct !== null) {
    return `
      <span class="inline-flex items-center flex-wrap gap-1.5">
        <strong class="text-emerald-600 dark:text-emerald-400 font-extrabold ${sizeClass}">${escapeHTML(currentPrice)}</strong>
        <span class="line-through text-muted text-[11px]">${escapeHTML(originalPrice)}</span>
        <span class="inline-flex items-center px-1.5 py-0.5 rounded-md bg-red-500/10 border border-red-500/30 text-red-600 dark:text-red-400 text-[10px] font-extrabold leading-none" dir="ltr">-${pct}%</span>
      </span>`;
  }
  return `<strong class="text-heading ${sizeClass}">${escapeHTML(currentPrice)}</strong>`;
}

function updateDiscountPreviews() {
  const hasDiscount = Boolean(document.getElementById('formHasDiscount')?.checked);
  const panel = document.getElementById('discountPricesPanel');
  if (panel) panel.classList.toggle('hidden', !hasDiscount);

  const pbEl = document.getElementById('pbDiscountPreview');
  const kdEl = document.getElementById('kdDiscountPreview');
  if (!pbEl || !kdEl) return;

  if (!hasDiscount) {
    pbEl.classList.add('hidden');
    kdEl.classList.add('hidden');
    return;
  }

  const pbCurr = document.getElementById('formPaperbackPrice')?.value.trim() || '';
  const pbOrig = document.getElementById('formPaperbackOriginalPrice')?.value.trim() || '';
  const pbPct = getDiscountPercent(pbOrig, pbCurr);
  if (pbPct !== null) {
    pbEl.innerHTML = renderPriceWithDiscountHTML(pbCurr, pbOrig, 'text-xs');
    pbEl.classList.remove('hidden');
  } else {
    pbEl.classList.add('hidden');
  }

  const kdCurr = document.getElementById('formKindlePrice')?.value.trim() || '';
  const kdOrig = document.getElementById('formKindleOriginalPrice')?.value.trim() || '';
  const kdPct = getDiscountPercent(kdOrig, kdCurr);
  if (kdPct !== null) {
    kdEl.innerHTML = renderPriceWithDiscountHTML(kdCurr, kdOrig, 'text-xs');
    kdEl.classList.remove('hidden');
  } else {
    kdEl.classList.add('hidden');
  }
}

function getLocalizedTitle(book) {
  if (currentLang !== 'en') {
    const key = `title_${currentLang}`;
    if (book[key] && String(book[key]).trim()) return String(book[key]).trim();
  }
  return book.title || '';
}

function getLocalizedDescription(book) {
  if (currentLang !== 'en') {
    const key = `description_${currentLang}`;
    if (book[key] && String(book[key]).trim()) return String(book[key]).trim();
  }
  return book.description || '';
}

function showToast(message) {
  const toast = document.getElementById('toast');
  const msgEl = document.getElementById('toastMessage');
  if (!toast || !msgEl) return;
  msgEl.textContent = message;
  toast.classList.remove('opacity-0', 'translate-y-3');
  toast.classList.add('opacity-100', 'translate-y-0');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.add('opacity-0', 'translate-y-3');
    toast.classList.remove('opacity-100', 'translate-y-0');
  }, 3000);
}

async function copyToClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast(t('toastCopied'));
      return;
    }
  } catch {}
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    showToast(t('toastCopied'));
  } catch {}
  document.body.removeChild(ta);
}

function isPublisher() {
  return Boolean(currentUser && (publisherRole === 'owner' || publisherRole === 'editor'));
}

// ==================== VECTOR SVG LOGO ====================
function getPaperWingsSVG(className = 'w-full h-full') {
  return `
    <svg class="${className}" viewBox="0 0 220 175" fill="none" xmlns="http://www.w3.org/2000/svg" aria-label="Paper Wings Library Emblem">
      <path d="M52 106L34 146C33 148.5 34.8 151 37.5 151H95C101 151 104 156 110 156C116 156 119 151 125 151H182.5C185.2 151 187 148.5 186 146L168 106" stroke="#1B3252" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M57 104L45 141C68 135 90 137 110 147C130 137 152 135 175 141L163 104" stroke="#1B3252" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M50 132C70 124 91 126 110 139C129 126 150 124 170 132" stroke="#1B3252" stroke-width="2.5" stroke-linecap="round"/>
      <path d="M110 142V76" stroke="#1B3252" stroke-width="3.2" stroke-linecap="round"/>
      <path d="M110 76C102 67 93 64 84 64" stroke="#1B3252" stroke-width="3" stroke-linecap="round"/>
      <path d="M110 76C118 67 127 64 136 64" stroke="#1B3252" stroke-width="3" stroke-linecap="round"/>
      <path d="M108 138C96 104 82 86 78 60C75 44 58 34 45 20C32 34 38 56 58 70C74 82 94 106 108 138Z" fill="#1B3252"/>
      <path d="M62 46C42 35 28 24 22 10C18 28 28 45 48 56C56 60 64 64 70 68C68 58 66 51 62 46Z" fill="#1B3252"/>
      <path d="M107 139C92 108 72 88 52 72C34 58 20 45 14 31C14 48 25 63 44 75C65 89 88 109 107 139Z" fill="#E59A2E"/>
      <path d="M106 140C89 114 68 96 47 84C30 74 19 64 15 52C17 67 28 79 46 89C67 101 88 117 106 140Z" fill="#D9732B"/>
      <path d="M104 141C87 120 67 105 46 96C32 90 24 83 21 73C24 85 34 95 49 102C69 111 88 123 104 141Z" fill="#1B3252"/>
      <path d="M102 142C86 125 68 113 49 107C38 103 31 98 28 91C31 101 40 109 53 114C71 120 88 129 102 142Z" fill="#E59A2E"/>
      <path d="M98 143C84 130 69 121 53 118C44 116 39 113 37 108C40 116 48 122 59 125C74 128 87 134 98 143Z" fill="#1B3252"/>
      <path d="M95 144C82 135 69 129 55 128C49 128 46 126 44 123C48 129 55 133 65 134C77 135 87 138 95 144Z" fill="#D9732B"/>
      <path d="M112 138C124 104 138 86 142 60C145 44 162 34 175 20C188 34 182 56 162 70C146 82 126 106 112 138Z" fill="#1B3252"/>
      <path d="M158 46C178 35 192 24 198 10C202 28 192 45 172 56C164 60 156 64 150 68C152 58 154 51 158 46Z" fill="#1B3252"/>
      <path d="M113 139C128 108 148 88 168 72C186 58 200 45 206 31C206 48 195 63 176 75C155 89 132 109 113 139Z" fill="#E59A2E"/>
      <path d="M114 140C131 114 152 96 173 84C190 74 201 64 205 52C203 67 192 79 174 89C153 101 132 117 114 140Z" fill="#D9732B"/>
      <path d="M116 141C133 120 153 105 174 96C188 90 196 83 199 73C196 85 186 95 171 102C151 111 132 123 116 141Z" fill="#1B3252"/>
      <path d="M118 142C134 125 152 113 171 107C182 103 189 98 192 91C189 101 180 109 167 114C149 120 132 129 118 142Z" fill="#E59A2E"/>
      <path d="M122 143C136 130 151 121 167 118C176 116 181 113 183 108C180 116 172 122 161 125C146 128 133 134 122 143Z" fill="#1B3252"/>
      <path d="M125 144C138 135 151 129 165 128C171 128 174 126 176 123C172 129 165 133 155 134C143 135 133 138 125 144Z" fill="#D9732B"/>
    </svg>
  `;
}

// ==================== CATEGORY HELPERS ====================
function getAllCategories() {
  const discovered = new Set(customCategories);
  books.forEach((b) => {
    if (b.category && !BUILTIN_CATEGORIES.some((c) => c.key === b.category)) {
      const clean = b.category.startsWith('custom:') ? b.category.slice(7) : b.category;
      if (clean) discovered.add(clean);
    }
  });
  const customObjs = Array.from(discovered).map((name) => ({
    key: `custom:${name}`,
    icon: '🏷️',
    badgeClass: 'bg-amberWing/15 text-accent',
    isCustom: true,
    customName: name,
  }));
  return [...BUILTIN_CATEGORIES, ...customObjs];
}

function getCategoryInfo(catKey) {
  const normalizedKey = catKey && !BUILTIN_CATEGORIES.some((c) => c.key === catKey) && !catKey.startsWith('custom:')
    ? `custom:${catKey}`
    : catKey;
  const found = getAllCategories().find((c) => c.key === normalizedKey || c.key === catKey);
  if (found) {
    return {
      key: found.key,
      icon: found.icon,
      badgeClass: found.badgeClass,
      label: found.isCustom ? found.customName : found.names[currentLang] || found.names.en,
    };
  }
  return {
    key: catKey || 'literature',
    icon: '📚',
    badgeClass: 'bg-amberWing/15 text-accent',
    label: catKey || BUILTIN_CATEGORIES[6].names[currentLang],
  };
}

function populateCategorySelects() {
  const all = getAllCategories();
  const formSel = document.getElementById('formCategory');
  if (formSel) {
    const currentVal = formSel.value;
    formSel.innerHTML = all
      .map((c) => {
        const info = getCategoryInfo(c.key);
        return `<option value="${escapeHTML(c.key)}">${info.icon} ${escapeHTML(info.label)}</option>`;
      })
      .join('');
    if (currentVal && all.some((c) => c.key === currentVal)) formSel.value = currentVal;
  }

  const adminFilter = document.getElementById('adminCatFilter');
  if (adminFilter) {
    const currentFilterVal = adminFilter.value || '__ALL__';
    adminFilter.innerHTML =
      `<option value="__ALL__">${escapeHTML(t('allBooks'))}</option>` +
      all
        .map((c) => {
          const info = getCategoryInfo(c.key);
          return `<option value="${escapeHTML(c.key)}">${info.icon} ${escapeHTML(info.label)}</option>`;
        })
        .join('');
    adminFilter.value = currentFilterVal;
  }
}

function renderCustomCategoriesList() {
  const el = document.getElementById('customCategoriesList');
  if (!el) return;
  if (customCategories.length === 0) {
    el.innerHTML = `<p class="text-xs text-muted">${escapeHTML(t('noCustomCats'))}</p>`;
    return;
  }
  el.innerHTML = customCategories
    .map(
      (name) => `
      <div class="flex items-center justify-between px-3 py-2 rounded-xl surface-section border border-theme text-xs">
        <span class="font-semibold text-heading">🏷️ ${escapeHTML(name)}</span>
        <button type="button" data-action="remove-custom-cat" data-name="${escapeHTML(name)}" class="text-rose-500 hover:underline font-semibold min-h-[32px] px-2">${escapeHTML(t('deleteBtn'))}</button>
      </div>`
    )
    .join('');
}

// ==================== FIRESTORE WRITES ====================
async function saveStoreSettingsToCloud(overrides = {}) {
  if (!isPublisher()) return false;
  const payload = {
    name: String(overrides.name ?? brandSettings.name ?? 'PAPER WINGS').trim().slice(0, 80) || 'PAPER WINGS',
    subtitle: String(overrides.subtitle ?? brandSettings.subtitle ?? 'LIBRARY').trim().slice(0, 80) || 'LIBRARY',
    customLogoData: sanitizeCoverUrl(overrides.customLogoData ?? brandSettings.customLogoData ?? ''),
    amazon: sanitizeExternalUrl(overrides.amazon ?? brandSettings.amazon ?? ''),
    instagram: sanitizeExternalUrl(overrides.instagram ?? brandSettings.instagram ?? ''),
    pinterest: sanitizeExternalUrl(overrides.pinterest ?? brandSettings.pinterest ?? ''),
    youtube: sanitizeExternalUrl(overrides.youtube ?? brandSettings.youtube ?? ''),
    customCategories: (overrides.customCategories ?? customCategories)
      .map((c) => String(c).trim().slice(0, 60))
      .filter(Boolean)
      .slice(0, 50),
    updatedBy: currentUser.uid,
    updatedAt: Date.now(),
  };

  try {
    await setDoc(doc(db, 'settings', 'store'), payload);
    return true;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'settings/store');
  }
}

async function addCustomCategory(rawName, selectInForm = false) {
  const name = String(rawName || '').trim().slice(0, 60);
  if (!name) return;
  const next = customCategories.includes(name) ? customCategories : [...customCategories, name];
  try {
    await saveStoreSettingsToCloud({ customCategories: next });
    if (selectInForm) {
      const sel = document.getElementById('formCategory');
      if (sel) sel.value = `custom:${name}`;
    }
    showToast(t('toastCatAdded'));
  } catch {
    showToast('Could not save category.');
  }
}

async function removeCustomCategory(name) {
  const next = customCategories.filter((c) => c !== name);
  try {
    await saveStoreSettingsToCloud({ customCategories: next });
    showToast(t('toastCatRemoved'));
  } catch {
    showToast('Could not remove category.');
  }
}

function buildBookDocPayload(raw, existing = null) {
  const now = Date.now();
  const id = (raw.id || `pwl-${now}-${Math.random().toString(36).slice(2, 6)}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  const payload = {
    id,
    ownerId: existing?.ownerId || currentUser.uid,
    title: String(raw.title || '').trim().slice(0, 220),
    author: String(raw.author || '').trim().slice(0, 140),
    category: String(raw.category || 'children_stories').trim().slice(0, 80),
    description: String(raw.description || '').trim().slice(0, 4000),
    coverImage: sanitizeCoverUrl(raw.coverImage || ''),
    paperbackUrl: sanitizeExternalUrl(raw.paperbackUrl || ''),
    paperbackPrice: String(raw.paperbackPrice || '').trim().slice(0, 40),
    paperbackOriginalPrice: String(raw.paperbackOriginalPrice || '').trim().slice(0, 40),
    kindleUrl: sanitizeExternalUrl(raw.kindleUrl || ''),
    kindlePrice: String(raw.kindlePrice || '').trim().slice(0, 40),
    kindleOriginalPrice: String(raw.kindleOriginalPrice || '').trim().slice(0, 40),
    age: String(raw.age || '').trim().slice(0, 60),
    pages: String(raw.pages || '').trim().slice(0, 30),
    bookLang: String(raw.bookLang || '').trim().slice(0, 60),
    isbn: String(raw.isbn || '').trim().slice(0, 40),
    published: String(raw.published || '').trim().slice(0, 20),
    badge: String(raw.badge || '').trim().slice(0, 40),
    featured: Boolean(raw.featured),
    sortOrder: Number.isInteger(raw.sortOrder)
      ? raw.sortOrder
      : existing && Number.isInteger(existing.sortOrder)
        ? existing.sortOrder
        : 0,
    title_ar: String(raw.title_ar || '').trim().slice(0, 220),
    description_ar: String(raw.description_ar || '').trim().slice(0, 4000),
    title_fr: String(raw.title_fr || '').trim().slice(0, 220),
    description_fr: String(raw.description_fr || '').trim().slice(0, 4000),
    title_de: String(raw.title_de || '').trim().slice(0, 220),
    description_de: String(raw.description_de || '').trim().slice(0, 4000),
    title_zh: String(raw.title_zh || '').trim().slice(0, 220),
    description_zh: String(raw.description_zh || '').trim().slice(0, 4000),
    title_hi: String(raw.title_hi || '').trim().slice(0, 220),
    description_hi: String(raw.description_hi || '').trim().slice(0, 4000),
    createdAt: existing?.createdAt || Number(raw.createdAt) || now,
    updatedAt: now,
  };
  return payload;
}

async function saveBookToCloud(payload, isEdit) {
  try {
    await setDoc(doc(db, 'books', payload.id), payload);
  } catch (err) {
    handleFirestoreError(err, isEdit ? OperationType.UPDATE : OperationType.CREATE, `books/${payload.id}`);
  }
}

async function deleteBookFromCloud(id) {
  try {
    await deleteDoc(doc(db, 'books', id));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `books/${id}`);
  }
}

async function reorderBookInCloud(id, direction) {
  const ordered = [...books].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (b.createdAt || 0) - (a.createdAt || 0));
  const idx = ordered.findIndex((b) => b.id === id);
  const targetIdx = idx + direction;
  if (idx < 0 || targetIdx < 0 || targetIdx >= ordered.length) return;

  const swapped = [...ordered];
  [swapped[idx], swapped[targetIdx]] = [swapped[targetIdx], swapped[idx]];

  try {
    const batch = writeBatch(db);
    swapped.forEach((b, i) => {
      const updated = buildBookDocPayload({ ...b, sortOrder: i }, b);
      batch.set(doc(db, 'books', b.id), updated);
    });
    await batch.commit();
    showToast(t('toastReordered'));
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'books');
  }
}

async function duplicateBookInCloud(id) {
  const src = books.find((b) => b.id === id);
  if (!src) return;
  const copy = buildBookDocPayload({
    ...src,
    id: `pwl-${Date.now()}`,
    title: `${src.title} (Copy)`.slice(0, 220),
    createdAt: Date.now(),
    sortOrder: books.length,
  });
  await saveBookToCloud(copy, false);
  showToast(t('toastDuplicated'));
}

// ==================== BRAND & SEO JSON-LD ====================
function renderBrandUI() {
  const safeLogo = sanitizeCoverUrl(brandSettings.customLogoData);
  const logoHTML = safeLogo
    ? `<img src="${escapeHTML(safeLogo)}" alt="${escapeHTML(brandSettings.name)}" class="w-full h-full object-contain rounded-lg" />`
    : getPaperWingsSVG();

  ['headerLogoContainer', 'heroLogoContainer', 'emptyLogoContainer', 'footerLogoContainer'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = logoHTML;
  });

  const name = brandSettings.name || 'PAPER WINGS';
  const subtitle = brandSettings.subtitle || 'LIBRARY';
  document.getElementById('headerBrandName').textContent = name;
  document.getElementById('headerBrandSub').textContent = subtitle;
  document.getElementById('heroBrandTitle').textContent = name;
  document.getElementById('heroBrandSub').textContent = subtitle;

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val || '';
  };
  setVal('brandNameInput', name);
  setVal('brandSubInput', subtitle);
  setVal('socialAmazon', brandSettings.amazon);
  setVal('socialInstagram', brandSettings.instagram);
  setVal('socialPinterest', brandSettings.pinterest);
  setVal('socialYoutube', brandSettings.youtube);

  const resetBtn = document.getElementById('resetLogoBtn');
  if (resetBtn) resetBtn.classList.toggle('hidden', !safeLogo);

  const socials = [
    { label: 'Amazon', url: sanitizeExternalUrl(brandSettings.amazon) },
    { label: 'Instagram', url: sanitizeExternalUrl(brandSettings.instagram) },
    { label: 'Pinterest', url: sanitizeExternalUrl(brandSettings.pinterest) },
    { label: 'YouTube', url: sanitizeExternalUrl(brandSettings.youtube) },
  ].filter((s) => s.url);

  document.getElementById('footerSocialLinks').innerHTML = socials
    .map(
      (s) =>
        `<a href="${escapeHTML(s.url)}" target="_blank" rel="noopener noreferrer" class="text-body hover:text-accent transition-colors py-2">${escapeHTML(s.label)}</a>`
    )
    .join('');
}

function updateStructuredDataJSONLD() {
  const scriptEl = document.getElementById('pwl-jsonld');
  if (!scriptEl) return;
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: `${brandSettings.name || 'Paper Wings'} ${brandSettings.subtitle || 'Library'}`,
    numberOfItems: books.length,
    itemListElement: books.slice(0, 30).map((b, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      item: {
        '@type': 'Book',
        name: b.title,
        author: { '@type': 'Person', name: b.author },
        ...(b.isbn ? { isbn: b.isbn } : {}),
        ...(b.published ? { datePublished: b.published } : {}),
        ...(b.description ? { description: b.description.slice(0, 300) } : {}),
        ...(b.paperbackUrl || b.kindleUrl ? { url: b.paperbackUrl || b.kindleUrl } : {}),
      },
    })),
  };
  scriptEl.textContent = JSON.stringify(schema);
}

// ==================== LANGUAGE & THEME ====================
function renderLangDropdown() {
  const menu = document.getElementById('langDropdownMenu');
  if (!menu) return;
  menu.innerHTML = LANGUAGES.map((l) => {
    const active = l.code === currentLang;
    return `
      <button
        type="button"
        data-action="select-lang"
        data-lang="${escapeHTML(l.code)}"
        class="w-full px-4 py-2.5 text-start text-xs sm:text-sm font-semibold flex items-center justify-between transition-colors min-h-[44px] ${
          active ? 'surface-accent-soft text-accent' : 'text-heading hover:surface-section'
        }"
      >
        <span>${escapeHTML(l.label)}</span>
        ${active ? '<span class="w-2 h-2 rounded-full bg-burntOrange"></span>' : ''}
      </button>
    `;
  }).join('');
}

function selectLanguage(code) {
  if (!LANGUAGES.some((l) => l.code === code)) return;
  currentLang = code;
  localStorage.setItem(LANG_KEY, code);
  document.getElementById('langDropdownMenu')?.classList.add('hidden');
  document.getElementById('langDropdownBtn')?.setAttribute('aria-expanded', 'false');
  applyLanguage();
}

function applyLanguage() {
  const langObj = LANGUAGES.find((l) => l.code === currentLang) || LANGUAGES[0];
  document.documentElement.lang = langObj.code;
  document.documentElement.dir = langObj.dir;
  document.getElementById('currentLangLabel').textContent = langObj.label;

  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    const val = t(key);
    if (val && typeof val === 'string') el.textContent = val;
  });

  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    const key = el.getAttribute('data-i18n-placeholder');
    const val = t(key);
    if (val && typeof val === 'string') el.placeholder = val;
  });

  document.querySelectorAll('[data-i18n-title]').forEach((el) => {
    const key = el.getAttribute('data-i18n-title');
    const val = t(key);
    if (val && typeof val === 'string') el.title = val;
  });

  renderLangDropdown();
  populateCategorySelects();
  renderCustomCategoriesList();
  renderCatalog();
  renderAdminList();
  updateResetButtonUI();
  if (activeDetailBookId) {
    const book = books.find((b) => b.id === activeDetailBookId);
    if (book) renderDetailModal(book);
  }
}

function applyTheme() {
  document.documentElement.setAttribute('data-theme', currentTheme);
  document.getElementById('themeIconSun')?.classList.toggle('hidden', currentTheme === 'light');
  document.getElementById('themeIconMoon')?.classList.toggle('hidden', currentTheme === 'dark');
}

function toggleTheme() {
  currentTheme = currentTheme === 'light' ? 'dark' : 'light';
  localStorage.setItem(THEME_KEY, currentTheme);
  applyTheme();
}

// ==================== COVER & CARD RENDERING ====================
function renderTypographicFallbackHTML(title, author) {
  return `
    <div class="w-full h-full bg-gradient-to-br from-[#1B3252] via-[#223E66] to-[#0E1929] text-[#FAF7F2] p-4 flex flex-col justify-between relative select-none">
      <div class="absolute inset-0 book-spine-overlay pointer-events-none"></div>
      <div class="relative z-10 text-[9px] uppercase tracking-widest text-[#E59A2E] font-semibold truncate">${escapeHTML(brandSettings.name || 'PAPER WINGS')}</div>
      <div class="relative z-10 my-auto text-center px-1">
        <div class="w-7 h-0.5 bg-[#D9732B] mx-auto mb-2.5 rounded-full"></div>
        <div class="font-display text-sm sm:text-base font-bold leading-snug line-clamp-4">${escapeHTML(title || 'Untitled')}</div>
      </div>
      <div class="relative z-10 pt-2 border-t border-white/15 text-center text-[10px] text-slate-300 truncate">${escapeHTML(author || '')}</div>
    </div>
  `;
}

function renderBookCoverHTML(book) {
  const safeCover = sanitizeCoverUrl(book.coverImage);
  const displayTitle = getLocalizedTitle(book);
  if (safeCover) {
    return `
      <div class="relative w-full book-cover-frame rounded-r-xl rounded-l-sm overflow-hidden surface-section" data-cover-frame="true" data-fallback-title="${escapeHTML(displayTitle)}" data-fallback-author="${escapeHTML(book.author)}">
        <img src="${escapeHTML(safeCover)}" alt="${escapeHTML(displayTitle)}" loading="lazy" class="w-full h-full object-cover pwl-cover-img" />
        <div class="absolute inset-0 book-spine-overlay pointer-events-none"></div>
      </div>
    `;
  }
  return `<div class="relative w-full book-cover-frame rounded-r-xl rounded-l-sm overflow-hidden">${renderTypographicFallbackHTML(displayTitle, book.author)}</div>`;
}

function renderBookCardHTML(book) {
  const catInfo = getCategoryInfo(book.category);
  const displayTitle = getLocalizedTitle(book);
  const amazonUrl = sanitizeExternalUrl(book.paperbackUrl) || sanitizeExternalUrl(book.kindleUrl) || '#';

  let priceHTML = '';
  if (book.kindlePrice && book.paperbackPrice) {
    priceHTML = `
      <div class="space-y-1 text-xs">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-muted">${escapeHTML(t('paperback'))}</span>
          ${renderPriceWithDiscountHTML(book.paperbackPrice, book.paperbackOriginalPrice, 'text-sm')}
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-muted">${escapeHTML(t('kindle'))}</span>
          ${renderPriceWithDiscountHTML(book.kindlePrice, book.kindleOriginalPrice, 'text-xs')}
        </div>
      </div>`;
  } else if (book.paperbackPrice) {
    priceHTML = `<div class="flex flex-wrap items-center gap-1.5 text-xs"><span class="text-muted">${escapeHTML(t('paperback'))}</span> ${renderPriceWithDiscountHTML(book.paperbackPrice, book.paperbackOriginalPrice, 'text-sm')}</div>`;
  } else if (book.kindlePrice) {
    priceHTML = `<div class="flex flex-wrap items-center gap-1.5 text-xs"><span class="text-muted">${escapeHTML(t('kindle'))}</span> ${renderPriceWithDiscountHTML(book.kindlePrice, book.kindleOriginalPrice, 'text-sm')}</div>`;
  } else {
    priceHTML = `<div class="text-xs text-muted">${escapeHTML(t('availableOnAmazon'))}</div>`;
  }

  const badgeText = book.badge ? book.badge : book.featured ? t('featuredTag') : '';
  const showOwnerEdit = isPublisher() && !isVisitorPreview;

  return `
    <article class="group surface-card rounded-3xl border border-theme p-4 sm:p-5 flex flex-col transition-all hover:-translate-y-0.5 relative">
      ${
        badgeText
          ? `<span class="absolute top-6 start-6 z-20 px-2.5 py-1 rounded-full bg-burntOrange text-white text-[10px] font-bold uppercase tracking-wider shadow-sm">${escapeHTML(badgeText)}</span>`
          : ''
      }
      ${
        showOwnerEdit
          ? `<button type="button" data-action="edit-book" data-id="${escapeHTML(book.id)}" title="${escapeHTML(t('editBookTitle'))}"
              class="absolute top-6 end-6 z-20 inline-flex items-center gap-1.5 px-3 min-h-[36px] rounded-full surface-card border border-burntOrange/50 text-accent text-xs font-bold shadow-md hover:bg-burntOrange hover:text-white transition-all">
              <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
              </svg>
              <span>${escapeHTML(t('editBtn'))}</span>
            </button>`
          : ''
      }
      <button type="button" data-action="open-detail" data-id="${escapeHTML(book.id)}" class="surface-section rounded-2xl p-5 mb-4 cursor-pointer flex items-center justify-center w-full text-start focus:outline-none focus:ring-2 focus:ring-burntOrange">
        <div class="w-36 sm:w-40 transition-transform duration-300 group-hover:-translate-y-1">
          ${renderBookCoverHTML(book)}
        </div>
      </button>

      <div class="flex items-center justify-between gap-2 mb-2">
        <button
          type="button"
          data-action="set-category"
          data-category="${escapeHTML(catInfo.key)}"
          class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold truncate hover:opacity-80 transition-opacity ${catInfo.badgeClass}"
        >
          <span>${catInfo.icon}</span>
          <span class="truncate">${escapeHTML(catInfo.label)}</span>
        </button>
        ${book.age ? `<span class="text-[11px] font-medium text-muted shrink-0">${escapeHTML(book.age)}</span>` : ''}
      </div>

      <h3 class="font-display text-xl font-bold text-heading leading-snug line-clamp-2">
        <button type="button" data-action="open-detail" data-id="${escapeHTML(book.id)}" class="text-start hover:text-accent transition-colors">
          ${escapeHTML(displayTitle)}
        </button>
      </h3>
      <p class="text-xs text-muted mt-1 mb-3">${escapeHTML(t('byAuthor'))} ${escapeHTML(book.author)}</p>

      <div class="mt-auto pt-3 border-t border-theme mb-4">${priceHTML}</div>

      <div class="flex items-center gap-2">
        <a href="${escapeHTML(amazonUrl)}" target="_blank" rel="noopener noreferrer"
          class="flex-1 inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3 rounded-xl btn-primary font-semibold text-xs shadow-sm">
          <span>${escapeHTML(t('buyOnAmazon'))}</span>
          <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
          </svg>
        </a>
        <button type="button" data-action="open-detail" data-id="${escapeHTML(book.id)}"
          class="min-h-[44px] px-3.5 rounded-xl surface-section border border-theme text-heading font-semibold text-xs hover:border-burntOrange transition-colors">
          ${escapeHTML(t('detailsBtn'))}
        </button>
      </div>
    </article>
  `;
}

function renderLoadingSkeleton() {
  const cards = Array.from({ length: 4 })
    .map(
      () => `
      <div class="surface-card rounded-3xl border border-theme p-5 space-y-4">
        <div class="surface-section rounded-2xl p-5 flex items-center justify-center">
          <div class="w-36 sm:w-40 book-cover-frame rounded-r-xl rounded-l-sm shimmer"></div>
        </div>
        <div class="h-4 w-24 rounded-full shimmer"></div>
        <div class="h-6 w-3/4 rounded-lg shimmer"></div>
        <div class="h-3.5 w-1/2 rounded-lg shimmer"></div>
        <div class="h-11 w-full rounded-xl shimmer mt-4"></div>
      </div>`
    )
    .join('');
  return `<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">${cards}</div>`;
}

// ==================== COUNTERS, PILLS & CATALOG ====================
function updateAllCounters() {
  const count = books.length;
  const activeCatCount = new Set(books.map((b) => b.category).filter(Boolean)).size;
  document.getElementById('headerCountBadge').textContent = String(count);
  document.getElementById('heroBookCount').textContent = String(count);
  document.getElementById('heroCategoryCount').textContent = String(activeCatCount);
  document.getElementById('adminHeaderTitle').textContent = `${t('adminTitlePrefix')} (${count})`;
  document.getElementById('adminListCount').textContent = String(count);
}

function updateViewModeButtons() {
  const gridBtn = document.getElementById('viewGridBtn');
  const shelvesBtn = document.getElementById('viewShelvesBtn');
  if (!gridBtn || !shelvesBtn) return;
  gridBtn.className = `inline-flex items-center gap-1.5 px-3 min-h-[38px] rounded-lg text-xs font-semibold transition-all ${
    viewMode === 'grid' ? 'bg-navy text-white shadow-sm' : 'text-body hover:text-heading'
  }`;
  shelvesBtn.className = `inline-flex items-center gap-1.5 px-3 min-h-[38px] rounded-lg text-xs font-semibold transition-all ${
    viewMode === 'shelves' ? 'bg-navy text-white shadow-sm' : 'text-body hover:text-heading'
  }`;
}

function renderCategoryPills() {
  const container = document.getElementById('categoryPills');
  if (!container) return;
  const allCats = getAllCategories();
  const counts = {};
  books.forEach((b) => {
    const info = getCategoryInfo(b.category);
    counts[info.key] = (counts[info.key] || 0) + 1;
  });

  const pills = [
    { key: '__ALL__', icon: '📚', label: t('allBooks'), count: books.length },
    ...allCats.map((c) => {
      const info = getCategoryInfo(c.key);
      return { key: c.key, icon: info.icon, label: info.label, count: counts[c.key] || 0 };
    }),
  ];

  container.innerHTML = pills
    .map((p) => {
      const active = p.key === activeCategory;
      return `
        <button
          type="button"
          data-action="set-category"
          data-category="${escapeHTML(p.key)}"
          class="shrink-0 inline-flex items-center gap-1.5 px-3.5 min-h-[44px] rounded-full text-xs sm:text-sm font-semibold transition-all border ${
            active
              ? 'bg-navy text-white border-navy shadow-sm'
              : 'surface-card text-body border-theme hover:border-burntOrange hover:text-accent'
          }"
        >
          <span>${p.icon}</span>
          <span>${escapeHTML(p.label)}</span>
          <span class="px-1.5 py-0.5 rounded-full text-[10px] font-bold ${active ? 'bg-white/20 text-white' : 'surface-section text-muted'}">${p.count}</span>
        </button>
      `;
    })
    .join('');
}

function getFilteredBooks() {
  const q = searchQuery.trim().toLowerCase();
  const list = books.filter((b) => {
    const catInfo = getCategoryInfo(b.category);
    const matchesCat = activeCategory === '__ALL__' || catInfo.key === activeCategory;
    const title = getLocalizedTitle(b).toLowerCase();
    const desc = getLocalizedDescription(b).toLowerCase();
    const matchesQuery =
      !q ||
      title.includes(q) ||
      (b.title && b.title.toLowerCase().includes(q)) ||
      (b.author && b.author.toLowerCase().includes(q)) ||
      (b.isbn && b.isbn.toLowerCase().includes(q)) ||
      catInfo.label.toLowerCase().includes(q) ||
      desc.includes(q);
    return matchesCat && matchesQuery;
  });

  if (sortBy === 'title-asc') {
    list.sort((a, b) => getLocalizedTitle(a).localeCompare(getLocalizedTitle(b)));
  } else if (sortBy === 'price-asc') {
    list.sort((a, b) => getLowestPrice(a) - getLowestPrice(b));
  } else if (sortBy === 'price-desc') {
    list.sort((a, b) => {
      const pa = getLowestPrice(a);
      const pb = getLowestPrice(b);
      return (pb === Infinity ? -1 : pb) - (pa === Infinity ? -1 : pa);
    });
  } else if (sortBy === 'newest') {
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  } else {
    list.sort(
      (a, b) =>
        Number(Boolean(b.featured)) - Number(Boolean(a.featured)) ||
        (a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
        (b.createdAt || 0) - (a.createdAt || 0)
    );
  }
  return list;
}

function renderCatalog() {
  updateAllCounters();
  updateViewModeButtons();
  renderCategoryPills();

  const container = document.getElementById('catalogContainer');
  const emptyShelf = document.getElementById('emptyShelfState');
  const noMatch = document.getElementById('noSearchMatchState');
  const countText = document.getElementById('catalogCountText');

  if (!booksLoaded) {
    emptyShelf.classList.add('hidden');
    noMatch.classList.add('hidden');
    countText.textContent = '';
    container.innerHTML = renderLoadingSkeleton();
    return;
  }

  if (books.length === 0) {
    container.innerHTML = '';
    emptyShelf.classList.remove('hidden');
    noMatch.classList.add('hidden');
    countText.textContent = t('shelfCountZero');
    return;
  }

  emptyShelf.classList.add('hidden');
  const filtered = getFilteredBooks();
  countText.textContent = I18N[currentLang].shelfCountShowing(filtered.length, books.length);

  if (filtered.length === 0) {
    container.innerHTML = '';
    noMatch.classList.remove('hidden');
    return;
  }

  noMatch.classList.add('hidden');

  if (viewMode === 'shelves') {
    const grouped = {};
    filtered.forEach((b) => {
      const info = getCategoryInfo(b.category);
      if (!grouped[info.key]) grouped[info.key] = [];
      grouped[info.key].push(b);
    });

    container.innerHTML = Object.keys(grouped)
      .map((catKey) => {
        const info = getCategoryInfo(catKey);
        const items = grouped[catKey];
        return `
          <section class="mb-10">
            <div class="flex items-center justify-between gap-3 pb-3 mb-5 border-b border-theme">
              <div class="flex items-center gap-2.5">
                <span class="text-xl">${info.icon}</span>
                <h3 class="font-display text-xl sm:text-2xl font-bold text-heading">${escapeHTML(info.label)}</h3>
                <span class="px-2.5 py-0.5 rounded-full surface-section border border-theme text-xs font-bold text-muted">${items.length}</span>
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">
              ${items.map(renderBookCardHTML).join('')}
            </div>
          </section>
        `;
      })
      .join('');
  } else {
    container.innerHTML = `
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">
        ${filtered.map(renderBookCardHTML).join('')}
      </div>
    `;
  }
}

function resetFilters() {
  activeCategory = '__ALL__';
  searchQuery = '';
  sortBy = 'featured';
  document.getElementById('desktopSearchInput').value = '';
  document.getElementById('mobileSearchInput').value = '';
  document.getElementById('sortSelect').value = 'featured';
  renderCatalog();
}

// ==================== PUBLISHER / VISITOR UI STATE ====================
function updateOwnerVisibility() {
  const showControls = isPublisher() && !isVisitorPreview;
  document.getElementById('ownerHeaderControls').classList.toggle('hidden', !showControls);
  document.getElementById('emptyShelfOwnerAction').classList.toggle('hidden', !showControls);
  document.getElementById('emptyDescOwner').classList.toggle('hidden', !showControls);
  document.getElementById('emptyDescVisitor').classList.toggle('hidden', showControls);
  document.getElementById('visitorPreviewBar').classList.toggle('hidden', !(isPublisher() && isVisitorPreview));
  document.getElementById('ownerLockBtn').classList.toggle('opacity-100', isPublisher());
  document.getElementById('ownerLockBtn').classList.toggle('text-accent', isPublisher());

  const userDisplay = document.getElementById('signedInUserEmail');
  if (userDisplay) {
    userDisplay.textContent = currentUser?.email || '';
  }

  const editorsSection = document.getElementById('editorsManagerSection');
  if (editorsSection) {
    editorsSection.classList.toggle('hidden', publisherRole !== 'owner');
  }

  renderCatalog();
  if (activeDetailBookId) {
    const activeBook = books.find((b) => b.id === activeDetailBookId);
    if (activeBook) renderDetailModal(activeBook);
  }
}

function setVisitorPreview(enable) {
  isVisitorPreview = Boolean(enable);
  if (isVisitorPreview) closeAdminModal();
  updateOwnerVisibility();
}

// ==================== OWNER AUTH GATE ====================
function openOwnerAuthModal() {
  if (isPublisher()) {
    setVisitorPreview(false);
    openAdminModal('add');
    return;
  }

  const modal = document.getElementById('ownerAuthModal');
  const errEl = document.getElementById('ownerAuthError');
  const browserLink = document.getElementById('openInBrowserLink');
  const signOutWrongBtn = document.getElementById('wrongAccountSignOutBtn');

  errEl.classList.add('hidden');
  errEl.textContent = '';

  const standaloneUrl = new URL(window.location.href);
  if (standaloneUrl.hostname === '127.0.0.1') standaloneUrl.hostname = 'localhost';
  browserLink.href = standaloneUrl.toString();
  const inIframe = window.self !== window.top;
  browserLink.classList.toggle('hidden', !inIframe);

  if (currentUser && !isPublisher()) {
    errEl.textContent = t('unauthorizedMsg');
    errEl.classList.remove('hidden');
    signOutWrongBtn.classList.remove('hidden');
  } else {
    signOutWrongBtn.classList.add('hidden');
  }

  modal.classList.remove('hidden');
  document.body.classList.add('overflow-hidden');
}

function closeOwnerAuthModal() {
  document.getElementById('ownerAuthModal').classList.add('hidden');
  document.body.classList.remove('overflow-hidden');
}

async function handleGoogleSignInClick() {
  const errEl = document.getElementById('ownerAuthError');
  const browserLink = document.getElementById('openInBrowserLink');
  const btn = document.getElementById('googleSignInBtn');
  errEl.classList.add('hidden');
  btn.disabled = true;

  try {
    await signInPublisherWithGoogle();
  } catch (err) {
    const code = err?.code || '';
    if (
      code === 'auth/popup-blocked' ||
      code === 'auth/popup-closed-by-user' ||
      code === 'auth/cancelled-popup-request' ||
      code === 'auth/unauthorized-domain'
    ) {
      browserLink.classList.remove('hidden');
    }
    errEl.textContent = err?.message || 'Sign-in could not be completed.';
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
}

async function verifyPublisherRole(user) {
  if (!user) {
    publisherRole = null;
    detachEditorsListener();
    updateOwnerVisibility();
    return;
  }

  try {
    const token = await user.getIdToken();
    const res = await fetch('/api/owner-status', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      const data = await res.json();
      if (data.authorized) {
        publisherRole = data.role;
        if (publisherRole === 'owner') attachEditorsListener();
        else detachEditorsListener();
        closeOwnerAuthModal();
        updateOwnerVisibility();
        return;
      }
    }
  } catch {}

  publisherRole = null;
  detachEditorsListener();
  updateOwnerVisibility();
  const modal = document.getElementById('ownerAuthModal');
  if (!modal.classList.contains('hidden')) {
    const errEl = document.getElementById('ownerAuthError');
    errEl.textContent = t('unauthorizedMsg');
    errEl.classList.remove('hidden');
    document.getElementById('wrongAccountSignOutBtn').classList.remove('hidden');
  }
}

function attachEditorsListener() {
  detachEditorsListener();
  if (publisherRole !== 'owner') return;
  unsubEditors = onSnapshot(
    collection(db, 'editors'),
    (snap) => {
      editorsList = snap.docs.map((d) => ({ email: d.id, ...d.data() }));
      renderEditorsList();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, 'editors');
      } catch {}
    }
  );
}

function detachEditorsListener() {
  if (unsubEditors) {
    unsubEditors();
    unsubEditors = null;
  }
  editorsList = [];
}

function renderEditorsList() {
  const container = document.getElementById('editorsListContainer');
  if (!container) return;
  if (editorsList.length === 0) {
    container.innerHTML = `<p class="text-xs text-muted">—</p>`;
    return;
  }
  container.innerHTML = editorsList
    .map(
      (ed) => `
      <div class="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl surface-section border border-theme text-xs">
        <div class="min-w-0">
          <span class="font-semibold text-heading font-mono block truncate">${escapeHTML(ed.email)}</span>
          ${ed.label ? `<span class="text-[11px] text-muted truncate block">${escapeHTML(ed.label)}</span>` : ''}
        </div>
        <button type="button" data-action="remove-editor" data-email="${escapeHTML(ed.email)}" class="text-rose-500 hover:underline font-semibold shrink-0 px-2 min-h-[36px]">${escapeHTML(t('deleteBtn'))}</button>
      </div>`
    )
    .join('');
}

// ==================== DETAIL MODAL ====================
function openDetailModal(bookId) {
  const book = books.find((b) => b.id === bookId);
  if (!book) return;
  activeDetailBookId = bookId;
  activeDetailFormat = sanitizeExternalUrl(book.paperbackUrl) ? 'paperback' : 'kindle';
  renderDetailModal(book);
  document.getElementById('detailModal').classList.remove('hidden');
  document.body.classList.add('overflow-hidden');
}

function closeDetailModal() {
  document.getElementById('detailModal').classList.add('hidden');
  document.body.classList.remove('overflow-hidden');
  activeDetailBookId = null;
}

function renderDetailModal(book) {
  const catInfo = getCategoryInfo(book.category);
  const displayTitle = getLocalizedTitle(book);
  const displayDesc = getLocalizedDescription(book);
  const pbUrl = sanitizeExternalUrl(book.paperbackUrl);
  const kdUrl = sanitizeExternalUrl(book.kindleUrl);
  const hasBoth = Boolean(pbUrl && kdUrl);
  const activeUrl = activeDetailFormat === 'kindle' && kdUrl ? kdUrl : pbUrl || kdUrl || '#';
  const activePrice = activeDetailFormat === 'kindle' && kdUrl ? book.kindlePrice : book.paperbackPrice;
  const activeOriginalPrice = activeDetailFormat === 'kindle' && kdUrl ? book.kindleOriginalPrice : book.paperbackOriginalPrice;
  const activeFormatLabel = activeDetailFormat === 'kindle' && kdUrl ? t('kindle') : t('paperback');

  const pills = [
    book.age ? escapeHTML(book.age) : '',
    book.pages ? `${escapeHTML(book.pages)} ${escapeHTML(t('pagesSuffix'))}` : '',
    book.bookLang ? escapeHTML(book.bookLang) : '',
    book.isbn ? `${escapeHTML(t('isbnLabel'))}: ${escapeHTML(book.isbn)}` : '',
    book.published ? `${escapeHTML(t('publishedLabel'))}: ${escapeHTML(book.published)}` : '',
  ]
    .filter(Boolean)
    .map((label) => `<span class="px-2.5 py-1 rounded-full surface-section border border-theme text-body text-xs font-medium">${label}</span>`)
    .join('');

  document.getElementById('detailModalContent').innerHTML = `
    <div class="md:col-span-5 surface-section p-6 sm:p-8 flex items-center justify-center border-b md:border-b-0 md:border-e border-theme">
      <div class="w-44 sm:w-52">${renderBookCoverHTML(book)}</div>
    </div>
    <div class="md:col-span-7 p-6 sm:p-8 space-y-5">
      <div>
        <div class="flex flex-wrap items-center gap-2 mb-2">
          <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold ${catInfo.badgeClass}">${catInfo.icon} ${escapeHTML(catInfo.label)}</span>
          ${pills}
        </div>
        <h2 class="font-display text-2xl sm:text-3xl font-bold text-heading leading-tight">${escapeHTML(displayTitle)}</h2>
        <p class="text-sm text-muted mt-1">${escapeHTML(t('byAuthor'))} <span class="font-semibold text-heading">${escapeHTML(book.author)}</span></p>
      </div>

      <p class="text-sm text-body leading-relaxed whitespace-pre-line">${escapeHTML(displayDesc || t('availableOnAmazon'))}</p>

      ${
        hasBoth
          ? `<div>
              <span class="block text-xs font-semibold uppercase tracking-wider text-muted mb-2">${escapeHTML(t('selectEdition'))}</span>
              <div class="grid grid-cols-2 gap-3">
                <button type="button" data-action="select-format" data-format="paperback" class="p-3.5 rounded-2xl border-2 text-start transition-all min-h-[60px] ${
                  activeDetailFormat === 'paperback' ? 'border-burntOrange surface-accent-soft' : 'border-theme surface-elevated'
                }">
                  <span class="block text-xs font-bold text-heading">${escapeHTML(t('paperback'))}</span>
                  <span class="block text-sm font-bold mt-1">${book.paperbackPrice ? renderPriceWithDiscountHTML(book.paperbackPrice, book.paperbackOriginalPrice, 'text-sm') : `<span class="text-accent">${escapeHTML(t('viewOnAmazon'))}</span>`}</span>
                </button>
                <button type="button" data-action="select-format" data-format="kindle" class="p-3.5 rounded-2xl border-2 text-start transition-all min-h-[60px] ${
                  activeDetailFormat === 'kindle' ? 'border-burntOrange surface-accent-soft' : 'border-theme surface-elevated'
                }">
                  <span class="block text-xs font-bold text-heading">${escapeHTML(t('kindle'))}</span>
                  <span class="block text-sm font-bold mt-1">${book.kindlePrice ? renderPriceWithDiscountHTML(book.kindlePrice, book.kindleOriginalPrice, 'text-sm') : `<span class="text-accent">${escapeHTML(t('viewOnAmazon'))}</span>`}</span>
                </button>
              </div>
            </div>`
          : `<div class="p-3.5 rounded-2xl surface-section border border-theme flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs font-semibold text-body">${escapeHTML(activeFormatLabel)}</span>
              <span class="text-base font-bold">${activePrice ? renderPriceWithDiscountHTML(activePrice, activeOriginalPrice, 'text-base') : `<span class="text-heading">${escapeHTML(t('availableOnAmazon'))}</span>`}</span>
            </div>`
      }

      <div class="flex flex-col sm:flex-row gap-2.5">
        <a href="${escapeHTML(activeUrl)}" target="_blank" rel="noopener noreferrer"
          class="flex-1 inline-flex items-center justify-center gap-2 min-h-[48px] px-5 rounded-xl btn-primary font-bold text-sm shadow-sm">
          ${escapeHTML(t('buyOnAmazon'))} ${activePrice ? '• ' + escapeHTML(activePrice) : ''} &#8599;
        </a>
        <button type="button" data-action="share-book" data-id="${escapeHTML(book.id)}"
          class="min-h-[48px] px-4 rounded-xl surface-section border border-theme text-heading text-xs font-semibold hover:border-burntOrange transition-colors">
          ${escapeHTML(t('shareBook'))}
        </button>
        ${
          isPublisher() && !isVisitorPreview
            ? `<button type="button" data-action="edit-book" data-id="${escapeHTML(book.id)}"
                class="inline-flex items-center justify-center gap-1.5 min-h-[48px] px-4 rounded-xl surface-accent-soft border border-burntOrange/50 text-accent text-xs font-bold hover:bg-burntOrange hover:text-white transition-colors">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                </svg>
                <span>${escapeHTML(t('editBtn'))}</span>
              </button>`
            : ''
        }
      </div>
    </div>
  `;
}

// ==================== PUBLISHER STUDIO MODAL ====================
function switchAdminTab(tabName) {
  activeAdminTab = tabName;
  ['add', 'catalog', 'brand', 'backup'].forEach((name) => {
    document.getElementById(`tabPanel-${name}`)?.classList.toggle('hidden', name !== tabName);
    const btn = document.getElementById(`tabBtn-${name}`);
    if (!btn) return;
    if (name === tabName) {
      btn.classList.add('border-burntOrange', 'text-accent');
      btn.classList.remove('border-transparent', 'text-muted');
    } else {
      btn.classList.remove('border-burntOrange', 'text-accent');
      btn.classList.add('border-transparent', 'text-muted');
    }
  });
}

function openAdminModal(tab = 'add') {
  if (!isPublisher()) {
    openOwnerAuthModal();
    return;
  }
  pendingDeleteId = null;
  pendingResetConfirm = false;
  updateResetButtonUI();
  populateCategorySelects();
  renderCustomCategoriesList();
  renderEditorsList();
  resetAdminForm();
  document.getElementById('lastPublishedBanner')?.classList.add('hidden');
  renderAdminList();
  switchAdminTab(tab);
  document.getElementById('adminModal').classList.remove('hidden');
  document.body.classList.add('overflow-hidden');
}

function closeAdminModal() {
  document.getElementById('adminModal').classList.add('hidden');
  document.getElementById('lastPublishedBanner')?.classList.add('hidden');
  document.body.classList.remove('overflow-hidden');
  resetAdminForm();
}

function compressImageFile(file, maxWidth = 600, mime = 'image/jpeg', quality = 0.8) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Read error'));
    reader.onload = (e) => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image'));
      img.onload = () => {
        let w = img.width;
        let h = img.height;
        if (w > maxWidth) {
          h = Math.round((h * maxWidth) / w);
          w = maxWidth;
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL(mime, quality);
        if (dataUrl.length > 340000 && quality > 0.55) {
          resolve(canvas.toDataURL('image/jpeg', 0.6));
          return;
        }
        resolve(dataUrl);
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

function updateCoverPreview() {
  const src = sanitizeCoverUrl(
    document.getElementById('formCoverData').value.trim() || document.getElementById('formCoverUrl').value.trim()
  );
  const box = document.getElementById('coverPreviewBox');
  const clearBtn = document.getElementById('clearCoverBtn');
  if (src) {
    clearBtn.classList.remove('hidden');
    box.innerHTML = `<img src="${escapeHTML(src)}" alt="Preview" class="w-full h-full object-cover" />`;
  } else {
    clearBtn.classList.add('hidden');
    box.innerHTML = `<div class="w-full h-full bg-navy text-white flex items-center justify-center text-[9px] text-center p-1 font-display">Auto</div>`;
  }
}

function clearCoverPreview() {
  document.getElementById('formCoverData').value = '';
  document.getElementById('formCoverUrl').value = '';
  document.getElementById('formCoverFile').value = '';
  updateCoverPreview();
}

function renderAdminList() {
  updateAllCounters();
  const container = document.getElementById('adminBookList');
  if (!container) return;
  const filterCat = document.getElementById('adminCatFilter')?.value || '__ALL__';
  const ordered = [...books].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (b.createdAt || 0) - (a.createdAt || 0));
  const list = filterCat === '__ALL__' ? ordered : ordered.filter((b) => getCategoryInfo(b.category).key === filterCat);

  if (list.length === 0) {
    container.innerHTML = `
      <div class="surface-card p-7 rounded-2xl border border-theme text-center">
        <p class="font-display text-lg font-bold text-heading">${escapeHTML(t('noBooksAdmin'))}</p>
        <p class="text-xs text-muted mt-1">${escapeHTML(t('noBooksAdminSub'))}</p>
      </div>
    `;
    return;
  }

  container.innerHTML = list
    .map((book) => {
      const isPending = pendingDeleteId === book.id;
      const catInfo = getCategoryInfo(book.category);
      const safeCover = sanitizeCoverUrl(book.coverImage);
      return `
        <div class="surface-card p-3.5 rounded-2xl border border-theme flex flex-wrap sm:flex-nowrap items-center gap-3">
          <div class="w-11 shrink-0 rounded-md overflow-hidden border border-theme" style="aspect-ratio: 2/3;">
            ${safeCover ? `<img src="${escapeHTML(safeCover)}" alt="" class="w-full h-full object-cover" />` : `<div class="w-full h-full bg-navy text-white flex items-center justify-center text-[8px] font-display">PW</div>`}
          </div>
          <div class="flex-1 min-w-0">
            <h4 class="font-display font-bold text-base text-heading truncate">${escapeHTML(book.title)}</h4>
            <div class="flex items-center gap-2 text-[11px] text-muted">
              <span class="truncate">${catInfo.icon} ${escapeHTML(catInfo.label)}</span>
              <span>&bull;</span>
              <span class="text-emerald-600 font-semibold">${escapeHTML(t('amazonLinked'))}</span>
            </div>
          </div>
          <div class="flex items-center gap-1 shrink-0 flex-wrap">
            <button type="button" data-action="move-up" data-id="${escapeHTML(book.id)}" title="Move Up" class="w-8 h-8 rounded-lg surface-section text-heading text-xs font-bold border border-theme hover:border-burntOrange">↑</button>
            <button type="button" data-action="move-down" data-id="${escapeHTML(book.id)}" title="Move Down" class="w-8 h-8 rounded-lg surface-section text-heading text-xs font-bold border border-theme hover:border-burntOrange">↓</button>
            <button type="button" data-action="duplicate-book" data-id="${escapeHTML(book.id)}" class="px-2.5 h-8 rounded-lg surface-section text-body text-xs font-semibold hover:border-burntOrange border border-theme">${escapeHTML(t('duplicateBtn'))}</button>
            <button type="button" data-action="edit-book" data-id="${escapeHTML(book.id)}" class="inline-flex items-center gap-1 px-3 h-8 rounded-lg surface-accent-soft text-accent text-xs font-bold hover:bg-burntOrange hover:text-white border border-burntOrange/40 transition-colors">
              <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
              </svg>
              <span>${escapeHTML(t('editBtn'))}</span>
            </button>
            ${
              isPending
                ? `<button type="button" data-action="confirm-delete" data-id="${escapeHTML(book.id)}" class="px-2.5 h-8 rounded-lg bg-rose-600 text-white text-xs font-semibold">${escapeHTML(t('confirmBtn'))}</button>`
                : `<button type="button" data-action="request-delete" data-id="${escapeHTML(book.id)}" class="px-2.5 h-8 rounded-lg bg-rose-500/10 text-rose-600 text-xs font-semibold">${escapeHTML(t('deleteBtn'))}</button>`
            }
          </div>
        </div>
      `;
    })
    .join('');
}

function editBook(bookId) {
  if (!isPublisher()) {
    openOwnerAuthModal();
    return;
  }
  const book = books.find((b) => b.id === bookId);
  if (!book) return;

  closeDetailModal();

  const adminModal = document.getElementById('adminModal');
  if (adminModal.classList.contains('hidden')) {
    pendingDeleteId = null;
    pendingResetConfirm = false;
    updateResetButtonUI();
    populateCategorySelects();
    renderCustomCategoriesList();
    renderEditorsList();
    renderAdminList();
    adminModal.classList.remove('hidden');
    document.body.classList.add('overflow-hidden');
  }

  switchAdminTab('add');
  document.getElementById('lastPublishedBanner')?.classList.add('hidden');

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val ?? '';
  };

  setVal('editBookId', book.id);
  setVal('formTitle', book.title);
  setVal('formAuthor', book.author);
  setVal('formCategory', getCategoryInfo(book.category).key);
  setVal('formAge', book.age);
  setVal('formPages', book.pages);
  setVal('formBookLang', book.bookLang);
  setVal('formIsbn', book.isbn);
  setVal('formPublished', book.published);
  setVal('formBadge', book.badge);
  document.getElementById('formFeatured').checked = Boolean(book.featured);
  setVal('formPaperbackUrl', book.paperbackUrl);
  setVal('formPaperbackPrice', book.paperbackPrice);
  setVal('formPaperbackOriginalPrice', book.paperbackOriginalPrice);
  setVal('formKindleUrl', book.kindleUrl);
  setVal('formKindlePrice', book.kindlePrice);
  setVal('formKindleOriginalPrice', book.kindleOriginalPrice);
  const hasAnyOrig = Boolean((book.paperbackOriginalPrice && book.paperbackOriginalPrice.trim()) || (book.kindleOriginalPrice && book.kindleOriginalPrice.trim()));
  const discCheck = document.getElementById('formHasDiscount');
  if (discCheck) discCheck.checked = hasAnyOrig;
  updateDiscountPreviews();
  setVal('formDescription', book.description);

  ['ar', 'fr', 'de', 'zh', 'hi'].forEach((lang) => {
    setVal(`formTitle_${lang}`, book[`title_${lang}`]);
    setVal(`formDesc_${lang}`, book[`description_${lang}`]);
  });

  if (book.coverImage && book.coverImage.startsWith('data:')) {
    setVal('formCoverData', book.coverImage);
    setVal('formCoverUrl', '');
  } else {
    setVal('formCoverData', '');
    setVal('formCoverUrl', book.coverImage);
  }
  updateCoverPreview();

  document.getElementById('adminFormTitle').textContent = t('editBookTitle');
  document.getElementById('adminSubmitBtn').textContent = t('updateBookBtn');
  document.getElementById('cancelEditBtn').classList.remove('hidden');
  resetAutoFillInputs();

  const modalBody = document.getElementById('adminModalBody');
  if (modalBody) modalBody.scrollTo({ top: 0, behavior: 'smooth' });
  document.getElementById('formTitle')?.focus();
}

function resetAutoFillInputs() {
  const urlInput = document.getElementById('amazonAutoFillInput');
  if (urlInput) urlInput.value = '';
  const pasteArea = document.getElementById('quickPasteTextarea');
  if (pasteArea) pasteArea.value = '';
  document.getElementById('quickPastePanel')?.classList.add('hidden');
  setAutoFillStatus('', false);
}

function resetAdminForm() {
  document.getElementById('adminBookForm')?.reset();
  document.getElementById('editBookId').value = '';
  document.getElementById('formCoverData').value = '';
  document.getElementById('formLinkError').classList.add('hidden');
  document.getElementById('adminFormTitle').textContent = t('addNewBook');
  document.getElementById('adminSubmitBtn').textContent = t('publishBookBtn');
  document.getElementById('cancelEditBtn').classList.add('hidden');
  const discCheck = document.getElementById('formHasDiscount');
  if (discCheck) discCheck.checked = false;
  updateDiscountPreviews();
  resetAutoFillInputs();
  updateCoverPreview();
}

function updateResetButtonUI() {
  const btn = document.getElementById('resetCatalogBtn');
  if (btn) btn.textContent = pendingResetConfirm ? t('resetCatalogConfirm') : t('resetCatalog');
}

// ==================== SERVER-SIDE AMAZON AUTO-FILL ====================
function setAutoFillStatus(msg, show = true) {
  const el = document.getElementById('autoFillStatus');
  if (!el) return;
  if (!show) {
    el.classList.add('hidden');
    return;
  }
  el.textContent = msg;
  el.classList.remove('hidden');
}

function setFetchLoading(loading) {
  document.getElementById('fetchAmazonBtn').disabled = loading;
  const pasteBtn = document.getElementById('extractPasteBtn');
  if (pasteBtn) pasteBtn.disabled = loading;
  document.getElementById('fetchSpinner').classList.toggle('hidden', !loading);
  document.getElementById('fetchBtnText').textContent = loading ? t('fetchingBtn') : t('fetchDetailsBtn');
}

function applyExtractedBookData(data, meta, { clearBefore = false } = {}) {
  if (clearBefore && !document.getElementById('editBookId')?.value) {
    document.getElementById('adminBookForm')?.reset();
    document.getElementById('formCoverData').value = '';
    const discCheck = document.getElementById('formHasDiscount');
    if (discCheck) discCheck.checked = false;
  }

  const setIf = (id, val) => {
    if (val) {
      const el = document.getElementById(id);
      if (el) el.value = val;
    }
  };
  setIf('formTitle', data.title);
  setIf('formAuthor', data.author);
  setIf('formDescription', data.description);
  setIf('formAge', data.age);
  setIf('formPages', data.pages);
  setIf('formBookLang', data.bookLang);
  setIf('formIsbn', data.isbn);
  setIf('formPublished', data.published);
  setIf('formPaperbackPrice', data.paperbackPrice);
  setIf('formKindlePrice', data.kindlePrice);

  if (data.paperbackOriginalPrice || data.kindleOriginalPrice) {
    setIf('formPaperbackOriginalPrice', data.paperbackOriginalPrice);
    setIf('formKindleOriginalPrice', data.kindleOriginalPrice);
    const discCheck = document.getElementById('formHasDiscount');
    if (discCheck) discCheck.checked = true;
  }
  updateDiscountPreviews();

  const targetUrl = meta?.url || sanitizeExternalUrl(data.detectedUrl || '');
  if (targetUrl) {
    if (meta?.isKindleHint) setIf('formKindleUrl', targetUrl);
    else setIf('formPaperbackUrl', targetUrl);
    const autoInput = document.getElementById('amazonAutoFillInput');
    if (autoInput && !autoInput.value.trim()) autoInput.value = targetUrl;
  }

  const safeCover = sanitizeCoverUrl(data.coverUrl);
  if (safeCover) {
    document.getElementById('formCoverData').value = '';
    document.getElementById('formCoverUrl').value = safeCover;
  }
  updateCoverPreview();

  if (data.categoryKey && BUILTIN_CATEGORIES.some((c) => c.key === data.categoryKey)) {
    document.getElementById('formCategory').value = data.categoryKey;
  }
}

async function runAmazonAutoFill(isQuickPaste = false) {
  if (!isPublisher()) return;
  const rawUrl = document.getElementById('amazonAutoFillInput').value.trim();
  const pastedText = isQuickPaste ? document.getElementById('quickPasteTextarea').value.trim() : '';

  if (!isQuickPaste && (!rawUrl || !/amazon\.|a\.co|amzn\./i.test(rawUrl))) {
    setAutoFillStatus(t('statusInvalidUrl'), true);
    return;
  }
  if (isQuickPaste && !pastedText) {
    setAutoFillStatus(t('statusPasteEmpty'), true);
    return;
  }

  setFetchLoading(true);
  setAutoFillStatus(t('statusStep1'), true);

  try {
    const token = await currentUser.getIdToken();
    const res = await fetch('/api/amazon-autofill', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ url: rawUrl, pastedText }),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) {
      setAutoFillStatus(json.error || t('statusPartial'), true);
      return;
    }
    applyExtractedBookData(json.data || {}, json.meta || null, { clearBefore: !isQuickPaste });
    if (json.meta?.url && !isQuickPaste) {
      document.getElementById('amazonAutoFillInput').value = json.meta.url;
    }
    if ((isQuickPaste && json.complete) || json.complete) {
      setAutoFillStatus(t('statusDone'), true);
    } else {
      setAutoFillStatus(t('statusPartial'), true);
      document.getElementById('quickPastePanel').classList.remove('hidden');
    }
  } catch {
    setAutoFillStatus(t('statusPartial'), true);
    document.getElementById('quickPastePanel').classList.remove('hidden');
  } finally {
    setFetchLoading(false);
  }
}

// ==================== EXPORT & IMPORT JSON ====================
function exportCatalogJSON() {
  const payload = {
    books,
    customCategories,
    brandSettings: {
      name: brandSettings.name,
      subtitle: brandSettings.subtitle,
      amazon: brandSettings.amazon,
      instagram: brandSettings.instagram,
      pinterest: brandSettings.pinterest,
      youtube: brandSettings.youtube,
    },
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'paper-wings-library-backup.json';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast(t('toastExported'));
}

async function importCatalogFromJSON(file) {
  if (!isPublisher() || !file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const incomingBooks = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.books) ? parsed.books : [];

    const batch = writeBatch(db);
    let importedCount = 0;

    incomingBooks.slice(0, 200).forEach((item, index) => {
      const pbUrl = sanitizeExternalUrl(item.paperbackUrl || item.paperback_url || '');
      const kdUrl = sanitizeExternalUrl(item.kindleUrl || item.ebookUrl || '');
      if (!item.title || (!pbUrl && !kdUrl)) return;
      const existingBook = item.id ? books.find((b) => b.id === item.id) : null;
      const docPayload = buildBookDocPayload(
        {
          ...item,
          coverImage: item.coverImage || item.cover || '',
          paperbackUrl: pbUrl,
          kindleUrl: kdUrl,
          paperbackPrice: item.paperbackPrice != null ? String(item.paperbackPrice) : '',
          kindlePrice: item.kindlePrice != null ? String(item.kindlePrice) : item.ebookPrice != null ? String(item.ebookPrice) : '',
          age: item.age || item.ageRange || '',
          bookLang: item.bookLang || item.language || '',
          sortOrder: Number.isInteger(item.sortOrder) ? item.sortOrder : index,
        },
        existingBook
      );
      batch.set(doc(db, 'books', docPayload.id), docPayload);
      importedCount += 1;
    });

    if (importedCount > 0) {
      await batch.commit();
    }

    if (parsed && !Array.isArray(parsed)) {
      const nextSettings = {};
      if (Array.isArray(parsed.customCategories)) nextSettings.customCategories = parsed.customCategories;
      if (parsed.brandSettings) Object.assign(nextSettings, parsed.brandSettings);
      if (Object.keys(nextSettings).length > 0) {
        await saveStoreSettingsToCloud(nextSettings);
      }
    }

    showToast(`Imported ${importedCount} books`);
  } catch {
    showToast('Invalid JSON file or permission error.');
  }
}

// ==================== FIRESTORE REALTIME SUBSCRIPTIONS ====================
function initCloudListeners() {
  onSnapshot(
    query(collection(db, 'books'), orderBy('createdAt', 'desc')),
    (snap) => {
      books = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      booksLoaded = true;
      populateCategorySelects();
      renderCatalog();
      renderAdminList();
      updateStructuredDataJSONLD();
      if (activeDetailBookId) {
        const current = books.find((b) => b.id === activeDetailBookId);
        if (current) renderDetailModal(current);
        else closeDetailModal();
      }
    },
    (err) => {
      booksLoaded = true;
      renderCatalog();
      try {
        handleFirestoreError(err, OperationType.LIST, 'books');
      } catch {}
    }
  );

  onSnapshot(
    doc(db, 'settings', 'store'),
    (snap) => {
      if (snap.exists()) {
        const d = snap.data();
        brandSettings = {
          name: d.name || 'PAPER WINGS',
          subtitle: d.subtitle || 'LIBRARY',
          customLogoData: d.customLogoData || '',
          amazon: d.amazon || '',
          instagram: d.instagram || '',
          pinterest: d.pinterest || '',
          youtube: d.youtube || '',
        };
        customCategories = Array.isArray(d.customCategories) ? d.customCategories : [];
      }
      renderBrandUI();
      populateCategorySelects();
      renderCustomCategoriesList();
      renderCatalog();
      updateStructuredDataJSONLD();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.GET, 'settings/store');
      } catch {}
    }
  );
}

// ==================== INITIALIZATION & EVENT DELEGATION ====================
document.addEventListener('DOMContentLoaded', () => {
  // Preferences (English default per specification)
  const savedLang = localStorage.getItem(LANG_KEY);
  currentLang = LANGUAGES.some((l) => l.code === savedLang) ? savedLang : 'en';
  currentTheme = localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light';

  applyTheme();
  renderBrandUI();
  applyLanguage();
  updateOwnerVisibility();

  // Start real-time public catalog & settings listeners
  initCloudListeners();

  // Track Firebase Auth state
  onAuthStateChanged(auth, (user) => {
    currentUser = user;
    verifyPublisherRole(user);
  });

  // Safe image error fallback delegation (no inline JS handlers)
  document.addEventListener(
    'error',
    (e) => {
      const img = e.target;
      if (img instanceof HTMLImageElement && img.classList.contains('pwl-cover-img')) {
        const frame = img.closest('[data-cover-frame]');
        if (frame) {
          frame.innerHTML = renderTypographicFallbackHTML(
            frame.getAttribute('data-fallback-title') || '',
            frame.getAttribute('data-fallback-author') || ''
          );
        }
      }
    },
    true
  );

  // Global click delegation
  document.addEventListener('click', async (e) => {
    const langWrapper = document.getElementById('langDropdownWrapper');
    if (langWrapper && !langWrapper.contains(e.target)) {
      document.getElementById('langDropdownMenu')?.classList.add('hidden');
      document.getElementById('langDropdownBtn')?.setAttribute('aria-expanded', 'false');
    }

    const trigger = e.target.closest('[data-action]');
    if (!trigger) return;
    const action = trigger.getAttribute('data-action');

    if (action === 'select-lang') {
      selectLanguage(trigger.getAttribute('data-lang'));
    } else if (action === 'set-category') {
      activeCategory = trigger.getAttribute('data-category') || '__ALL__';
      renderCatalog();
    } else if (action === 'open-detail') {
      openDetailModal(trigger.getAttribute('data-id'));
    } else if (action === 'select-format') {
      activeDetailFormat = trigger.getAttribute('data-format');
      const book = books.find((b) => b.id === activeDetailBookId);
      if (book) renderDetailModal(book);
    } else if (action === 'share-book') {
      const book = books.find((b) => b.id === trigger.getAttribute('data-id'));
      if (book) {
        const url = sanitizeExternalUrl(book.paperbackUrl) || sanitizeExternalUrl(book.kindleUrl) || window.location.href;
        copyToClipboard(`${getLocalizedTitle(book)} — ${url}`);
      }
    } else if (action === 'edit-book') {
      editBook(trigger.getAttribute('data-id'));
    } else if (action === 'duplicate-book') {
      await duplicateBookInCloud(trigger.getAttribute('data-id'));
    } else if (action === 'move-up') {
      await reorderBookInCloud(trigger.getAttribute('data-id'), -1);
    } else if (action === 'move-down') {
      await reorderBookInCloud(trigger.getAttribute('data-id'), 1);
    } else if (action === 'request-delete') {
      pendingDeleteId = trigger.getAttribute('data-id');
      renderAdminList();
    } else if (action === 'confirm-delete') {
      const id = trigger.getAttribute('data-id');
      pendingDeleteId = null;
      await deleteBookFromCloud(id);
      showToast(t('toastDeleted'));
    } else if (action === 'remove-custom-cat') {
      await removeCustomCategory(trigger.getAttribute('data-name'));
    } else if (action === 'open-catalog-tab') {
      switchAdminTab('catalog');
    } else if (action === 'remove-editor') {
      const email = (trigger.getAttribute('data-email') || '').trim().toLowerCase();
      if (email && publisherRole === 'owner') {
        try {
          await deleteDoc(doc(db, 'editors', email));
          showToast(t('toastEditorRemoved'));
        } catch (err) {
          handleFirestoreError(err, OperationType.DELETE, `editors/${email}`);
        }
      }
    }
  });

  // Header & control listeners
  document.getElementById('langDropdownBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = document.getElementById('langDropdownMenu');
    const isHidden = menu.classList.toggle('hidden');
    e.currentTarget.setAttribute('aria-expanded', String(!isHidden));
  });

  document.getElementById('themeToggleBtn').addEventListener('click', toggleTheme);
  document.getElementById('viewGridBtn').addEventListener('click', () => {
    viewMode = 'grid';
    renderCatalog();
  });
  document.getElementById('viewShelvesBtn').addEventListener('click', () => {
    viewMode = 'shelves';
    renderCatalog();
  });
  document.getElementById('clearFiltersBtn').addEventListener('click', resetFilters);

  const onSearch = (e) => {
    searchQuery = e.target.value;
    document.getElementById('desktopSearchInput').value = searchQuery;
    document.getElementById('mobileSearchInput').value = searchQuery;
    renderCatalog();
  };
  document.getElementById('desktopSearchInput').addEventListener('input', onSearch);
  document.getElementById('mobileSearchInput').addEventListener('input', onSearch);
  document.getElementById('sortSelect').addEventListener('change', (e) => {
    sortBy = e.target.value;
    renderCatalog();
  });

  // Owner & modal triggers
  document.getElementById('ownerLockBtn').addEventListener('click', openOwnerAuthModal);
  document.getElementById('openStudioHeaderBtn').addEventListener('click', () => openAdminModal('add'));
  document.getElementById('emptyAddFirstBookBtn').addEventListener('click', () => openAdminModal('add'));
  document.getElementById('visitorPreviewBtn').addEventListener('click', () => setVisitorPreview(true));
  document.getElementById('exitVisitorPreviewBtn').addEventListener('click', () => setVisitorPreview(false));

  const handleSignOut = async () => {
    await signOut(auth);
    closeAdminModal();
    closeOwnerAuthModal();
    setVisitorPreview(false);
    showToast(t('toastSignedOut'));
  };
  document.getElementById('signOutHeaderBtn').addEventListener('click', handleSignOut);
  document.getElementById('wrongAccountSignOutBtn').addEventListener('click', handleSignOut);

  document.getElementById('googleSignInBtn').addEventListener('click', handleGoogleSignInClick);
  document.getElementById('closeOwnerAuthBtn').addEventListener('click', closeOwnerAuthModal);
  document.getElementById('ownerAuthBackdrop').addEventListener('click', closeOwnerAuthModal);

  document.getElementById('closeDetailBtn').addEventListener('click', closeDetailModal);
  document.getElementById('detailBackdrop').addEventListener('click', closeDetailModal);

  document.getElementById('closeAdminBtn').addEventListener('click', closeAdminModal);
  document.getElementById('adminBackdrop').addEventListener('click', closeAdminModal);
  document.getElementById('cancelEditBtn').addEventListener('click', resetAdminForm);

  ['add', 'catalog', 'brand', 'backup'].forEach((tab) => {
    document.getElementById(`tabBtn-${tab}`)?.addEventListener('click', () => switchAdminTab(tab));
  });

  // Amazon Auto-Fill
  document.getElementById('fetchAmazonBtn').addEventListener('click', () => runAmazonAutoFill(false));
  document.getElementById('quickPasteToggleBtn').addEventListener('click', () => {
    document.getElementById('quickPastePanel').classList.toggle('hidden');
  });
  document.getElementById('extractPasteBtn').addEventListener('click', () => runAmazonAutoFill(true));

  // Categories
  document.getElementById('adminCatFilter').addEventListener('change', renderAdminList);
  document.getElementById('quickAddCatBtn').addEventListener('click', () => {
    const input = document.getElementById('quickCustomCatInput');
    if (input.value.trim()) {
      addCustomCategory(input.value, true);
      input.value = '';
    }
  });
  document.getElementById('addCatTabBtn').addEventListener('click', () => {
    const input = document.getElementById('newCustomCatInput');
    if (input.value.trim()) {
      addCustomCategory(input.value, false);
      input.value = '';
    }
  });

  // Cover & Logo image upload
  document.getElementById('clearCoverBtn').addEventListener('click', clearCoverPreview);
  document.getElementById('formCoverFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await compressImageFile(file, 600, 'image/jpeg', 0.8);
      document.getElementById('formCoverData').value = dataUrl;
      document.getElementById('formCoverUrl').value = '';
      updateCoverPreview();
      showToast(t('toastCoverReady'));
    } catch {
      showToast('Could not process image.');
    }
  });
  document.getElementById('formCoverUrl').addEventListener('input', () => {
    document.getElementById('formCoverData').value = '';
    updateCoverPreview();
  });

  document.getElementById('customLogoInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImageFile(file, 320, 'image/png', 0.9);
      await saveStoreSettingsToCloud({ customLogoData: compressed });
      showToast(t('toastLogoUpdated'));
    } catch {
      showToast('Could not save logo.');
    }
    e.target.value = '';
  });
  document.getElementById('resetLogoBtn').addEventListener('click', async () => {
    await saveStoreSettingsToCloud({ customLogoData: '' });
    showToast(t('toastLogoReset'));
  });

  // Brand form submit
  document.getElementById('brandSettingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    await saveStoreSettingsToCloud({
      name: document.getElementById('brandNameInput').value.trim() || 'PAPER WINGS',
      subtitle: document.getElementById('brandSubInput').value.trim() || 'LIBRARY',
      amazon: document.getElementById('socialAmazon').value.trim(),
      instagram: document.getElementById('socialInstagram').value.trim(),
      pinterest: document.getElementById('socialPinterest').value.trim(),
      youtube: document.getElementById('socialYoutube').value.trim(),
    });
    showToast(t('toastBrandSaved'));
  });

  // Book form submit
  document.getElementById('adminBookForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!isPublisher()) return;

    const pbUrl = sanitizeExternalUrl(document.getElementById('formPaperbackUrl').value);
    const kdUrl = sanitizeExternalUrl(document.getElementById('formKindleUrl').value);
    const errEl = document.getElementById('formLinkError');
    if (!pbUrl && !kdUrl) {
      errEl.classList.remove('hidden');
      return;
    }
    errEl.classList.add('hidden');

    const submitBtn = document.getElementById('adminSubmitBtn');
    const editId = document.getElementById('editBookId').value;
    const existing = editId ? books.find((b) => b.id === editId) : null;

    const localizedFields = {};
    ['ar', 'fr', 'de', 'zh', 'hi'].forEach((lang) => {
      localizedFields[`title_${lang}`] = document.getElementById(`formTitle_${lang}`)?.value.trim() || '';
      localizedFields[`description_${lang}`] = document.getElementById(`formDesc_${lang}`)?.value.trim() || '';
    });

    const hasDiscount = Boolean(document.getElementById('formHasDiscount')?.checked);
    const payload = buildBookDocPayload(
      {
        id: editId || undefined,
        title: document.getElementById('formTitle').value,
        author: document.getElementById('formAuthor').value,
        category: document.getElementById('formCategory').value || 'children_stories',
        age: document.getElementById('formAge').value,
        pages: document.getElementById('formPages').value,
        bookLang: document.getElementById('formBookLang').value,
        isbn: document.getElementById('formIsbn').value,
        published: document.getElementById('formPublished').value,
        badge: document.getElementById('formBadge').value,
        featured: document.getElementById('formFeatured').checked,
        description: document.getElementById('formDescription').value,
        coverImage: document.getElementById('formCoverData').value.trim() || document.getElementById('formCoverUrl').value.trim(),
        paperbackUrl: pbUrl,
        paperbackPrice: document.getElementById('formPaperbackPrice').value,
        paperbackOriginalPrice: hasDiscount ? document.getElementById('formPaperbackOriginalPrice').value : '',
        kindleUrl: kdUrl,
        kindlePrice: document.getElementById('formKindlePrice').value,
        kindleOriginalPrice: hasDiscount ? document.getElementById('formKindleOriginalPrice').value : '',
        ...localizedFields,
      },
      existing
    );

    submitBtn.disabled = true;
    submitBtn.textContent = t('savingBtn');
    try {
      await saveBookToCloud(payload, Boolean(editId));
      resetAdminForm();
      const banner = document.getElementById('lastPublishedBanner');
      if (banner) {
        banner.innerHTML = `
          <div class="min-w-0 flex-1">
            <p class="text-xs font-bold text-emerald-700 dark:text-emerald-300">${escapeHTML(editId ? t('toastUpdated') : t('toastSaved'))}</p>
            <p class="text-xs text-heading font-semibold truncate mt-0.5">${escapeHTML(payload.title)}</p>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button type="button" data-action="edit-book" data-id="${escapeHTML(payload.id)}"
              class="inline-flex items-center gap-1.5 px-3.5 min-h-[38px] rounded-xl btn-primary text-xs font-bold shadow-sm">
              <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
              </svg>
              <span>${escapeHTML(t('editBtn'))}</span>
            </button>
            <button type="button" data-action="open-catalog-tab"
              class="px-3 min-h-[38px] rounded-xl surface-card border border-theme text-heading text-xs font-semibold hover:border-burntOrange">
              ${escapeHTML(t('tabCatalog'))}
            </button>
          </div>
        `;
        banner.classList.remove('hidden');
        document.getElementById('adminModalBody')?.scrollTo({ top: 0, behavior: 'smooth' });
      }
      showToast(editId ? t('toastUpdated') : t('toastSaved'));
    } catch {
      showToast('Could not save book. Please check fields and permissions.');
      submitBtn.textContent = editId ? t('updateBookBtn') : t('publishBookBtn');
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Reset catalog (2-tap)
  document.getElementById('resetCatalogBtn').addEventListener('click', async () => {
    if (!pendingResetConfirm) {
      pendingResetConfirm = true;
      updateResetButtonUI();
      return;
    }
    pendingResetConfirm = false;
    updateResetButtonUI();
    try {
      const batch = writeBatch(db);
      books.forEach((b) => batch.delete(doc(db, 'books', b.id)));
      await batch.commit();
      resetAdminForm();
      showToast(t('toastReset'));
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'books');
    }
  });

  // Backup Export & Import
  document.getElementById('exportJsonBtn').addEventListener('click', exportCatalogJSON);
  document.getElementById('importJsonInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (file) await importCatalogFromJSON(file);
    e.target.value = '';
  });

  // Authorized publisher email management (Primary Owner only)
  document.getElementById('addEditorForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (publisherRole !== 'owner') return;
    const email = document.getElementById('newEditorEmail').value.trim().toLowerCase();
    const label = document.getElementById('newEditorLabel').value.trim().slice(0, 120);
    if (!/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(email) || email.length > 254) {
      showToast('Please enter a valid email address.');
      return;
    }
    const existingEditor = editorsList.find((ed) => ed.email === email);
    try {
      await setDoc(doc(db, 'editors', email), {
        email,
        role: 'editor',
        label,
        grantedBy: existingEditor?.grantedBy || currentUser.uid,
        grantedAt: existingEditor?.grantedAt || Date.now(),
      });
      document.getElementById('newEditorEmail').value = '';
      document.getElementById('newEditorLabel').value = '';
      showToast(t('toastEditorAdded'));
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `editors/${email}`);
    }
  });

  // Discount toggle & live percentage preview listeners
  document.getElementById('formHasDiscount')?.addEventListener('change', (e) => {
    if (!e.target.checked) {
      document.getElementById('formPaperbackOriginalPrice').value = '';
      document.getElementById('formKindleOriginalPrice').value = '';
    }
    updateDiscountPreviews();
  });
  ['formPaperbackPrice', 'formPaperbackOriginalPrice', 'formKindlePrice', 'formKindleOriginalPrice'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', updateDiscountPreviews);
  });

  // Escape key closes modals
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeDetailModal();
      closeAdminModal();
      closeOwnerAuthModal();
    }
  });
});
