// Page-type detection: which images/paragraphs belong to the current chapter.
// Ported from the proven 0.10.0 userscript heuristics (reader.js / site-rules.mjs)
// and trimmed to what the native-OCR pipeline needs.

function siteDomain(hostname) {
  return String(hostname || '').toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
}

const PAGE_HOST = location.hostname.toLowerCase().replace(/\.$/, '');
const DOMAIN = siteDomain(location.hostname);
let CATALOG_MANGA = (SITES.manga || []).some(d => DOMAIN === d || DOMAIN.endsWith('.' + d));
let CATALOG_NOVEL = (SITES.novels || []).some(d => DOMAIN === d || DOMAIN.endsWith('.' + d));
// Remote content configuration (sites/selectors/render limits). Null until the
// background worker returns the cached remote config.
let CONTENT_CONFIG = null;

function chapterAddress(href) {
  let url;
  try { url = new URL(href); } catch { return false; }
  const path = url.pathname;
  const domain = siteDomain(url.hostname);
  if (domain === 'neetsha.jp' && path === '/inside/comic.php') {
    return ['id', 'story'].every(key => /^\d+$/.test(url.searchParams.get(key) ?? ''));
  }
  if (domain === 'komiku.org' && /-chapter-\d+(?:[.-]\d+)?\/?$/i.test(path)) return true;
  if (domain === 'kuaikanmanhua.com' && /^\/(?:webs\/comic-next|web\/comic)\/\d+\/?$/.test(path)) return true;
  if (/\/(?:chapters?|episodes?|chapitre|cap[ií]tulo|capitolo)[-_]?(?:list|index|archive)s?(?:\/|$)/i.test(path)) return null;
  return /\/(?:chapters?|chapitre|cap[ií]tulo|capitolo|bab|episodes?|episodio|ch)[-_.\/]\d|\/(?:read(?:er)?|viewer)\/.+|\/novel\/\d+\/\d+|\/works\/\d+\/episodes\/\d+|\/(?:n|k)\d{4}[a-z]+\/\d+/i.test(path) ||
    (/\/view(?:er)?\/?$/i.test(path) && [...url.searchParams.keys()].some(key => /episode|chapter/i.test(key))) ||
    (domain === 'mangadex.org' && /^\/chapter\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:\/|$)/i.test(path)) ||
    ((domain === 'comic.naver.com' || domain === 'm.comic.naver.com') && /\/(?:webtoon|bestChallenge)\/detail\/?$/i.test(path) && /^\d+$/.test(url.searchParams.get('no') ?? '')) ||
    (domain === 'novel.naver.com' && /^\/webnovel\/detail\/?$/i.test(path) && /^\d+$/.test(url.searchParams.get('volumeNo') ?? ''));
}

function sourceChapterTitle(title) {
  const value = String(title || '').trim().normalize('NFKC');
  return /^(?:(?:chapter|cap[ií]tulo|capitolo|chapitre|episode|épisode|episodio|bab|chương|розділ|глава|том|том|ตอนที่|الفصل|فصل|अध्याय)\s*\p{Nd}+|第[\p{Nd}〇零一二三四五六七八九十百千]+\s*[话話章节節回幕]|(?:제\s*)?\p{Nd}+\s*[화장])/iu.test(value);
}

const READER_SELECTORS = {
  'neetsha.jp': 'img[src*="/inside/up/"]',
  'comic.naver.com': '#comic_view_area .wt_viewer img',
  'm.comic.naver.com': 'img.toon_image',
  'komiku.org': '#Baca_Komik img.klazy,#Baca_Komik img.ww',
  'kuaikanmanhua.com': '.img-box img.img',
  'webtoons.com': '#_imageList img._images',
  'www.webtoons.com': '#_imageList img._images',
  'dongmanmanhua.cn': '#_imageList img._images',
  'mangapill.com': 'picture img[alt*=" Page "]',
  'mangadex.org': '.container-chapter-reader img',
  'asuracomic.net': '#readerarea img',
  'asurascans.com': '#readerarea img',
  'mangaread.org': '.reading-content img,img.wp-manga-chapter-img',
  'www.mangaread.org': '.reading-content img,img.wp-manga-chapter-img'
};
const BUILTIN_READER_SELECTOR = READER_SELECTORS[DOMAIN] || READER_SELECTORS[DOMAIN.split('.').slice(-2).join('.')] || '';
const BASE_MANGA_SELECTOR =
  '#_imageList img,#readerarea img,#reader img,.reading-content img,.chapter-images img,.reader-image img,#viewer img,.viewer_img img,.chapter-content img,.container-chapter-reader img,[data-testid*="page"] img,.page-break img,' +
  'img.wp-manga-chapter-img,img[data-image-paged],[class*="reader"] img,[id*="reader"] img,[class*="chapter"] img,[id*="chapter"] img,[class*="viewer"] img,[id*="viewer"] img';
