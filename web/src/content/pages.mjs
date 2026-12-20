// Image acquisition, native Vision OCR, local region detection and block
// building. All coordinates are normalized to the full page: x in [0,1] of the
// page width, y in [0,1] of the page height, origin at the top-left.

import { pointInPolygon, findBubbles, findPaperTitles, enclosedInk } from './bubbles.mjs';
import { letteringBlocks } from './lettering.mjs';
import { normKey } from '../shared/util.mjs';

const OCR_BAND_ASPECT = 3.0;
const ANALYSIS_WIDTH = 640;
const CJK_KANA_HAN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

// ---------------------------------------------------------------------------
// Clean image source

/** Canonical URL/data identity of a page image (supports lazy data-src pages). */
export function pageSourceUrl(img) {
  if (!img) return '';
  const ds = img.dataset || {};
  // Ignore 1x1/placeholder src when a lazy data-src exists; once the real
  // image is loaded currentSrc points to the same URL as data-src.
  const current = img.naturalWidth >= 40 ? img.currentSrc : '';
  const candidates = [
    current, ds.src, ds.original, ds.originalSrc, ds.lazy, ds.lazySrc,
    ds.url, ds.image, ds.full, img.currentSrc, img.src
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    try {
      const base = (typeof document !== 'undefined' && document.baseURI) || (typeof location !== 'undefined' && location.href) || undefined;
      return base ? new URL(raw, base).href : raw;
    } catch { return raw; }
  }
  return '';
}

function isCleanElement(img) {
  try {
    const probe = document.createElement('canvas');
    probe.width = 1; probe.height = 1;
    probe.getContext('2d').drawImage(img, 0, 0, 1, 1);
    probe.toDataURL('image/jpeg', 0.5);
    return true;
  } catch { return false; }
}

function decodeDataUrl(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Safari не смог декодировать изображение страницы.'));
    image.src = dataUrl;
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Safari не смог прочитать изображение.'));
    reader.readAsDataURL(blob);
  });
}

function pageFetchImage(url) {
  return (async () => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 4000) : null;
    try {
      // Page-context CORS fetch: the image is usually already in the browser cache.
      const response = await fetch(url, { mode: 'cors', credentials: 'omit', signal: controller ? controller.signal : undefined });
      if (!response.ok) throw new Error('страница HTTP ' + response.status);
      const blob = await response.blob();
      if (!blob.size) throw new Error('пустой файл');
      if (blob.size > 25_000_000) throw new Error('файл больше 25 МБ');
      return { dataUrl: await blobToDataUrl(blob), via: 'page', bytes: blob.size };
    } finally { if (timer) clearTimeout(timer); }
  })();
}

function backgroundFetchImage(url) {
  return (async () => {
    // Background fetch with host permissions (no page CORS/taint restrictions).
    const response = await sendMessage({ type: 'mt-fetch-image', url, referrer: location.href }, 12_000);
    const dataUrl = response && response.dataUrl ? response.dataUrl : '';
    if (!dataUrl) throw new Error('фоновая загрузка: нет данных');
    return { dataUrl, via: 'background', bytes: response.bytes || Math.round(dataUrl.length * 0.75) };
  })();
}

async function fetchHttpsImageData(url, host) {
  // Try both routes at once and take whichever answers first: waiting for a
  // hanging CORS fetch before the background route used to cost 40-70 s per page.
  const result = await Promise.any([pageFetchImage(url), backgroundFetchImage(url)]);
  traceDiag('Картинка ' + host + ': загрузка OK (' + result.via + ', ' + Math.round(result.bytes / 1024) + ' КБ)');
  return result.dataUrl;
}

async function resolveCleanSource(img) {
  if (img.complete && img.naturalWidth && isCleanElement(img)) {
    traceDiag('Картинка: читаю напрямую со страницы');
    return { element: img, cleanup() {}, width: img.naturalWidth, height: img.naturalHeight };
  }
  traceDiag('Картинка: прямое чтение недоступно (кросс-домен), пробую загрузку');
  const urls = [];
  for (const candidate of [img.currentSrc, img.dataset && img.dataset.original, img.dataset && img.dataset.originalSrc, img.dataset && img.dataset.src, img.dataset && img.dataset.lazySrc, img.dataset && img.dataset.lazy, img.dataset && img.dataset.url, img.dataset && img.dataset.image, img.dataset && img.dataset.full, img.src]) {
    if (!candidate) continue;
    try {
      const abs = new URL(candidate, document.baseURI || location.href).href;
      if (!urls.includes(abs)) urls.push(abs);
    } catch { /* ignore bad URL */ }
  }
  let lastError;
  const resolveStarted = performance.now();
  for (const url of urls) {
    // Never let one unresponsive CDN URL stall the first translated pages for
    // minutes: cap the whole image-resolution attempt across all candidate URLs.
    if (url.startsWith('https://') && performance.now() - resolveStarted > 13_000) {
      traceDiag('Картинка: лимит времени на загрузку исчерпан, пропускаю оставшиеся адреса');
      break;
    }
    try {
      let dataUrl;
      if (/^data:image\//i.test(url)) {
        dataUrl = url;
      } else if (url.startsWith('blob:')) {
        const response = await fetch(url);
        if (!response.ok) throw new Error('blob ' + response.status);
        const blob = await response.blob();
        if (blob.size > 30_000_000) throw new Error('файл слишком большой');
        dataUrl = await blobToDataUrl(blob);
      } else if (url.startsWith('https://')) {
        let host = '?';
        try { host = new URL(url).hostname; } catch { /* ignore */ }
        dataUrl = await fetchHttpsImageData(url, host);
      }
      if (!dataUrl) throw new Error('нет данных');
      const element = await decodeDataUrl(dataUrl);
      if (element.naturalWidth < 40 || element.naturalHeight < 40) {
        // Lazy-loading readers often put a 1x1 transparent pixel in src while
        // the real page URL sits in data-src. Skip placeholder and try next.
        traceDiag('Источник: заглушка ' + element.naturalWidth + '×' + element.naturalHeight + ', пробую следующий адрес');
        continue;
      }
      return { element, cleanup() {}, width: element.naturalWidth, height: element.naturalHeight };
    } catch (error) {
      lastError = error && error.errors && error.errors.length ? error.errors[0] : error;
      traceDiag('Источник не сработал: ' + String((lastError && lastError.message) || lastError).slice(0, 140));
    }
  }
  const details = lastError && lastError.message ? ' (' + String(lastError.message).slice(0, 80) + ')' : '';
  throw Object.assign(new Error('Не удалось прочитать изображение страницы' + details + '.'), { code: 'reader-image' });
}

