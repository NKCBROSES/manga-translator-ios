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
  if ((domain === 'm.ac.qq.com' || domain.endsWith('.ac.qq.com') || domain === 'ac.qq.com') &&
      /\/(?:chapter\/index\/id\/\d+\/cid\/\d+|ComicView\/index\/id\/\d+\/cid\/\d+)/i.test(path)) return true;
  if (/\/(?:chapters?|episodes?|chapitre|cap[ií]tulo|capitolo)[-_]?(?:list|index|archive)s?(?:\/|$)/i.test(path)) return null;
  if (/\/(?:chapters?|chapitre|cap[ií]tulo|capitolo|bab|episodes?|episodio|ch)[-_.\/]\d|\/(?:read(?:er)?|viewer)\/.+|\/novel\/\d+\/\d+|\/works\/\d+\/episodes\/\d+|\/(?:n|k)\d{4}[a-z]+\/\d+/i.test(path)) return true;
  // Page-index readers without the word "chapter": /read/<id>/<page>,
  // /viewer/<id>/<page>, /p/2, /page/2, ?page=2, ?p=3, ?index=4 on reader paths.
  if (/\/(?:read(?:er)?|view(?:er)?|watch|online|comic|manga|manhwa|manhua)\/[^/?#]+\/\d+(?:\/|$)/i.test(path)) return true;
  if (/\/p\/\d+(?:\/|$)/i.test(path) || /\/page\/\d+(?:\/|$)/i.test(path)) return true;
  if (/\/(?:read(?:er)?|view(?:er)?|watch|online|comic|manga|manhwa|manhua|chapters?|episodes?)\b/i.test(path) &&
      [...url.searchParams.entries()].some(([key, value]) => /^(?:page|p|pg|index|idx|chapter|ch|episode|ep|part|num|view)$/i.test(key) && /^\d+$/.test(value || ''))) return true;
  return (/\/view(?:er)?\/?$/i.test(path) && [...url.searchParams.keys()].some(key => /episode|chapter|page|^p$/i.test(key))) ||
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
  'www.mangaread.org': '.reading-content img,img.wp-manga-chapter-img',
  'm.ac.qq.com': '#comicContain img, .comic-pic-list-all img',
  'ac.qq.com': '#comicContain img, .comic-pic-list-all img, #comicContain li > img'
};
const BUILTIN_READER_SELECTOR = READER_SELECTORS[DOMAIN] || READER_SELECTORS[DOMAIN.split('.').slice(-2).join('.')] || '';
const BASE_MANGA_SELECTOR =
  '#_imageList img,#readerarea img,#reader img,.reading-content img,.chapter-images img,.reader-image img,#viewer img,.viewer_img img,.chapter-content img,.container-chapter-reader img,[data-testid*="page"] img,.page-break img,' +
  'img.wp-manga-chapter-img,img[data-image-paged],img[data-page],img.page-image,img.chapter-img,img.comic-page-img,[class*="reader"] img,[id*="reader"] img,[class*="chapter"] img,[id*="chapter"] img,[class*="viewer"] img,[id*="viewer"] img,' +
  '[class*="page-image"] img,[class*="comic-page"] img,[data-reader] img,[data-chapter] img,.comic-images img,.chapter-img img,.page-image img,.viewer-area img,.reader-area img';
const STRICT_READER_CONTAINER =
  '#_imageList,#readerarea,#reader,#viewer,.reading-content,.chapter-images,.reader-image,.viewer_img,.container-chapter-reader,[data-testid*="page"],.page-break,' +
  'img.wp-manga-chapter-img,img[data-image-paged],.reader-area,.viewer-area,#comicContain,.comic-pic-list-all,[data-reader],[data-chapter],.reader-image,.comic-images,.chapter-img,.page-image';
const NON_PAGE_SELECTOR =
  'nav,header,footer,aside,[role=navigation],.comments,.recommendations,.related,.popular,.sidebar,.swiper,.slider,.carousel,.banner,.hero,.featured,' +
  '.cover,.thumbnail,.thumbs,.avatar,.comic-list,.manga-list,.chapter-list,.list-chapter,.book-list,.recommend,.hot-list,.rank-list,.search-list,.item-thumb,' +
  '.c-card,.card,.comic-item,.comic-cover,.manga-item,.book-item,.book-cover,.head-banner,.mod-cover-list,.in-banner,.index-banner';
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
  const novelSelectors = sites.novelSelectors && typeof sites.novelSelectors === 'object' ? sites.novelSelectors : {};
  const remoteNovel = novelSelectors[DOMAIN] || novelSelectors[DOMAIN.split('.').slice(-2).join('.')] || '';
  if (typeof remoteNovel === 'string' && remoteNovel.trim()) CUSTOM_NOVEL_SELECTOR = remoteNovel.trim();
  if (typeof sites.mangaSelector === 'string' && sites.mangaSelector.trim()) CUSTOM_MANGA_SELECTOR = sites.mangaSelector.trim();
  if (typeof sites.novelSelector === 'string' && sites.novelSelector.trim()) CUSTOM_NOVEL_SELECTOR = sites.novelSelector.trim();
}

