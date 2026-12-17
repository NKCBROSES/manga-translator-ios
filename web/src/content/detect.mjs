// Page-type detection: which images/paragraphs belong to the current chapter.
// Ported from the proven 0.10.0 userscript heuristics (reader.js / site-rules.mjs)
// and trimmed to what the native-OCR pipeline needs.

function siteDomain(hostname) {
  return String(hostname || '').toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
}

const PAGE_HOST = location.hostname.toLowerCase().replace(/\.$/, '');
const DOMAIN = siteDomain(location.hostname);
const CATALOG_MANGA = (SITES.manga || []).some(d => DOMAIN === d || DOMAIN.endsWith('.' + d));
const CATALOG_NOVEL = (SITES.novels || []).some(d => DOMAIN === d || DOMAIN.endsWith('.' + d));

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
  'asurascans.com': '#readerarea img'
};
const READER_SELECTOR = READER_SELECTORS[DOMAIN] || READER_SELECTORS[DOMAIN.split('.').slice(-2).join('.')] || '';
const MANGA_SELECTOR = READER_SELECTOR ||
  '#_imageList img,#readerarea img,#reader img,.reading-content img,.chapter-images img,.reader-image img,#viewer img,.viewer_img img,.chapter-content img,.container-chapter-reader img,[data-testid*="page"] img,.page-break img';
const NOVEL_SELECTOR = '#chapter-content,#chapterContent,#chaptercontent,#chapter-text,#chr-content,.chr-c,.chapter-content,.chapter_content,.chapter-inner,.chapter-text,.reading-content,.reading-area,.chapter-body,.reader-content,.text-left.w-full,.episode-content,.widget-episodeBody,#novel_honbun,.p-novel__text,.showtxt,.fr-view,main article,article';

const PEPPER_EPISODE = /^\/[^/]+\/webcomic\/ep\d+_[^/]+\.html$/i;
const INN_CHAPTER = /^\/\d{4}\/\d{2}\/\d{2}\/(?:rw)?\d[\w.-]*\/?$/i;

function chapterDetected() {
  const route = chapterAddress(location.href);
  if (route !== false) return Boolean(route) || headingChapterTitle();
  return headingChapterTitle();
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
    img.matches(MANGA_SELECTOR + ',.webcomic-page img,.main-width img.imgholder,picture img[alt*=" Page "]');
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
  const selector = pepper ? '.webcomic-page img[title^="Page "]' : (READER_SELECTOR || MANGA_SELECTOR);
  const collect = (list, pending) => [...list].filter(img => img instanceof HTMLImageElement && visible(img) &&
    (isComicPage(img) || (pending && hasDeferredImage(img))) && img.getBoundingClientRect().width >= 160 &&
    !img.closest('nav,header,footer,aside,[role=navigation],.comments,.recommendations'));
  const strong = collect(document.querySelectorAll(selector), includePending);
  if (strong.length || pepper || READER_SELECTOR) return strong;
  const fallback = CATALOG_MANGA
    ? 'main img,article img,img[data-src],img[alt*="page" i],img[alt*="chapter" i]'
    : 'main img,article img,img[data-src]';
  return collect(document.querySelectorAll(fallback), includePending).filter(img => !img.closest('a') || Boolean(img.closest('main,article,[role=main]')));
}

function prose() {
  const inn = DOMAIN === 'wanderinginn.com' && INN_CHAPTER.test(location.pathname);
  if (!chapterDetected()) return [];
  const selector = inn ? '#reader-content #main-content,.entry-content,.chapter-content'
    : DOMAIN === 'ncode.syosetu.com' && document.querySelector('.p-novel__body .js-novel-text') ? '.p-novel__body .js-novel-text'
      : NOVEL_SELECTOR;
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