// ---------------------------------------------------------------------------
// Band planning for long webtoon strips

export function planBands(width, height) {
  if (height <= width * 3.2) return [{ top: 0, bottom: height, from: 0, to: height }];
  const count = Math.max(2, Math.ceil(height / (width * OCR_BAND_ASPECT)));
  const bands = [];
  for (let i = 0; i < count; i++) {
    const top = Math.round(height * i / count);
    const bottom = Math.round(height * (i + 1) / count);
    const overlap = Math.round((bottom - top) * 0.06);
    bands.push({ top, bottom, from: Math.max(0, top - overlap), to: Math.min(height, bottom + overlap) });
  }
  return bands;
}

// Safari's WebExtension native bridge can silently truncate/drop very large
// OCR payloads: a detailed 1280×1808 page encoded to ~1 MB base64 came back
// with 0 recognised lines. Keep the JPEG payload comfortably below that limit
// by shrinking the scan (and only then lowering JPEG quality if still needed).
const OCR_MAX_BASE64_CHARS = 440 * 1024;

function captureOcrBand(sourceEl, band, W, H) {
  const span = band.to - band.from;
  let outW = W;
  if (outW < 900) outW = Math.min(1100, Math.round(outW * 1.35));
  outW = Math.min(outW, 1200);
  let outH = Math.max(1, Math.round(span * outW / W));
  if (outH > 2600) {
    outW = Math.max(480, Math.floor(outW * 2600 / outH));
    outH = Math.max(1, Math.round(span * outW / W));
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  let quality = 0.82;
  let dataUrl = '';
  try {
    for (let attempt = 0; attempt < 7; attempt++) {
      canvas.width = outW; canvas.height = outH;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(sourceEl, 0, band.from, W, span, 0, 0, outW, outH);
      dataUrl = canvas.toDataURL('image/jpeg', quality);
      const comma = dataUrl.indexOf(',');
      const b64Length = comma >= 0 ? dataUrl.length - comma - 1 : dataUrl.length;
      if (b64Length <= OCR_MAX_BASE64_CHARS) break;
      if (outW > 760) {
        const ratio = Math.min(0.9, Math.max(0.55, Math.sqrt(OCR_MAX_BASE64_CHARS / Math.max(1, b64Length)) * 0.96));
        outW = Math.max(760, Math.round(outW * ratio));
        outH = Math.max(1, Math.round(span * outW / W));
      } else if (outW > 640) {
        outW = 640;
        outH = Math.max(1, Math.round(span * outW / W));
      } else {
        quality = Math.max(0.45, quality - 0.12);
      }
    }
  } finally { canvas.width = canvas.height = 1; }
  const comma = dataUrl.indexOf(',');
  return { base64: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl, outW, outH, quality };
}

export function mapBandLine(band, line, H, W) {
  const span = band.to - band.from;
  const y = (band.from + line.y * span) / H;
  const h = line.h * span / H;
  const cy = y + h / 2;
  if (cy < band.top / H - 1e-9 || cy > band.bottom / H + 1e-9) return null;
  if (line.w <= 0 || h <= 0) return null;
  return {
    text: String(line.text).trim(),
    confidence: Number(line.confidence) || 0,
    x: line.x, y, w: line.w, h,
    // Compare in real pixels: normalized units differ per axis on tall pages.
    vertical: (h * H) > (line.w * W) * 1.15
  };
}

// ---------------------------------------------------------------------------
// Region detection (ported from 0.10.0 bubbles.mjs / lettering.mjs usage)

export function detectRegionsInPixels(pixels) {
  const detected = letteringBlocks(pixels);
  let closed = findBubbles(pixels);
  const titles = findPaperTitles(pixels);
  if (!closed.length && !titles.length) closed = findBubbles(pixels, 254);
  if (!detected.length && !closed.length && !titles.length) return [];
  const enclosed = closed.slice(0, 28).map(bubble => {
    const ink = enclosedInk(pixels, bubble);
    return ink ? { ...bubble, ink } : null;
  }).filter(Boolean);
  const independent = titles.filter(title => !enclosed.some(b =>
    pointInPolygon(b.polygon, title.ink.center[0], title.ink.center[1]) ||
    (b.left >= title.left && b.right <= title.right && b.top >= title.top && b.bottom <= title.bottom)));
  // Real enclosed bubbles and paper titles win over the bare lettering rows
  // detected inside them: that keeps the balloon contour, pixel-precise ink
  // mask, real fill colour and slant/handwriting information.
  const base = [...enclosed, ...independent];
  const blocks = detected.filter(a => !base.some(b =>
    pointInPolygon(b.polygon, a.ink.center[0], a.ink.center[1]) || pointInPolygon(a.polygon, b.ink.center[0], b.ink.center[1])));
  const merged = [...base, ...blocks.filter(a => !base.some(b =>
    pointInPolygon(b.polygon, a.ink.center[0], a.ink.center[1]) || pointInPolygon(a.polygon, b.ink.center[0], b.ink.center[1])))];
  return merged.sort((a, b) => a.top - b.top || a.left - b.left).slice(0, 40);
}

function mapRawBubble(raw, band, H, bandHeightPx) {
  const span = band.to - band.from;
  const mapY = value => (band.from + value * span) / H;
  const polygon = raw.polygon.map(([x, y]) => [x, mapY(y)]);
  const xs = polygon.map(p => p[0]);
  const ys = polygon.map(p => p[1]);
  const bubble = {
    polygon,
    bbox: { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) },
    background: raw.background || '#ffffff'
  };
  if (raw.letters) bubble.letters = raw.letters;
  if (raw.light !== undefined) bubble.light = Boolean(raw.light);
  if (raw.lineHeight && bandHeightPx) bubble.lineHeight = (raw.lineHeight / bandHeightPx) * span / H;
  if (raw.flatTitle) {
    bubble.flatTitle = true;
    bubble.palette = Array.isArray(raw.palette) ? raw.palette : ['#281518', '#281518'];
  }
  if (raw.ink) {
    bubble.ink = {
      center: [raw.ink.center[0], mapY(raw.ink.center[1])],
      height: raw.ink.height * span / H,
      runs: (raw.ink.runs || []).map(([x1, y1, x2, y2]) => [x1, mapY(y1), x2, mapY(y2)]),
      slanted: Boolean(raw.ink.slanted)
    };
    if (raw.ink.color) bubble.ink.color = raw.ink.color;
  }
  return bubble;
}