const BASE_NOVEL_SELECTOR = '#chapter-content,#chapterContent,#chaptercontent,#chapter-text,#chr-content,.chr-c,.chapter-content,.chapter_content,.chapter-inner,.chapter-text,.reading-content,.reading-area,.chapter-body,.reader-content,.text-left.w-full,.episode-content,.widget-episodeBody,#novel_honbun,.p-novel__text,.showtxt,.fr-view,main article,article';
// Overridable from remote/config.json without reinstalling the app.
let READER_SELECTOR = BUILTIN_READER_SELECTOR;
let CUSTOM_MANGA_SELECTOR = '';
let CUSTOM_NOVEL_SELECTOR = '';

function activeMangaSelector() {
  return CUSTOM_MANGA_SELECTOR || READER_SELECTOR || BASE_MANGA_SELECTOR;
}

function activeNovelSelector() {
  return CUSTOM_NOVEL_SELECTOR || BASE_NOVEL_SELECTOR;
}

/** Applies remote configuration received from the background worker. */
function applyContentConfig(config) {
  CONTENT_CONFIG = config || null;
  const sites = config && config.sites ? config.sites : {};
  const extraManga = Array.isArray(sites.extraMangaDomains) ? sites.extraMangaDomains : [];
  const extraNovel = Array.isArray(sites.extraNovelDomains) ? sites.extraNovelDomains : [];
  const hit = list => list.some(d => DOMAIN === d || DOMAIN.endsWith('.' + d));
  if (!CATALOG_MANGA && hit(extraManga)) CATALOG_MANGA = true;
  if (!CATALOG_NOVEL && hit(extraNovel)) CATALOG_NOVEL = true;
  const selectors = sites.readerSelectors && typeof sites.readerSelectors === 'object' ? sites.readerSelectors : {};
  const remoteReader = selectors[DOMAIN] || selectors[DOMAIN.split('.').slice(-2).join('.')] || '';
  if (typeof remoteReader === 'string' && remoteReader.trim()) READER_SELECTOR = remoteReader.trim();
  if (typeof sites.mangaSelector === 'string' && sites.mangaSelector.trim()) CUSTOM_MANGA_SELECTOR = sites.mangaSelector.trim();
  if (typeof sites.novelSelector === 'string' && sites.novelSelector.trim()) CUSTOM_NOVEL_SELECTOR = sites.novelSelector.trim();
}

const PEPPER_EPISODE = /^\/[^/]+\/webcomic\/ep\d+_[^/]+\.html$/i;
const INN_CHAPTER = /^\/\d{4}\/\d{2}\/\d{2}\/(?:rw)?\d[\w.-]*\/?$/i;

