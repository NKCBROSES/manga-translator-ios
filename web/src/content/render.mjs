// SVG overlay: erases recognized lettering and typesets the Russian text inside
// the detected speech-bubble contour. Layout heuristics are ported from the
// 0.10.0 renderer (reader.js paint()), adapted to native OCR blocks.
// The goal is visual continuity with the original page: same placement, close
// to the original letter size and line breaks, same ink colour, same class of
// lettering (brush/handwriting, italic thoughts, bold display lettering).

import { pointInPolygon } from './bubbles.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
let overlayClipCounter = 0;
const overlayParents = new WeakMap();
const overlayRecords = new Map(); // img -> { source, revision, layer, parent, cleanup, position }

function normalizePageUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const base = (typeof document !== 'undefined' && document.baseURI) || (typeof location !== 'undefined' && location.href) || undefined;
    return base ? new URL(raw, base).href : raw;
  } catch { return raw; }
}

function elementSourceKey(img) {
  const ds = (img && img.dataset) || {};
  const current = img && img.naturalWidth >= 40 ? img.currentSrc : '';
  const candidates = [current, ds.src, ds.original, ds.originalSrc, ds.lazy, ds.lazySrc, ds.url, ds.image, ds.full, img && img.currentSrc, img && img.src];
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) return normalizePageUrl(raw);
  }
  return '';
}

// Filled by web/build.mjs with the base64-encoded Caveat typeface (OFL).
// Kept as a placeholder so the source tree stays readable.
const CAVEAT_FONT_B64 = '__MT_CAVEAT_B64__';
let brushFontPromise = null;
let brushFamily = 'MT Caveat';
let brushFontFailed = false;

function svgEl(tag, attributes) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  return node;
}

export function sourceCaps(text) {
  const letters = String(text || '').replace(/[^\p{L}]/gu, '');
  return letters.length >= 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
}

/** Hand-drawn / brush lettering: slanted ink on speech or emphasis text. */
export function brushLettering(item) {
  if (!item) return false;
  if (item.lettering === 'brush') return true;
  const ink = item.ink || (item.bubble && item.bubble.ink);
  return Boolean(ink && ink.slanted && (!item.kind || item.kind === 'speech' || item.style === 'emphasis'));
}

async function loadComicFont(items) {
  if (brushFontFailed || !items.some(brushLettering)) return;
  if (!document.fonts || typeof FontFace !== 'function') { brushFontFailed = true; brushFamily = 'Trebuchet MS'; return; }
  brushFontPromise ??= (async () => {
    try {
      const bytes = Uint8Array.from(atob(CAVEAT_FONT_B64), ch => ch.charCodeAt(0));
      const face = new FontFace('MT Caveat', bytes.buffer, { weight: '400 700' });
      document.fonts.add(await face.load());
    } catch {
      brushFontFailed = true;
      brushFamily = 'Trebuchet MS';
    }
  })();
  await brushFontPromise;
}

function wrapLines(ctx, text, maxWidth) {
  const lines = [];
  let line = '';
  for (const word of String(text).trim().split(/\s+/)) {
    if (!word) continue;
    if (ctx.measureText(word).width > maxWidth) return [];
    const withWord = line ? line + ' ' + word : word;
    if (ctx.measureText(withWord).width > maxWidth) { lines.push(line); line = word; }
    else line = withWord;
  }
  if (line) lines.push(line);
  return lines;
}

function isDarkColor(hex) {
  return /^#[0-5][0-9a-f][0-5][0-9a-f][0-5][0-9a-f]$/i.test(hex || '');
}

/**
 * Find a font size and line breaks that keep every line's corners inside the
 * polygon. `align` can be center (bubbles), left or right (free captions).
 * Returns { runs, fontSize } or null.
 */