function analyzePageBubbles(sourceEl, W, H, bands) {
  const bubbles = [];
  for (const band of bands) {
    const span = band.to - band.from;
    const aw = Math.max(32, Math.min(ANALYSIS_WIDTH, W));
    const ah = Math.max(32, Math.round(span * aw / W));
    let raw = [];
    try {
      const canvas = document.createElement('canvas');
      canvas.width = aw; canvas.height = ah;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(sourceEl, 0, band.from, W, span, 0, 0, aw, ah);
      const pixels = ctx.getImageData(0, 0, aw, ah);
      canvas.width = canvas.height = 1;
      raw = detectRegionsInPixels(pixels);
    } catch { raw = []; }
    for (const item of raw) {
      if (!item.ink) continue;
      let mapped;
      try { mapped = mapRawBubble(item, band, H, ah); } catch { continue; }
      const cy = mapped.ink.center[1];
      if (cy < band.top / H - 1e-6 || cy > band.bottom / H + 1e-6) continue;
      bubbles.push(mapped);
    }
  }
  // Drop duplicates produced by overlapping bands.
  const unique = [];
  for (const bubble of bubbles) {
    const duplicate = unique.some(other => {
      const dx = Math.abs(other.ink.center[0] - bubble.ink.center[0]);
      const dy = Math.abs(other.ink.center[1] - bubble.ink.center[1]);
      const overlap = Math.max(0, Math.min(other.bbox.x + other.bbox.w, bubble.bbox.x + bubble.bbox.w) - Math.max(other.bbox.x, bubble.bbox.x)) *
        Math.max(0, Math.min(other.bbox.y + other.bbox.h, bubble.bbox.y + bubble.bbox.h) - Math.max(other.bbox.y, bubble.bbox.y));
      const minArea = Math.min(other.bbox.w * other.bbox.h, bubble.bbox.w * bubble.bbox.h) || 1;
      return dx < 0.02 && dy < 0.02 && overlap / minArea > 0.5;
    });
    if (!duplicate) unique.push(bubble);
  }
  return unique;
}

// ---------------------------------------------------------------------------
// Grouping OCR lines into text blocks

function lineCenter(line) {
  return [line.x + line.w / 2, line.y + line.h / 2];
}

export function isVerticalLine(line) {
  return Boolean(line.vertical);
}

export function sortReadingOrder(lines, vertical) {
  const sorted = [...lines];
  if (vertical) sorted.sort((a, b) => (b.x + b.w / 2) - (a.x + a.w / 2) || a.y - b.y);
  else sorted.sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2) || a.x - b.x);
  return sorted;
}

export function joinLines(lines, vertical) {
  if (!lines.length) return '';
  if (vertical) return lines.map(line => line.text.replace(/\s+/g, '')).join('');
  let out = '';
  for (const line of lines) {
    const part = line.text.replace(/\s+/g, ' ').trim();
    if (!part) continue;
    if (!out) { out = part; continue; }
    const cjk = CJK_KANA_HAN.test(out.slice(-1)) || CJK_KANA_HAN.test(part.charAt(0));
    out += cjk ? part : ' ' + part;
  }
  return out;
}