const PEPPER_EPISODE = /^\/[^/]+\/webcomic\/ep\d+_[^/]+\.html$/i;
const INN_CHAPTER = /^\/\d{4}\/\d{2}\/\d{2}\/(?:rw)?\d[\w.-]*\/?$/i;

function pageTitleChapter() {
  return /(?:\bchapter|\bepisode|\bch\.?|\bvol(?:ume)?|\bpage)[-_.:#\s]*\d+/i.test(document.title || '') ||
    [...document.querySelectorAll('h1,h2,h3')].slice(0, 8).some(el =>
      !el.closest('nav,aside,footer,a,form') && /(?:\bchapter|\bepisode|\bch\.?|\bvol(?:ume)?)[-_.:#\s]*\d+/i.test(el.textContent || ''));
}

function isRealPageImage(img, pending = false) {
  try {
    if (img.closest(NON_PAGE_SELECTOR)) return false;
    const rect = img.getBoundingClientRect();
    if (rect.width < 160) return false;
    if (img.closest(STRICT_READER_CONTAINER)) return true;
    if (READER_SELECTOR) {
      try { if (img.matches(READER_SELECTOR)) return true; } catch { /* ignore */ }
    }
    if (CUSTOM_MANGA_SELECTOR) {
      try { if (img.matches(CUSTOM_MANGA_SELECTOR)) return true; } catch { /* ignore */ }
    }
    if (pending && !img.naturalWidth) return true;
    const viewWidth = window.innerWidth || 390;
    const viewHeight = window.innerHeight || 700;
    const minWidth = Math.min(Math.max(viewWidth * 0.5, 240), 420);
    const portrait = img.naturalHeight >= img.naturalWidth * 0.65 || rect.height >= viewHeight * 0.45;
    return rect.width >= minWidth && portrait && img.naturalWidth >= 300;
  } catch { return false; }
}

function hasVisiblePageImage() {
  return [...document.images].some(img => {
    try {
      if (!visible(img) || !isComicPage(img)) return false;
      return isRealPageImage(img);
    } catch { return false; }
  });
}

function readerControlSignals() {
  if (document.querySelector('#single-pager,select[class*="page"],select[id*="page"],select[class*="pager"],a[rel="next"],[class*="page-next"],[class*="next-page"],[id*="next-page"],.nav-next a,[class*="chapter-next"],[class*="next-chapter"]')) return true;
  const nodes = [...document.querySelectorAll('select option,.pager span,.pagination span,[class*="page"] span,[class*="page"] a,[class*="pager"] option')].slice(0, 80);
  return nodes.some(el => {
    if (el.closest('.swiper,.slider,.carousel,.banner,.hero,.featured')) return false;
    const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    return /^\d{1,5}\s*\/\s*\d{1,5}$/.test(text) || /^(?:page|стр\.?|страница)\s*\d{1,5}(?:\s*(?:of|\/|из)\s*\d{1,5})?$/i.test(text);
  });
}

function readerContainerHit() {
  return Boolean(document.querySelector(
    '.wp-manga-chapter-img,[data-image-paged],.reading-content,.chapter-images,.container-chapter-reader,.reader-area,.viewer-area,' +
    '#reader img,#readerarea img,#viewer img,.viewer_img img,.chapter-content img,.chapter-img img,.page-image img,.comic-page img,.comic-images img,' +
    '#comicContain img,.comic-pic-list-all img,[data-reader] img,[data-chapter] img,.reader-image img'
  ));
}

/** Unknown reader site: a real visible page image plus reader controls/container. */
function readerPageGuess() {
  if (isRussianPage()) return false;
  if (!hasVisiblePageImage()) return false;
  return readerContainerHit() || readerControlSignals();
}

function chapterDetected() {
  const route = chapterAddress(location.href);
  if (route !== false) return Boolean(route) || headingChapterTitle() || pageTitleChapter();
  if (headingChapterTitle() || pageTitleChapter()) return true;
  if (readerContainerHit()) return true;
  if (readerPageGuess()) return true;
  // Custom site selectors added by the user: a matching reader/content block
  // means this is a chapter page even when the URL has an unusual shape.
  for (const selector of [CUSTOM_MANGA_SELECTOR, CUSTOM_NOVEL_SELECTOR]) {
    if (!selector) continue;
    try { if (document.querySelector(selector)) return true; } catch { /* invalid custom selector */ }
  }
  try { if (READER_SELECTOR && document.querySelector(READER_SELECTOR)) return true; } catch { /* ignore */ }
  // Page index in URL even without the word "chapter" (query style ?page=3 on
  // a generic viewer or /p/2 path).
  try {
    const u = new URL(location.href);
    if (/\/p\/\d+(?:\/|$)/i.test(u.pathname) || /\/page\/\d+(?:\/|$)/i.test(u.pathname)) return true;
  } catch { /* ignore */ }
  return false;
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

function isPageLikeImage(img) {
  const meta = [img.className, img.id, img.alt, img.title, img.getAttribute('aria-label'), img.getAttribute('data-src'), img.getAttribute('src')].join(' ');
  return /chapter|page|manga|manhwa|manhua|comic|scan|raw|wp-manga|reading-content|page-image|viewer|reader/i.test(meta);
}

function hasDeferredImage(img) {
  return (!img.complete && Boolean(img.src || img.srcset)) || img.loading === 'lazy' ||
    img.dataset.src || img.dataset.original || img.dataset.originalSrc || img.dataset.srcset || img.dataset.lazy ||
    img.dataset.lazySrc || img.dataset.lazySrcset || img.dataset.url || img.dataset.image || img.dataset.full ||
    Boolean(img.closest('picture')?.querySelector('source[data-srcset],source[data-src],source[srcset]'));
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
  const collect = (list, pending, trustSelector = false) => [...list].filter(img => {
    if (!(img instanceof HTMLImageElement)) return false;
    // Full-chapter prefetch: lazy readers (e.g. m.ac.qq.com) keep not-yet-
    // loaded page images in the DOM with data-src and zero size. Include them
    // when they sit inside a trusted reader container/selector so the whole
    // chapter can be downloaded, OCR'd and translated up front.
    if (pending && hasDeferredImage(img)) {
      if (img.closest(NON_PAGE_SELECTOR)) return false;
      const sized = visible(img) && img.getBoundingClientRect().width >= 160;
      if (!img.naturalWidth || !sized) {
        try {
          if (trustSelector || img.closest(STRICT_READER_CONTAINER)) return true;
          if (READER_SELECTOR && img.matches(READER_SELECTOR)) return true;
          if (CUSTOM_MANGA_SELECTOR && img.matches(CUSTOM_MANGA_SELECTOR)) return true;
        } catch { /* ignore */ }
        return false;
      }
    }
    return visible(img) && (isComicPage(img) || (pending && hasDeferredImage(img))) &&
      isRealPageImage(img, Boolean(pending && !img.naturalWidth));
  });
  let selectorNodes = [];
  try { selectorNodes = document.querySelectorAll(selector); } catch { selectorNodes = []; }
  const strong = collect(selectorNodes, includePending, true);
  if (strong.length || pepper || READER_SELECTOR) return strong;
  // Lazy/obscure selectors: accept page-like images by class/id/alt/src hints.
  const hinted = collect([...document.images].filter(isPageLikeImage), includePending);
  if (hinted.length) return hinted;
  const fallback = CATALOG_MANGA
    ? 'main img,article img,img[data-src],img[data-srcset],img[data-original],img[data-lazy-src],img[alt*="page" i],img[alt*="chapter" i]'
    : 'main img,article img,img[data-src],img[data-srcset],img[data-original],img[data-lazy-src]';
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