export function fitText(ctx, options) {
  const {
    phrase, points, center, anchorX, align = 'center', boxWidth, blockHeight,
    mustRead, startSize, strong, italic, family, stretch, maxSizeFactor,
    proportionList, stepFactor, maxSize
  } = options;
  const anchor = align === 'left' ? 'start' : align === 'right' ? 'end' : 'middle';
  const x = Number.isFinite(anchorX) ? anchorX : center[0];
  const sizeCeiling = Number.isFinite(maxSize) && maxSize > 0 ? maxSize : mustRead * 3;
  const fitMax = Math.max(1, Math.floor(Math.min(
    blockHeight * maxSizeFactor,
    boxWidth * 0.45,
    sizeCeiling
  )));
  const desired = Number.isFinite(startSize) && startSize > 0 ? Math.round(startSize) : fitMax;
  const top = Math.max(1, Math.min(fitMax, Math.max(desired, Math.min(mustRead, fitMax))));
  const bottom = Math.max(1, Math.min(top, mustRead));
  for (let size = top; size >= bottom; size--) {
    ctx.font = (italic ? 'italic ' : '') + (strong ? '700 ' : '500 ') + size + 'px "' + family + '"';
    for (const proportion of proportionList) {
      const lines = wrapLines(ctx, phrase, boxWidth * proportion / stretch);
      if (!lines.length) continue;
      const step = size * stepFactor;
      const metrics = lines.map(line => ctx.measureText(line));
      const ascent = Math.max(...metrics.map(m => m.actualBoundingBoxAscent || size * 0.78));
      const descent = Math.max(0, ...metrics.map(m => m.actualBoundingBoxDescent || 0));
      const total = (lines.length - 1) * step + ascent + descent;
      if (total > blockHeight) continue;
      const runs = lines.map((line, i) => {
        const baseline = center[1] - total / 2 + ascent + i * step;
        const width = metrics[i].width * stretch;
        const left = anchor === 'start' ? x : anchor === 'end' ? x - width : x - width / 2;
        return { line, baseline, left, right: left + width, x, anchor };
      });
      const pad = size * 0.10;
      const fits = runs.every(run => {
        // Left/right-aligned captions anchor on the block edge, which is also
        // the polygon edge: do not push the check outside of the text box.
        const leftCheck = anchor === 'start' ? run.left + 0.01 : run.left - pad;
        const rightCheck = anchor === 'end' ? run.right - 0.01 : run.right + pad;
        return [leftCheck, rightCheck].every(px => [-ascent, descent].every(dy =>
          pointInPolygon(points, px, run.baseline + dy)));
      });
      if (fits) return { runs, fontSize: size, anchor, x };
    }
  }
  return null;
}

/** Original text metrics: typical OCR line height and alignment of the source. */
export function sourceMetrics(item) {
  const lines = Array.isArray(item.lines) ? item.lines.filter(l => l && l.h > 0 && l.w > 0) : [];
  const heights = lines.map(l => l.h).sort((a, b) => a - b);
  const medianLineH = heights.length
    ? (heights.length % 2 ? heights[(heights.length - 1) / 2] : (heights[heights.length / 2 - 1] + heights[heights.length / 2]) / 2)
    : 0;
  let align = 'center';
  if (!item.bubble && lines.length >= 2) {
    const lefts = lines.map(l => l.x), rights = lines.map(l => l.x + l.w);
    const spread = arr => Math.max(...arr) - Math.min(...arr);
    const width = Math.max(...lines.map(l => l.w)) || 1;
    if (spread(lefts) < width * 0.08 && spread(lefts) < spread(rights)) align = 'left';
    else if (spread(rights) < width * 0.08 && spread(rights) < spread(lefts)) align = 'right';
  }
  return { medianLineH, align };
}

function overlayParentFor(img) {
  let parent = (img.closest('picture') || img).parentElement;
  while (parent && parent.parentElement && getComputedStyle(parent).display === 'contents') parent = parent.parentElement;
  return parent;
}

function removeOverlay(img) {
  const record = overlayRecords.get(img);
  if (!record) return;
  try { record.cleanup(); } catch { /* ignore */ }
  overlayRecords.delete(img);
}

function clearAllOverlays() {
  for (const img of [...overlayRecords.keys()]) removeOverlay(img);
}