export function clusterFreeLines(lines, gapFactor = 0.62) {
  const n = lines.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = lines[i], b = lines[j];
      const va = isVerticalLine(a), vb = isVerticalLine(b);
      if (va !== vb) continue;
      if (!va) {
        const h = Math.max(a.h, b.h);
        const gap = Math.max(0, Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h));
        const overlap = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const minW = Math.min(a.w, b.w);
        if (gap <= h * gapFactor && overlap >= minW * 0.28) union(i, j);
      } else {
        const w = Math.max(a.w, b.w);
        const gap = Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w));
        const overlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        const minH = Math.min(a.h, b.h);
        if (gap <= w * 0.9 * Math.max(1, gapFactor / 0.62) && overlap >= minH * 0.3) union(i, j);
      }
    }
  }
  const groups = new Map();
  lines.forEach((line, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(line);
  });
  return [...groups.values()];
}

function boundsOfLines(lines, pad = 0.005) {
  const x0 = Math.max(0, Math.min(...lines.map(l => l.x)) - pad);
  const y0 = Math.max(0, Math.min(...lines.map(l => l.y)) - pad);
  const x1 = Math.min(1, Math.max(...lines.map(l => l.x + l.w)) + pad);
  const y1 = Math.min(1, Math.max(...lines.map(l => l.y + l.h)) + pad);
  return { x: x0, y: y0, w: Math.max(0.001, x1 - x0), h: Math.max(0.001, y1 - y0) };
}

function makeBubbleBlock(lines, bubble) {
  const vertical = lines.filter(isVerticalLine).length >= lines.length / 2;
  const sorted = sortReadingOrder(lines, vertical);
  const text = joinLines(sorted, vertical);
  if (!text.trim()) return null;
  return { text: text.trim(), lines: sorted, vertical, bubble, bbox: bubble.bbox, textOnly: false };
}

function makeFreeBlock(lines) {
  const vertical = lines.filter(isVerticalLine).length >= lines.length / 2;
  const sorted = sortReadingOrder(lines, vertical);
  const text = joinLines(sorted, vertical);
  if (!text.trim()) return null;
  const bbox = boundsOfLines(sorted, 0.004);
  const polygon = [[bbox.x, bbox.y], [bbox.x + bbox.w, bbox.y], [bbox.x + bbox.w, bbox.y + bbox.h], [bbox.x, bbox.y + bbox.h]];
  return { text: text.trim(), lines: sorted, vertical, bubble: null, bbox, polygon, textOnly: false, flat: false };
}

/**
 * Two touching balloons (or two separate thoughts inside one detected white
 * region) must become independent text regions; otherwise their lines are
 * joined into one phrase and typeset across the balloon outlines.
 */
function makeBubbleClusterBlock(lines, bubble) {
  const vertical = lines.filter(isVerticalLine).length >= lines.length / 2;
  const sorted = sortReadingOrder(lines, vertical);
  const text = joinLines(sorted, vertical);
  if (!text.trim()) return null;
  const raw = boundsOfLines(sorted, 0.004);
  const maxPadX = Math.max(0.025, Math.min(0.07, raw.w * 0.22));
  const maxPadY = Math.max(0.018, Math.min(0.055, raw.h * 0.18));
  const b = bubble.bbox;
  const x0 = Math.max(b.x, raw.x - maxPadX), y0 = Math.max(b.y, raw.y - maxPadY);
  const x1 = Math.min(b.x + b.w, raw.x + raw.w + maxPadX), y1 = Math.min(b.y + b.h, raw.y + raw.h + maxPadY);
  const bbox = { x: x0, y: y0, w: Math.max(0.005, x1 - x0), h: Math.max(0.005, y1 - y0) };
  const polygon = [[bbox.x, bbox.y], [bbox.x + bbox.w, bbox.y], [bbox.x + bbox.w, bbox.y + bbox.h], [bbox.x, bbox.y + bbox.h]];
  const runs = sorted.map(line => [line.x, line.y, line.x + line.w, line.y + line.h]);
  const ink = {
    center: [bbox.x + bbox.w / 2, bbox.y + bbox.h / 2],
    height: bbox.h, runs, slanted: Boolean(bubble.ink && bubble.ink.slanted)
  };
  if (bubble.ink && bubble.ink.color) ink.color = bubble.ink.color;
  const part = {
    polygon, bbox, background: bubble.background || '#ffffff', ink,
    lineHeight: bubble.lineHeight
  };
  return { text: text.trim(), lines: sorted, vertical, bubble: part, bbox, textOnly: false };
}