function chapterDetected() {
  const route = chapterAddress(location.href);
  if (route !== false) return Boolean(route) || headingChapterTitle();
  if (headingChapterTitle()) return true;
  // Paginated readers often put the chapter number only in <title> or use
  // arbitrary URLs; also accept a clear reader container with a page image.
  if (/(?:\bchapter|\bepisode|\bch\.?|\bvol(?:ume)?)[-_.:#\s]*\d+/i.test(document.title || '')) return true;
  return Boolean(document.querySelector('.wp-manga-chapter-img,[data-image-paged],.reading-content,.chapter-images,.container-chapter-reader,[id*="reader"] img,[class*="reader"] img'));
}

function headingChapterTitle() {
  return [...document.querySelectorAll('h1,h2')].slice(0, 6)
    .some(el => !el.closest('nav,aside,footer,a') && !el.querySelector('a') && sourceChapterTitle(el.textContent));
}

function visible(el) {
  return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
}

function isComicPage(img) {
  if (img.naturalWidth >= 240 && img.naturalHeight >= 260) return true;
  return img.naturalWidth >= 120 && img.naturalHeight >= 40 && img.naturalWidth * img.naturalHeight >= 18000 &&
    img.matches(activeMangaSelector() + ',.webcomic-page img,.main-width img.imgholder,picture img[alt*=" Page "]');
}

function hasDeferredImage(img) {
  return (!img.complete && Boolean(img.src || img.srcset)) || img.loading === 'lazy' || img.dataset.src || img.dataset.original || img.dataset.srcset ||
    img.dataset.lazySrc || img.dataset.lazySrcset || img.dataset.url ||
    Boolean(img.closest('picture')?.querySelector('source[data-srcset]'));
}

function comicAllowed() {
  return CATALOG_MANGA || !CATALOG_NOVEL;
}

function novelAllowed() {
  return CATALOG_NOVEL || !CATALOG_MANGA;
}

function comicImages(includePending = false) {
  if (!chapterDetected()) return [];
  if (DOMAIN === 'shonenjumpplus.com' || DOMAIN === 'sunday-webry.com') {
    if (document.querySelector('.js-viewer-content,canvas.js-page-image,.js-link-page')) return [];
  }
  const pepper = DOMAIN === 'peppercarrot.com' && PEPPER_EPISODE.test(location.pathname);
  const selector = pepper ? '.webcomic-page img[title^="Page "]' : activeMangaSelector();
  const collect = (list, pending) => [...list].filter(img => img instanceof HTMLImageElement && visible(img) &&
    (isComicPage(img) || (pending && hasDeferredImage(img))) && img.getBoundingClientRect().width >= 160 &&
    !img.closest('nav,header,footer,aside,[role=navigation],.comments,.recommendations'));
  const strong = collect(document.querySelectorAll(selector), includePending);
  if (strong.length || pepper || READER_SELECTOR) return strong;
  const fallback = CATALOG_MANGA
    ? 'main img,article img,img[data-src],img[data-srcset],img[alt*="page" i],img[alt*="chapter" i]'
    : 'main img,article img,img[data-src],img[data-srcset]';
  // Do not reject pages wrapped in navigation links: paginated readers often
  // put the single page image inside <a> (previous/next page overlay).
  return collect(document.querySelectorAll(fallback), includePending);
}

function prose() {
  const inn = DOMAIN === 'wanderinginn.com' && INN_CHAPTER.test(location.pathname);
  if (!chapterDetected()) return [];
  const selector = inn ? '#reader-content #main-content,.entry-content,.chapter-content'
    : DOMAIN === 'ncode.syosetu.com' && document.querySelector('.p-novel__body .js-novel-text') ? '.p-novel__body .js-novel-text'
      : activeNovelSelector();
  const candidates = [...document.querySelectorAll(selector)].filter(visible);
  for (const container of candidates) {
    const paragraphs = [...container.querySelectorAll('p,[data-paragraph],.chapter-paragraph')]
      .filter(el => visible(el) && el.textContent.trim() &&
        !el.closest('nav,header,footer,aside,form,[role=navigation],.comments,.author-note') &&
        !el.querySelector('p,[data-paragraph],.chapter-paragraph'));
    if (paragraphs.length >= 2 && paragraphs.reduce((sum, el) => sum + el.textContent.trim().length, 0) >= 250) return paragraphs;
  }
  return [];
}

function isRussianPage() {
  const lang = (document.documentElement.lang || '').toLowerCase();
  if (/^ru(?:[-_]|$)/.test(lang)) return true;
  return /\.(?:ru|su|xn--p1ai|xn--p1acf)$/.test(DOMAIN);
}

function pageSupported() {
  return CATALOG_MANGA || CATALOG_NOVEL || chapterDetected();
}

function detectPageMode() {
  if (isRussianPage()) return null;
  if (comicAllowed()) {
    const images = comicImages(true);
    if (images.length) return 'manga';
  }
  if (novelAllowed()) {
    const paragraphs = prose();
    if (paragraphs.length) return 'novel';
  }
  return null;
}

function currentMangaImage() {
  return comicImages(false).map(img => {
    const r = img.getBoundingClientRect();
    const overlap = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
    const center = (Math.max(0, r.top) + Math.min(r.bottom, innerHeight)) / 2;
    return { img, overlap, score: overlap - Math.abs(center - innerHeight / 2) * 0.25 };
  }).filter(x => x.overlap > 0).sort((a, b) => b.score - a.score)[0]?.img || null;
}