/** True when this exact image node still has a live overlay for the page/revision. */
export function overlayMatches(img, source, revision) {
  const record = overlayRecords.get(img);
  if (!record || !record.layer.isConnected) return false;
  if (record.revision !== revision) return false;
  if (normalizePageUrl(record.source) !== normalizePageUrl(source)) return false;
  try { if (record.parent !== overlayParentFor(img)) return false; } catch { return false; }
  return true;
}

/** Reveal/reposition overlays that were mounted while their lazy image was hidden. */
export function refreshOverlayPositions() {
  for (const record of overlayRecords.values()) {
    if (!record.layer.isConnected) continue;
    // Visible overlays already follow their parent; ResizeObserver and image
    // load events handle resizes. Only hidden ones need a visibility recheck,
    // so scrolling does not force layout reads for every page in the chapter.
    if (record.layer.style.display !== 'none') continue;
    try { record.position(); } catch { /* image/parent gone */ }
  }
}

function mountOverlay(img, layer, source, revision = 0) {
  const parent = overlayParentFor(img);
  if (!parent) return null;
  let state = overlayParents.get(parent);
  if (!state) {
    const position = getComputedStyle(parent).position;
    state = { count: 0, changed: !position || position === 'static', original: parent.style.position };
    if (state.changed) parent.style.position = 'relative';
    overlayParents.set(parent, state);
  }
  state.count++;
  // If a lazy reader cloned its page node together with an old overlay, drop
  // the stale copy; this image node is getting its own fresh overlay now.
  try {
    for (const sibling of [...parent.children]) {
      if (sibling !== layer && sibling.tagName && sibling.tagName.toLowerCase() === 'svg' &&
          sibling.getAttribute('data-mt-overlay') === '1') sibling.remove();
    }
  } catch { /* ignore */ }
  parent.append(layer);
  layer.setAttribute('data-mt-overlay', '1');
  layer.style.cssText = 'position:absolute;pointer-events:none;z-index:1;margin:0;padding:0;border:0;max-width:none;max-height:none;display:block;';
  let frame = 0;
  const normalizedSource = normalizePageUrl(source);
  function position() {
    // Compare canonical URLs so a lazily loaded <img> whose src was filled
    // after we prepared it still matches our overlay (source came from
    // data-src). When the site swaps the image to a different page, hide it.
    if (!img.isConnected || normalizedSource !== elementSourceKey(img) || !visible(img)) {
      layer.style.display = 'none';
      return;
    }
    layer.style.display = 'block';
    const r = img.getBoundingClientRect(), s = getComputedStyle(img), box = parent.getBoundingClientRect();
    const sx = parent.offsetWidth && box.width ? box.width / parent.offsetWidth : 1;
    const sy = parent.offsetHeight && box.height ? box.height / parent.offsetHeight : 1;
    const left = (r.left - box.left) / sx - parent.clientLeft + parent.scrollLeft;
    const top = (r.top - box.top) / sy - parent.clientTop + parent.scrollTop;
    const px = value => parseFloat(value) || 0;
    const x = px(s.borderLeftWidth) + px(s.paddingLeft), y = px(s.borderTopWidth) + px(s.paddingTop);
    const w = r.width / sx - x - px(s.borderRightWidth) - px(s.paddingRight);
    const h = r.height / sy - y - px(s.borderBottomWidth) - px(s.paddingBottom);
    const scale = Math.min(w / (img.naturalWidth || 1), h / (img.naturalHeight || 1));
    const contain = s.objectFit === 'contain' || s.objectFit === 'scale-down';
    const width = contain ? (img.naturalWidth || w) * (s.objectFit === 'scale-down' ? Math.min(1, scale) : scale) : w;
    const height = contain ? (img.naturalHeight || h) * (s.objectFit === 'scale-down' ? Math.min(1, scale) : scale) : h;
    const [horizontal = '50%', vertical = '50%'] = (s.objectPosition || '50% 50%').split(' ');
    const offset = (value, free) => value.endsWith('%') ? free * parseFloat(value) / 100 : parseFloat(value) || 0;
    Object.assign(layer.style, {
      left: left + x + offset(horizontal, w - width) + 'px',
      top: top + y + offset(vertical, h - height) + 'px',
      width: width + 'px',
      height: height + 'px'
    });
  }
  function refresh() { cancelAnimationFrame(frame); frame = requestAnimationFrame(position); }
  window.addEventListener('resize', refresh);
  parent.addEventListener('load', refresh, true);
  const observer = new ResizeObserver(refresh);
  observer.observe(img);
  observer.observe(parent);
  position();
  const record = {
    source, revision, layer, parent, position,
    cleanup() {
      window.removeEventListener('resize', refresh);
      parent.removeEventListener('load', refresh, true);
      observer.disconnect();
      cancelAnimationFrame(frame);
      layer.remove();
      if (--state.count <= 0) {
        overlayParents.delete(parent);
        if (state.changed && parent.style.position === 'relative') parent.style.position = state.original;
      }
    }
  };
  overlayRecords.set(img, record);
  return record;
}