export function buildBlocks(lines, bubbles) {
  const buckets = new Map();
  const free = [];
  for (const line of lines) {
    if (!line.text || !line.text.trim()) continue;
    const [cx, cy] = lineCenter(line);
    let best = -1, bestArea = Infinity;
    for (let i = 0; i < bubbles.length; i++) {
      const bubble = bubbles[i];
      if (!pointInPolygon(bubble.polygon, cx, cy)) continue;
      const area = bubble.bbox.w * bubble.bbox.h;
      if (area < bestArea) { bestArea = area; best = i; }
    }
    if (best >= 0) {
      if (!buckets.has(best)) buckets.set(best, []);
      buckets.get(best).push(line);
    } else free.push(line);
  }
  const blocks = [];
  for (const [index, list] of buckets) {
    const bubble = bubbles[index];
    // Looser gap threshold inside one bubble: only clearly separate paragraphs
    // (touching/merged balloons) split; ordinary multi-line speech stays whole.
    const clusters = clusterFreeLines(list, 1.45);
    if (clusters.length > 1) {
      for (const cluster of clusters) {
        const part = makeBubbleClusterBlock(cluster, bubble);
        if (part) blocks.push(part);
      }
    } else {
      const block = makeBubbleBlock(list, bubble);
      if (block) blocks.push(block);
    }
  }
  for (const cluster of clusterFreeLines(free)) {
    const block = makeFreeBlock(cluster);
    if (block) blocks.push(block);
  }
  blocks.sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
  return blocks;
}

export function dedupeBlocks(blocks) {
  const out = [];
  for (const block of blocks) {
    const key = normKey(block.text);
    const duplicate = out.some(other => normKey(other.text) === key &&
      Math.abs((other.bbox.x + other.bbox.w / 2) - (block.bbox.x + block.bbox.w / 2)) < 0.06 &&
      Math.abs((other.bbox.y + other.bbox.h / 2) - (block.bbox.y + block.bbox.h / 2)) < 0.06);
    if (!duplicate) out.push(block);
  }
  return out;
}

/** Estimate whether a text region sits on flat paper so it can be erased safely. */
function sampleBackground(sourceEl, W, H, bbox) {
  try {
    const size = 40;
    const marginX = 0.012, marginY = 0.012;
    const x0 = Math.max(0, bbox.x - marginX), y0 = Math.max(0, bbox.y - marginY);
    const x1 = Math.min(1, bbox.x + bbox.w + marginX), y1 = Math.min(1, bbox.y + bbox.h + marginY);
    const canvas = document.createElement('canvas');
    canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(sourceEl, x0 * W, y0 * H, Math.max(1, (x1 - x0) * W), Math.max(1, (y1 - y0) * H), 0, 0, size, size);
    const data = ctx.getImageData(0, 0, size, size).data;
    canvas.width = canvas.height = 1;
    const bins = new Map();
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (x !== 0 && y !== 0 && x !== size - 1 && y !== size - 1) continue;
        const i = (y * size + x) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
        const bin = bins.get(key) || [0, 0, 0, 0];
        bin[0]++; bin[1] += r; bin[2] += g; bin[3] += b;
        bins.set(key, bin);
      }
    }
    let best = null;
    for (const bin of bins.values()) if (!best || bin[0] > best[0]) best = bin;
    if (!best) return { background: '#ffffff', flat: false, flatness: 0, inkColor: '' };
    const mean = [best[1] / best[0], best[2] / best[0], best[3] / best[0]];
    let near = 0, total = 0;
    let inkR = 0, inkG = 0, inkB = 0, inkCount = 0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const border = x === 0 || y === 0 || x === size - 1 || y === size - 1;
        if (border) {
          total++;
          const diff = Math.max(Math.abs(r - mean[0]), Math.abs(g - mean[1]), Math.abs(b - mean[2]));
          if (diff <= 30) near++;
        }
        const contrast = Math.max(Math.abs(r - mean[0]), Math.abs(g - mean[1]), Math.abs(b - mean[2]));
        const lum = (r * 299 + g * 587 + b * 114) / 1000;
        if (contrast > 70 && lum < 150) { inkR += r; inkG += g; inkB += b; inkCount++; }
      }
    }
    const hex = '#' + mean.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
    const flatness = total ? near / total : 0;
    const inkColor = inkCount >= 8
      ? '#' + [inkR, inkG, inkB].map(v => Math.round(v / inkCount).toString(16).padStart(2, '0')).join('')
      : '';
    return { background: hex, flat: flatness >= 0.78, flatness, inkColor };
  } catch {
    return { background: '#ffffff', flat: false, flatness: 0, inkColor: '' };
  }
}

// ---------------------------------------------------------------------------
// Background patches: erase original lettering with colors interpolated from
// the surrounding pixels (no flat white/black rectangles over bubble gradients
// or artwork). The patch is a small transparent PNG that covers only the
// original glyph areas plus a one-pixel original-color ring.

function eraseMaskRectsLegacy(block) {
  const rects = [];
  if (block.bubble) {
    const b = block.bubble;
    if (b.flatTitle) {
      rects.push([b.bbox.x, b.bbox.y, b.bbox.x + b.bbox.w, b.bbox.y + b.bbox.h]);
    } else if (b.ink && Array.isArray(b.ink.runs)) {
      for (const r of b.ink.runs) rects.push(r);
    }
    if (!rects.length && Array.isArray(block.lines)) {
      for (const line of block.lines) rects.push([line.x, line.y, line.x + line.w, line.y + line.h]);
    }
  } else if (Array.isArray(block.lines) && block.lines.length) {
    for (const line of block.lines) rects.push([line.x, line.y, line.x + line.w, line.y + line.h]);
  }
  if (!rects.length) {
    const bb = block.bbox;
    rects.push([bb.x, bb.y, bb.x + bb.w, bb.y + bb.h]);
  }
  return rects;
}

