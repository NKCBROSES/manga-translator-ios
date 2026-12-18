// Image acquisition, native Vision OCR, local region detection and block
// building. All coordinates are normalized to the full page: x in [0,1] of the
// page width, y in [0,1] of the page height, origin at the top-left.

import { pointInPolygon } from './bubbles.mjs';
import { normKey } from '../shared/util.mjs';

const OCR_BAND_ASPECT = 3.0;
const ANALYSIS_WIDTH = 640;
const CJK_KANA_HAN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

// ---------------------------------------------------------------------------
// Clean image source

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
    const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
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
    const response = await sendMessage({ type: 'mt-fetch-image', url, referrer: location.href }, 22_000);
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
  for (const candidate of [img.currentSrc, img.dataset && img.dataset.original, img.dataset && img.dataset.src, img.dataset && img.dataset.lazySrc, img.src]) {
    if (!candidate) continue;
    try {
      const abs = new URL(candidate, document.baseURI || location.href).href;
      if (!urls.includes(abs)) urls.push(abs);
    } catch { /* ignore bad URL */ }
  }
  let lastError;
  for (const url of urls) {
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

function captureOcrBand(sourceEl, band, W, H) {
  const span = band.to - band.from;
  // Keep the native message compact: Safari's native bridge slows down or
  // stalls on multi-megabyte payloads.
  let outW = W;
  if (outW < 900) outW = Math.min(1100, Math.round(outW * 1.35));
  outW = Math.min(outW, 1200);
  let outH = Math.max(1, Math.round(span * outW / W));
  if (outH > 2600) {
    outW = Math.max(480, Math.floor(outW * 2600 / outH));
    outH = Math.max(1, Math.round(span * outW / W));
  }
  const canvas = document.createElement('canvas');
  canvas.width = outW; canvas.height = outH;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(sourceEl, 0, band.from, W, span, 0, 0, outW, outH);
  let dataUrl;
  try { dataUrl = canvas.toDataURL('image/jpeg', 0.82); }
  finally { canvas.width = canvas.height = 1; }
  const comma = dataUrl.indexOf(',');
  return { base64: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl, outW, outH };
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

function detectRegionsInPixels(pixels) {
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
  const base = [...enclosed, ...independent];
  const blocks = detected.filter(a => !independent.some(b => pointInPolygon(b.polygon, a.ink.center[0], a.ink.center[1])));
  const merged = [...blocks, ...base.filter(b => !blocks.some(a =>
    pointInPolygon(b.polygon, a.ink.center[0], a.ink.center[1]) || pointInPolygon(a.polygon, b.ink.center[0], b.ink.center[1])))];
  return merged.sort((a, b) => a.top - b.top || a.left - b.left).slice(0, 40);
}

function mapRawBubble(raw, band, H) {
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
      try { mapped = mapRawBubble(item, band, H); } catch { continue; }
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

export function clusterFreeLines(lines) {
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
        if (gap <= h * 0.62 && overlap >= minW * 0.28) union(i, j);
      } else {
        const w = Math.max(a.w, b.w);
        const gap = Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w));
        const overlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        const minH = Math.min(a.h, b.h);
        if (gap <= w * 0.9 && overlap >= minH * 0.3) union(i, j);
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
    const block = makeBubbleBlock(list, bubbles[index]);
    if (block) blocks.push(block);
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
// Full page preparation

async function prepareMangaPage(img, index) {
  const source = img.currentSrc || img.src;
  const clean = await resolveCleanSource(img);
  try {
    const W = clean.width, H = clean.height;
    if (!W || !H) throw Object.assign(new Error('Изображение ещё не загрузилось.'), { code: 'reader-image' });
    if (img.naturalWidth && Math.abs((W / H) / (img.naturalWidth / img.naturalHeight) - 1) > 0.04) {
      throw Object.assign(new Error('Пропорции файла отличаются от картинки на странице.'), { code: 'reader-image' });
    }
    const bands = planBands(W, H);
    traceDiag('Подготовка стр. ' + (index + 1) + ': ' + W + '×' + H + ', полос ' + bands.length + (clean.element === img ? ' (прямое чтение)' : ' (через загрузку)'));
    const lines = [];
    for (const [bandIndex, band] of bands.entries()) {
      const ocrStarted = performance.now();
      const { base64 } = captureOcrBand(clean.element, band, W, H);
      const response = await sendMessage({ type: 'mt-ocr', image: base64, languages: [] }, 30_000);
      const found = Array.isArray(response && response.lines) ? response.lines : [];
      traceDiag('OCR ' + (bandIndex + 1) + '/' + bands.length + ': ' + Math.round(performance.now() - ocrStarted) + ' мс, ' + Math.round(base64.length / 1024) + ' КБ, строк ' + found.length);
      for (const line of found) {
        if (!line || typeof line.text !== 'string' || !line.text.trim()) continue;
        const mapped = mapBandLine(band, line, H, W);
        if (mapped) lines.push(mapped);
      }
    }
    const bubbles = analyzePageBubbles(clean.element, W, H, bands);
    let blocks = buildBlocks(lines, bubbles);
    blocks = dedupeBlocks(blocks);
    traceDiag('Стр. ' + (index + 1) + ': облачков ' + bubbles.length + ', блоков ' + blocks.length + ', строк ' + lines.length);
    for (const block of blocks) {
      if (block.bubble) continue;
      const info = sampleBackground(clean.element, W, H, block.bbox);
      if (info.flat) {
        block.background = info.background;
        block.flat = true;
        if (info.inkColor) block.inkColor = info.inkColor;
      } else { block.textOnly = true; }
    }
    blocks = blocks.filter(block => block.text.trim());
    blocks.sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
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
