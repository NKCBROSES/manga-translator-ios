// Shared pure helpers. Bundled into both background.js and content.js;
// imported directly by Node tests.

export const TARGET_LANGUAGE = 'Русский';

export function stableId(text) {
  const source = String(text ?? '');
  let x = 2166136261, y = 2654435761;
  for (let i = 0; i < source.length; i++) {
    x = Math.imul(x ^ source.charCodeAt(i), 16777619);
    y = Math.imul(y ^ source.charCodeAt(i), 1597334677);
  }
  return (x >>> 0).toString(36) + '-' + (y >>> 0).toString(36);
}

/** Normalizes names/terms for duplicate checks: case, width, punctuation, spacing. */
export function normKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function slugify(text) {
  const slug = String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug;
}

export function truncate(text, max) {
  const value = String(text ?? '');
  if (!max || value.length <= max) return value;
  return value.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

/** Strip "Chapter 12", "Глава 3" and similar suffixes from a document title. */
export function comicSeriesTitle(value) {
  const withoutBrand = String(value ?? '').trim().split(/\s+[|»]\s+/)[0];
  return withoutBrand
    .replace(/(?:^|\s|\s*[-–—:]\s*)(?:chapter|chapitre|cap[ií]tulo|episode|эпизод|глава|том|volume|vol\.?)\s*\d.*$/i, '')
    .replace(/\s*[-–—:]\s*(?:read|читать|online|онлайн).*$/i, '')
    .trim();
}

export function stripChapterPath(pathname) {
  return String(pathname ?? '')
    .replace(/\/(?:chapter|chapitre|cap[ií]tulo|capitolo|episode|bab|chapters?)(?:[-_/].*)$/i, '')
    .replace(/\/episodes?\/.*$/i, '')
    .replace(/\/\d+\/?$/i, '') || '/';
}

/**
 * Stable series identifier used to find the same memory across sessions and
 * chapters. Based on the site domain plus the series title (or URL path when
 * the title is unhelpful).
 */
export function seriesKeyFor({ domain, pathname = '/', title = '', mode = 'manga' }) {
  const clean = comicSeriesTitle(title);
  const slug = slugify(clean);
  const base = slug.length >= 2 ? slug : 'p-' + stableId(stripChapterPath(pathname));
  return mode + ':' + domain + ':' + base;
}

export function extractJsonObject(raw) {
  let text = String(raw ?? '').trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try { return JSON.parse(text); } catch { /* try to locate the object */ }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const candidate = text.slice(start, end + 1);
    try { return JSON.parse(candidate); } catch { /* fallthrough */ }
  }
  throw Object.assign(new Error('Модель вернула не JSON.'), { code: 'response-format' });
}

export function charCount(blocks) {
  return blocks.reduce((sum, block) => sum + String(block.text ?? '').length, 0);
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