function attachErasePatchesLegacy(sourceEl, W, H, blocks) {
  const PATCH_MAX = 120;
  const toHex = (r, g, b) => '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
  const lumOf = (r, g, b) => (r * 299 + g * 587 + b * 114) / 1000;
  for (const block of blocks) {
    try {
      const rects = eraseMaskRectsLegacy(block);
      let ux1 = 1, uy1 = 1, ux2 = 0, uy2 = 0;
      for (const [x1, y1, x2, y2] of rects) {
        if (![x1, y1, x2, y2].every(Number.isFinite) || x2 <= x1 || y2 <= y1) continue;
        ux1 = Math.min(ux1, x1); uy1 = Math.min(uy1, y1);
        ux2 = Math.max(ux2, x2); uy2 = Math.max(uy2, y2);
      }
      if (ux2 <= ux1 || uy2 <= uy1) continue;
      const x1 = Math.max(0, ux1 * W), y1 = Math.max(0, uy1 * H);
      const x2 = Math.min(W, ux2 * W), y2 = Math.min(H, uy2 * H);
      const spanX = Math.max(1, x2 - x1), spanY = Math.max(1, y2 - y1);
      const padPx = Math.max(8, Math.min(48, Math.max(spanX * 0.04, spanY * 0.12)));
      const rx1 = Math.max(0, x1 - padPx), ry1 = Math.max(0, y1 - padPx);
      const rx2 = Math.min(W, x2 + padPx), ry2 = Math.min(H, y2 + padPx);
      const fullW = rx2 - rx1, fullH = ry2 - ry1;
      if (fullW < 4 || fullH < 4) continue;
      const scale = Math.min(1, PATCH_MAX / Math.max(fullW, fullH));
      const pw = Math.max(6, Math.round(fullW * scale));
      const ph = Math.max(6, Math.round(fullH * scale));
      const crop = document.createElement('canvas');
      crop.width = pw; crop.height = ph;
      const cctx = crop.getContext('2d', { willReadFrequently: true });
      if (!cctx) continue;
      cctx.imageSmoothingEnabled = true;
      cctx.imageSmoothingQuality = 'high';
      cctx.drawImage(sourceEl, rx1, ry1, fullW, fullH, 0, 0, pw, ph);
      const imageData = cctx.getImageData(0, 0, pw, ph);
      const orig = imageData.data;
      crop.width = crop.height = 1;
      const n = pw * ph;
      const mask = new Uint8Array(n);
      const precise = Boolean(block.bubble && block.bubble.ink && !block.bubble.letters && !block.bubble.flatTitle);
      const dilate = precise ? 1 : 3;
      const toPatchX = value => (value * W - rx1) / fullW * pw;
      const toPatchY = value => (value * H - ry1) / fullH * ph;
      for (const [mx1, my1, mx2, my2] of rects) {
        if (![mx1, my1, mx2, my2].every(Number.isFinite) || mx2 <= mx1 || my2 <= my1) continue;
        const ax = Math.max(0, Math.floor(toPatchX(mx1)) - dilate);
        const bx = Math.min(pw - 1, Math.ceil(toPatchX(mx2)) + dilate);
        const ay = Math.max(0, Math.floor(toPatchY(my1)) - dilate);
        const by = Math.min(ph - 1, Math.ceil(toPatchY(my2)) + dilate);
        for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) mask[y * pw + x] = 1;
      }
      const masked = [];
      for (let i = 0; i < n; i++) if (mask[i]) masked.push(i);
      if (!masked.length) continue;
      // Ring of untouched pixels around the mask: colour reference + seamless edge.
      const ring = new Uint8Array(n);
      for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
        const i = y * pw + x;
        if (mask[i]) continue;
        let touches = false;
        for (let dy = -1; dy <= 1 && !touches; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= pw || ny >= ph) continue;
          if (mask[ny * pw + nx]) { touches = true; break; }
        }
        if (touches) ring[i] = 1;
      }
      let bgR = 0, bgG = 0, bgB = 0, bgCount = 0;
      let minRing = 255, maxRing = 0;
      for (let i = 0; i < n; i++) {
        if (!ring[i]) continue;
        const r = orig[i * 4], g = orig[i * 4 + 1], b = orig[i * 4 + 2];
        bgR += r; bgG += g; bgB += b; bgCount++;
        const l = lumOf(r, g, b);
        if (l < minRing) minRing = l;
        if (l > maxRing) maxRing = l;
      }
      if (!bgCount) { bgR = 255; bgG = 255; bgB = 255; bgCount = 1; }
      const bg = [bgR / bgCount, bgG / bgCount, bgB / bgCount];
      const bgLum = lumOf(bg[0], bg[1], bg[2]);
      let inkW = 0, inkR = 0, inkG = 0, inkB = 0;
      for (const i of masked) {
        const r = orig[i * 4], g = orig[i * 4 + 1], b = orig[i * 4 + 2];
        const dist = Math.max(Math.abs(r - bg[0]), Math.abs(g - bg[1]), Math.abs(b - bg[2]));
        if (dist < 50) continue;
        const w = dist * dist;
        inkR += r * w; inkG += g * w; inkB += b * w; inkW += w;
      }
      let ink = inkW > 0 ? [inkR / inkW, inkG / inkW, inkB / inkW] : (bgLum > 128 ? [22, 22, 22] : [255, 255, 255]);
      let inkLum = lumOf(ink[0], ink[1], ink[2]);
      if (Math.abs(inkLum - bgLum) < 55) {
        ink = bgLum > 128 ? [22, 22, 22] : [255, 255, 255];
        inkLum = lumOf(ink[0], ink[1], ink[2]);
      }
      // Fast O(n) fill: blend the nearest unmasked pixels up/down/left/right
      // (inverse-square distance). No iterative diffusion, so even a huge title
      // patch costs a few milliseconds on the phone.
      const accR = new Float32Array(n), accG = new Float32Array(n), accB = new Float32Array(n), accW = new Float32Array(n);
      const addSource = (idx, src, dist) => {
        const w = 1 / (dist * dist);
        accR[idx] += orig[src * 4] * w;
        accG[idx] += orig[src * 4 + 1] * w;
        accB[idx] += orig[src * 4 + 2] * w;
        accW[idx] += w;
      };
      for (let x = 0; x < pw; x++) {
        let last = -1, dist = 0;
        for (let y = 0; y < ph; y++) {
          const i = y * pw + x;
          if (!mask[i]) { last = i; dist = 0; }
          else if (last >= 0) addSource(i, last, ++dist);
        }
        last = -1; dist = 0;
        for (let y = ph - 1; y >= 0; y--) {
          const i = y * pw + x;
          if (!mask[i]) { last = i; dist = 0; }
          else if (last >= 0) addSource(i, last, ++dist);
        }
      }
      for (let y = 0; y < ph; y++) {
        let last = -1, dist = 0;
        for (let x = 0; x < pw; x++) {
          const i = y * pw + x;
          if (!mask[i]) { last = i; dist = 0; }
          else if (last >= 0) addSource(i, last, ++dist);
        }
        last = -1; dist = 0;
        for (let x = pw - 1; x >= 0; x--) {
          const i = y * pw + x;
          if (!mask[i]) { last = i; dist = 0; }
          else if (last >= 0) addSource(i, last, ++dist);
        }
      }
      const outCanvas = document.createElement('canvas');
      outCanvas.width = pw; outCanvas.height = ph;
      const octx = outCanvas.getContext('2d');
      if (!octx) continue;
      const outImage = octx.createImageData(pw, ph);
      const out = outImage.data;
      for (let i = 0; i < n; i++) {
        const p = i * 4;
        if (mask[i]) {
          const w = accW[i];
          if (w > 0) {
            out[p] = Math.round(accR[i] / w); out[p + 1] = Math.round(accG[i] / w); out[p + 2] = Math.round(accB[i] / w);
          } else {
            out[p] = Math.round(ink[0]); out[p + 1] = Math.round(ink[1]); out[p + 2] = Math.round(ink[2]);
          }
          out[p + 3] = 255;
        } else if (ring[i]) {
          out[p] = orig[p]; out[p + 1] = orig[p + 1]; out[p + 2] = orig[p + 2]; out[p + 3] = 255;
        }
      }
      octx.putImageData(outImage, 0, 0);
      const url = outCanvas.toDataURL('image/png');
      outCanvas.width = outCanvas.height = 1;
      block.erasePatch = { url, x: rx1 / W, y: ry1 / H, w: fullW / W, h: fullH / H };
      const inkHex = toHex(ink[0], ink[1], ink[2]);
      const bgHex = toHex(bg[0], bg[1], bg[2]);
      if (block.bubble) {
        block.bubble.background = bgHex;
        if (!block.bubble.ink) block.bubble.ink = { center: [ux1 + (ux2 - ux1) / 2, uy1 + (uy2 - uy1) / 2], height: uy2 - uy1, runs: [], slanted: false };
        block.bubble.ink.color = inkHex;
      } else {
        block.background = bgHex;
      }
      block.inkColor = inkHex;
      const busy = (maxRing - minRing) > 95 || Math.abs(inkLum - bgLum) < 85;
      block.halo = busy && (!block.bubble || (Boolean(block.bubble.letters) && !block.bubble.flatTitle));
    } catch { /* keep the SVG fallback erasing */ }
  }
}