/**
 * Draw the overlay for one prepared page.
 * page: { img, source, index, width, height, blocks }
 * items: blocks enriched with { ru, kind }.
 * options: { sfx: boolean }
 */
export async function renderPageOverlay(page, items, options = {}) {
  const img = page.img;
  removeOverlay(img);
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return { placed: 0, unplaced: items.slice(), svg: null };
  await loadComicFont(items);
  const unitsX = 1000;
  const unitsY = Math.max(1, Math.round(1000 * page.height / page.width));
  const layer = svgEl('svg', {
    xmlns: SVG_NS, 'xmlns:xlink': XLINK_NS, viewBox: '0 0 ' + unitsX + ' ' + unitsY, width: unitsX, height: unitsY,
    preserveAspectRatio: 'none', 'aria-label': 'Перевод страницы'
  });
  const unplaced = [];
  const renderCfg = (typeof CONTENT_CONFIG !== 'undefined' && CONTENT_CONFIG && CONTENT_CONFIG.render) ? CONTENT_CONFIG.render : {};
  const minCssPx = Number(renderCfg.minCssPx) || 12;
  const sansFont = typeof renderCfg.sansFont === 'string' && renderCfg.sansFont ? renderCfg.sansFont : 'Trebuchet MS';
  const titleFont = typeof renderCfg.titleFont === 'string' && renderCfg.titleFont ? renderCfg.titleFont : 'Arial';
  const imgWidth = (img.getBoundingClientRect && img.getBoundingClientRect().width) || 0;
  const parentWidth = (img.parentElement && img.parentElement.getBoundingClientRect && img.parentElement.getBoundingClientRect().width) || 0;
  const screen = imgWidth || parentWidth || Math.min(window.innerWidth || 390, 390);
  const mustRead = Math.ceil(minCssPx * unitsX / Math.max(120, screen));
  const occupied = [];
  let placed = 0;
  const sx = value => value * unitsX;
  const sy = value => value * unitsY;
  for (const item of items) {
    if (!item.ru || !item.ru.trim()) continue;
    const patch = item.erasePatch && typeof item.erasePatch.url === 'string' && item.erasePatch.url ? item.erasePatch : null;
    let points, box, center, letters = 0, flatTitle = false, ink = null, background, palette, lines = [];
    if (!item.bubble && !patch && !(item.bbox && item.bbox.w > 0 && item.bbox.h > 0) && !(Array.isArray(item.lines) && item.lines.length)) {
      unplaced.push(item); continue;
    }
    if (item.bubble) {
      const b = item.bubble;
      points = b.polygon.map(([x, y]) => [sx(x), sy(y)]);
      box = { x: sx(b.bbox.x), y: sy(b.bbox.y), w: sx(b.bbox.w), h: sy(b.bbox.h) };
      ink = b.ink || null;
      letters = Number(b.letters) || 0;
      flatTitle = Boolean(b.flatTitle);
      background = /^#[0-9a-f]{6}$/i.test(b.background || '') ? b.background : '#ffffff';
      palette = Array.isArray(b.palette) && b.palette.length >= 2 ? b.palette : ['#281518', '#281518'];
      center = ink && Array.isArray(ink.center) ? [sx(ink.center[0]), sy(ink.center[1])] : [box.x + box.w / 2, box.y + box.h / 2];
      lines = Array.isArray(item.lines) ? item.lines : [];
    } else {
      const fb = item.bbox || { x: 0, y: 0, w: 0.1, h: 0.05 };
      const poly = Array.isArray(item.polygon) && item.polygon.length >= 3 ? item.polygon
        : [[fb.x, fb.y], [fb.x + fb.w, fb.y], [fb.x + fb.w, fb.y + fb.h], [fb.x, fb.y + fb.h]];
      points = poly.map(([x, y]) => [sx(x), sy(y)]);
      box = { x: sx(fb.x), y: sy(fb.y), w: sx(fb.w), h: sy(fb.h) };
      background = /^#[0-9a-f]{6}$/i.test(item.background || '') ? item.background : '#ffffff';
      palette = ['#161616', '#161616'];
      lines = item.lines || [];
      center = [box.x + box.w / 2, box.y + box.h / 2];
    }
    const area = box.w * box.h;

    const blockHeight = letters ? box.h * 0.98
      : ink && ink.height ? Math.min(box.h * 0.85, Math.max(box.h * 0.78, sy(ink.height) * 1.2))
        : box.h * 0.85;
    const metrics = sourceMetrics({ ...item, lines });
    const caps = sourceCaps(item.text || '');
    const style = item.style || 'normal';
    const brush = brushLettering({ ...item, ink });
    const strong = Boolean(letters || flatTitle || brush || style === 'emphasis' || caps);
    const italic = Boolean(!brush && ((ink && ink.slanted) || style === 'thought' || style === 'whisper'));
    const family = brush ? brushFamily
      : flatTitle ? titleFont
        : item.lettering === 'serif' ? 'Georgia' : sansFont;
    const proportionList = letters ? [0.96] : [0.84, 0.72, 0.60, 0.48];
    const lineHeightNorm = metrics.medianLineH || (item.bubble && item.bubble.lineHeight ? item.bubble.lineHeight : 0);
    const sourceLineH = lineHeightNorm ? sy(lineHeightNorm) : 0;
    // Keep close to the original lettering size instead of stretching the
    // translation to fill the whole balloon or text box.
    const sourceSize = sourceLineH ? sourceLineH * (flatTitle ? 0.86 : 0.90) : 0;
    const align = item.bubble ? 'center' : metrics.align;
    const anchorX = align === 'left' ? box.x : align === 'right' ? box.x + box.w : center[0];
    const stretch = flatTitle && !brush ? 0.80 : 1;
    const stepFactor = brush ? 1.04 : 1.16;
    const phrase = caps ? String(item.ru).toLocaleUpperCase('ru') : String(item.ru);

    let layout = fitText(ctx, {
      phrase, points, center, anchorX, align, boxWidth: box.w, blockHeight, mustRead,
      startSize: sourceSize || undefined, strong, italic, family, stretch,
      maxSizeFactor: (letters || flatTitle) ? 0.95 : 0.55,
      proportionList, stepFactor
    });
    let finalPhrase = phrase;
    let finalStrong = strong;
    let finalStretch = stretch;
    if (!layout) {
      // Compact pass: no forced upper case, tighter leading, slightly narrower glyphs.
      finalPhrase = String(item.ru);
      finalStrong = false;
      finalStretch = 0.82;
      layout = fitText(ctx, {
        phrase: finalPhrase, points, center, anchorX, align, boxWidth: box.w, blockHeight, mustRead,
        startSize: sourceSize || undefined, strong: finalStrong, italic, family, stretch: finalStretch,
        maxSizeFactor: (letters || flatTitle) ? 0.95 : 0.55,
        proportionList: [0.92, 0.80, 0.68, 0.56], stepFactor: brush ? 1.04 : 1.06
      });
    }
    if (!layout && item.bubble) {
      // Russian text is longer than the Chinese original. First keep it inside
      // the real balloon contour with a somewhat smaller but still readable
      // size instead of expanding a rectangle outside the balloon.
      const relaxedMustRead = Math.max(14, Math.round(mustRead * 0.62));
      layout = fitText(ctx, {
        phrase: String(item.ru), points, center, anchorX, align, boxWidth: box.w, blockHeight,
        mustRead: relaxedMustRead, startSize: sourceSize || undefined, strong: false, italic, family,
        stretch: 0.86, maxSizeFactor: (letters || flatTitle) ? 0.95 : 0.55,
        proportionList: [0.95, 0.86, 0.76, 0.66, 0.56], stepFactor: brush ? 1.04 : 1.06
      });
    }
    if (!layout && item.bubble) {
      layout = fitText(ctx, {
        phrase: String(item.ru), points, center, anchorX, align, boxWidth: box.w, blockHeight,
        mustRead: 1, startSize: sourceSize || undefined, strong: false, italic, family,
        stretch: 0.80, maxSizeFactor: 0.55,
        proportionList: [0.96, 0.88, 0.78, 0.68, 0.58, 0.48], stepFactor: 1.04
      });
    }
    if (!layout) {
      // Last-resort fallback: fit inside an inset rectangle of the block box.
      // Free/undetected-bubble blocks have only a thin OCR-line box: expand it
      // around the same centre so Russian text stays readable instead of
      // shrinking to a 2-3 px dash. Enclosed balloons must never expand beyond
      // their own bbox/contour.
      const label = String(item.ru).trim();
      const estLines = Math.max(1, Math.min(6, Math.ceil(label.length / 16)));
      const minFont = Math.max(10, Math.min(mustRead, 60));
      let fx = box.x, fy = box.y, fw = box.w, fh = box.h;
      const needW = Math.min(unitsX * 0.9, Math.ceil(label.length / estLines) * minFont * 0.62);
      const needH = estLines * minFont * 1.3;
      if (!item.bubble && (fh < needH || fw < needW)) {
        fw = Math.min(unitsX * 0.9, Math.max(fw, needW));
        fh = Math.min(unitsY * 0.5, Math.max(fh, needH));
        fx = Math.max(0, Math.min(unitsX - fw, box.x + box.w / 2 - fw / 2));
        fy = Math.max(0, Math.min(unitsY - fh, box.y + box.h / 2 - fh / 2));
      }
      const inset = 0.08;
      const rectPoints = [
        [fx + fw * inset, fy + fh * inset],
        [fx + fw * (1 - inset), fy + fh * inset],
        [fx + fw * (1 - inset), fy + fh * (1 - inset)],
        [fx + fw * inset, fy + fh * (1 - inset)]
      ];
      const rectWidth = fw * (1 - inset * 2);
      const rectHeight = fh * (1 - inset * 2);
      finalPhrase = String(item.ru);
      finalStrong = false;
      finalStretch = 0.82;
      const rectCenter = [fx + fw / 2, fy + fh / 2];
      const rectAnchorX = align === 'left' ? fx + fw * inset : align === 'right' ? fx + fw * (1 - inset) : rectCenter[0];
      const fallbackBase = {
        phrase: finalPhrase, points: rectPoints, center: rectCenter, anchorX: rectAnchorX, align,
        boxWidth: rectWidth, blockHeight: rectHeight,
        startSize: sourceSize || undefined, strong: false, italic, family, stretch: finalStretch,
        maxSizeFactor: 0.78, stepFactor: brush ? 1.04 : 1.06,
        maxSize: Math.max(12, sourceSize || mustRead * 2)
      };
      layout = fitText(ctx, { ...fallbackBase, mustRead: minFont, proportionList: [0.92, 0.80, 0.68, 0.56] });
      if (!layout) {
        layout = fitText(ctx, { ...fallbackBase, mustRead: 1, proportionList: [0.92, 0.80, 0.68, 0.56] });
      }
      if (!layout) {
        // Extreme geometry (zero-width box): place a minimal readable line.
        const size = Math.max(8, Math.min(40, Math.round(rectHeight * 0.2) || 12));
        layout = {
          fontSize: size,
          runs: [{ line: String(item.ru), baseline: rectCenter[1] + size * 0.35, left: rectCenter[0], right: rectCenter[0], x: rectCenter[0], anchor: 'middle' }],
          anchor: 'middle', x: rectCenter[0]
        };
      }
    }
    const fontSize = layout.fontSize;

    // Erase the original lettering. An enclosed flat balloon is filled with its
    // sampled paper colour through the whole contour: pixel masks left Chinese
    // strokes behind when the ink detector missed thin/anti-aliased glyphs.
    // Busy artwork, lettering blocks and free text with a prepared erase patch
    // use the pixel-level patch; tests/legacy cached pages fall back to shapes.
    const outline = 'M' + points.map(p => p.join(' ')).join('L') + 'Z';
    const solidBubble = Boolean(item.bubble && !item.bubble.letters && !item.bubble.flatTitle && !item.bubble.light);
    const skipPatch = solidBubble || flatTitle;
    if (patch && !skipPatch) {
      const image = svgEl('image', {
        href: patch.url, x: sx(patch.x), y: sy(patch.y), width: sx(patch.w), height: sy(patch.h),
        preserveAspectRatio: 'none'
      });
      if (typeof image.setAttributeNS === 'function') image.setAttributeNS(XLINK_NS, 'xlink:href', patch.url);
      layer.append(image);
    } else if (item.bubble) {
      if (letters) {
        const pad = fontSize * 0.09;
        for (const run of layout.runs) {
          layer.append(svgEl('rect', {
            x: run.left, y: run.baseline - fontSize * 0.92,
            width: Math.max(1, run.right - run.left), height: fontSize * 1.22,
            rx: pad, fill: background
          }));
        }
      }
      if (solidBubble) {
        layer.append(svgEl('path', { d: outline, fill: background }));
      } else if (flatTitle) {
        layer.append(svgEl('path', { d: outline, fill: background }));
      } else if (letters) {
        if (item.bubble.light || !ink || !Array.isArray(ink.runs) || ink.runs.length <= 1) {
          layer.append(svgEl('path', { d: outline, fill: background }));
        } else {
          const id = 'mt-ink-' + (++overlayClipCounter);
          const clip = svgEl('clipPath', { id });
          clip.append(svgEl('path', { d: outline }));
          const defs = svgEl('defs', {});
          defs.append(clip);
          layer.append(defs);
          const d = ink.runs.map(([x1, y1, x2, y2]) => {
            const left = Math.floor(sx(x1)) - 1, top = Math.floor(sy(y1)) - 1;
            return 'M' + left + ' ' + top + 'H' + (Math.ceil(sx(x2)) + 2) + 'V' + (Math.ceil(sy(y2)) + 2) + 'H' + left + 'Z';
          }).join('');
          layer.append(svgEl('path', { d, fill: background, 'clip-path': 'url(#' + id + ')' }));
        }
      } else if (ink && Array.isArray(ink.runs) && ink.runs.length) {
        const id = 'mt-ink-' + (++overlayClipCounter);
        const clip = svgEl('clipPath', { id });
        clip.append(svgEl('path', { d: outline }));
        const defs = svgEl('defs', {});
        defs.append(clip);
        layer.append(defs);
        const d = ink.runs.map(([x1, y1, x2, y2]) => {
          const left = Math.floor(sx(x1)) - 1, top = Math.floor(sy(y1)) - 1;
          return 'M' + left + ' ' + top + 'H' + (Math.ceil(sx(x2)) + 2) + 'V' + (Math.ceil(sy(y2)) + 2) + 'H' + left + 'Z';
        }).join('');
        layer.append(svgEl('path', { d, fill: background, 'clip-path': 'url(#' + id + ')' }));
      } else {
        layer.append(svgEl('path', { d: outline, fill: background }));
      }
    } else if (lines.length) {
      for (const line of lines) {
        const pad = Math.max(2, Math.max(sx(line.w), sy(line.h)) * 0.12 + Math.min(sx(line.w), sy(line.h)) * 0.16);
        layer.append(svgEl('rect', {
          x: Math.max(0, sx(line.x) - pad), y: Math.max(0, sy(line.y) - pad),
          width: sx(line.w) + pad * 2, height: sy(line.h) + pad * 2,
          rx: Math.min(pad, Math.max(2, sy(line.h) * 0.2)), fill: background
        }));
      }
      layer.append(svgEl('path', { d: outline, fill: 'none' }));
    } else {
      layer.append(svgEl('rect', {
        x: box.x, y: box.y, width: Math.max(1, box.w), height: Math.max(1, box.h),
        rx: Math.min(box.w, box.h) * 0.08, fill: background
      }));
      layer.append(svgEl('path', { d: outline, fill: 'none' }));
    }

    // Text color: original ink color when known, otherwise contrast with paper.
    const inkColor = item.inkColor && /^#[0-9a-f]{6}$/i.test(item.inkColor) ? item.inkColor : '';
    let color = item.bubble
      ? ((ink && ink.color) || inkColor || (isDarkColor(background) ? '#ffffff' : '#161616'))
      : (inkColor || (isDarkColor(background) ? '#ffffff' : '#161616'));
    let fill = color;
    if (flatTitle && palette[0] !== palette[1]) {
      const id = 'mt-fill-' + (++overlayClipCounter);
      const gradient = svgEl('linearGradient', { id, x1: '0%', y1: '0%', x2: '0%', y2: '100%' });
      gradient.append(svgEl('stop', { offset: '0%', 'stop-color': palette[0] }), svgEl('stop', { offset: '100%', 'stop-color': palette[1] }));
      const defs = svgEl('defs', {});
      defs.append(gradient);
      layer.append(defs);
      fill = 'url(#' + id + ')';
    }
    const halo = Boolean(item.halo) && !flatTitle;
    const haloColor = isDarkColor(color) ? '#ffffff' : '#111111';
    // Clip typeset bubble text to the balloon contour so a long Russian phrase
    // can never cross the outline into the artwork or a neighbouring bubble.
    let textHost = layer;
    if (item.bubble && !flatTitle) {
      const clipId = 'mt-text-' + (++overlayClipCounter);
      const clip = svgEl('clipPath', { id: clipId });
      clip.append(svgEl('path', { d: outline }));
      const defs = svgEl('defs', {});
      defs.append(clip);
      layer.append(defs);
      textHost = svgEl('g', { 'clip-path': 'url(#' + clipId + ')' });
    }
    for (const run of layout.runs) {
      const text = svgEl('text', {
        x: run.x, y: run.baseline, 'font-family': family, 'font-size': fontSize,
        'font-weight': finalStrong ? 700 : 500, 'font-style': italic ? 'italic' : 'normal',
        'text-anchor': run.anchor, fill, style: 'font:' + ctx.font + ';text-anchor:' + run.anchor + ';fill:' + fill
      });
      if (finalStretch !== 1) text.setAttribute('transform', 'translate(' + run.x + ' 0) scale(' + finalStretch + ' 1) translate(' + (-run.x) + ' 0)');
      if (halo) {
        text.setAttribute('stroke', haloColor);
        text.setAttribute('stroke-width', String(fontSize * 0.12));
        text.setAttribute('stroke-linejoin', 'round');
        text.setAttribute('paint-order', 'stroke fill');
      } else if (brush && finalStrong) {
        text.setAttribute('stroke', color);
        text.setAttribute('stroke-width', String(fontSize * 0.043));
        text.setAttribute('stroke-linejoin', 'round');
        text.setAttribute('paint-order', 'stroke fill');
      }
      text.textContent = run.line;
      textHost.append(text);
    }
    if (textHost !== layer) layer.append(textHost);
    occupied.push({ ...box, area });
    placed++;
  }
  if (!placed) return { placed: 0, unplaced, svg: null };
  mountOverlay(img, layer, page.source, Number(options.revision) || 0);
  return { placed, unplaced, svg: layer };
}