// ---------------------------------------------------------------------------
// Full page preparation

/**
 * Language hints for the native Vision OCR. Explicit Chinese/Korean/Japanese
 * recognition languages are noticeably more accurate than blind auto-detect
 * (especially distinguishing Japanese kanji/kana from Chinese), so use the
 * user's selected source language first, then the page's declared language.
 */
function ocrLanguageHints() {
  const settingMap = {
    '日本語': ['ja-JP'], '한국어': ['ko-KR'], '中文': ['zh-Hans', 'zh-Hant'],
    'English': ['en-US'], 'Bahasa Indonesia': ['id-ID'], 'Español': ['es-ES'],
    'Italiano': ['it-IT'], 'Français': ['fr-FR'], 'Português': ['pt-BR'], 'Deutsch': ['de-DE']
  };
  try {
    const selected = typeof settings !== 'undefined' && settings ? settings.sourceLanguage : 'auto';
    if (selected && selected !== 'auto' && settingMap[selected]) return settingMap[selected];
  } catch { /* ignore */ }
  let tag = '';
  try { tag = String((document.documentElement && document.documentElement.lang) || '').toLowerCase().replace(/_/g, '-').trim(); } catch { /* ignore */ }
  if (!tag) {
    try {
      const meta = document.querySelector('meta[http-equiv="content-language" i],meta[property="og:locale"]');
      tag = String((meta && (meta.content || meta.getAttribute('content'))) || '').toLowerCase().replace(/_/g, '-').trim();
    } catch { /* ignore */ }
  }
  if (!tag) return [];
  // Page-declared hints are used only for CJK scripts: they resolve the
  // Chinese/Japanese kanji ambiguity. For English/European pages blind
  // Vision auto-detect is already reliable and safer when a site mislabels
  // its UI language while hosting manga in another language.
  if (tag.startsWith('zh-hant') || /^zh-(?:tw|hk|mo)\b/.test(tag)) return ['zh-Hant'];
  if (tag === 'zh' || tag.startsWith('zh-')) return tag === 'zh' ? ['zh-Hans', 'zh-Hant'] : ['zh-Hans'];
  if (tag.startsWith('ko')) return ['ko-KR'];
  if (tag.startsWith('ja')) return ['ja-JP'];
  return [];
}

async function prepareMangaPage(img, index) {
  const source = pageSourceUrl(img);
  const clean = await resolveCleanSource(img);
  try {
    const W = clean.width, H = clean.height;
    if (!W || !H) throw Object.assign(new Error('Изображение ещё не загрузилось.'), { code: 'reader-image' });
    if (img.naturalWidth && Math.abs((W / H) / (img.naturalWidth / img.naturalHeight) - 1) > 0.04) {
      throw Object.assign(new Error('Пропорции файла отличаются от картинки на странице.'), { code: 'reader-image' });
    }
    const bands = planBands(W, H);
    traceDiag('Подготовка стр. ' + (index + 1) + ': ' + W + '×' + H + ', полос ' + bands.length + (clean.element === img ? ' (прямое чтение)' : ' (через загрузку)'));
    const languageHints = ocrLanguageHints();
    const runOcrBands = async (list, useAutoLanguage, label) => {
      const mappedLines = [];
      for (const [bandIndex, band] of list.entries()) {
        const ocrStarted = performance.now();
        const { base64 } = captureOcrBand(clean.element, band, W, H);
        const response = await sendMessage({
          type: 'mt-ocr', image: base64,
          languages: useAutoLanguage ? [] : languageHints
        }, 30_000);
        const found = Array.isArray(response && response.lines) ? response.lines : [];
        traceDiag('OCR ' + (bandIndex + 1) + '/' + list.length + (label ? ' (' + label + ')' : '') + ': ' +
          Math.round(performance.now() - ocrStarted) + ' мс, ' + Math.round(base64.length / 1024) + ' КБ, строк ' + found.length);
        for (const line of found) {
          if (!line || typeof line.text !== 'string' || !line.text.trim()) continue;
          const mapped = mapBandLine(band, line, H, W);
          if (mapped) mappedLines.push(mapped);
        }
      }
      return mappedLines;
    };
    let lines = await runOcrBands(bands, false, '');
    const bubbles = analyzePageBubbles(clean.element, W, H, bands);
    if (!lines.length && bubbles.length) {
      // A page with detected speech balloons but zero OCR lines is suspicious
      // (large payload/misfired language hint). Retry in smaller vertical
      // slices with automatic language detection before giving up honestly.
      traceDiag('OCR не нашёл строк на стр. ' + (index + 1) + ', пробую полосами с автозыком');
      const halves = [];
      for (const band of bands) {
        const coreHeight = band.bottom - band.top;
        if (coreHeight < 140) { halves.push(band); continue; }
        const middle = Math.round((band.top + band.bottom) / 2);
        const overlap = Math.max(24, Math.round(coreHeight * 0.06));
        halves.push({ top: band.top, bottom: middle, from: band.from, to: Math.min(band.to, middle + overlap) });
        halves.push({ top: middle, bottom: band.bottom, from: Math.max(band.from, middle - overlap), to: band.to });
      }
      lines = await runOcrBands(halves, true, 'частями');
    }
    if (!lines.length && bubbles.length) {
      traceDiag('Стр. ' + (index + 1) + ': OCR не распознал текст в облачках: ' + bubbles.length);
      throw Object.assign(new Error('OCR не распознал текст на странице (облачков: ' + bubbles.length + ').'), { code: 'ocr-empty' });
    }
    let blocks = buildBlocks(lines, bubbles);
    blocks = dedupeBlocks(blocks);
    traceDiag('Стр. ' + (index + 1) + ': облачков ' + bubbles.length + ', блоков ' + blocks.length + ', строк ' + lines.length);
    for (const block of blocks) {
      if (block.bubble) continue;
      const info = sampleBackground(clean.element, W, H, block.bbox);
      block.background = info.background;
      block.flat = info.flat;
      if (info.inkColor) block.inkColor = info.inkColor;
    }
    blocks = blocks.filter(block => block.text.trim());
    blocks.sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
    const patchStarted = performance.now();
    attachErasePatches(clean.element, W, H, blocks);
    traceDiag('Стр. ' + (index + 1) + ': фон-патчи ' + Math.round(performance.now() - patchStarted) + ' мс, блоков ' + blocks.length);
    return {
      img, source, index, width: W, height: H,
      blocks,
      lineCount: lines.length,
      bubbleCount: bubbles.length
    };
  } finally {
    clean.cleanup();
  }
}
