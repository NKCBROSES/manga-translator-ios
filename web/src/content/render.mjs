// SVG overlay: erases recognized lettering and typesets the Russian text inside
// the detected speech-bubble contour. Layout heuristics are ported from the
// 0.10.0 renderer (reader.js paint()), adapted to native OCR blocks.

const SVG_NS = 'http://www.w3.org/2000/svg';
let overlayClipCounter = 0;
const overlayParents = new WeakMap();
const overlayRecords = new Map(); // img -> { source, layer, cleanup, position }

function svgEl(tag, attributes) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  return node;
}

function sourceCaps(text) {
  const letters = String(text || '').replace(/[^\p{L}]/gu, '');
  return letters.length >= 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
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
 * polygon. Returns { runs, fontSize } or null.
 */
function fitText(ctx, options) {
  const { phrase, points, center, boxWidth, blockHeight, mustRead, strong, italic, family, stretch, maxSizeFactor, proportionList, stepFactor } = options;
  const maxSize = Math.floor(Math.min(blockHeight * maxSizeFactor, boxWidth * 0.45, mustRead * 3));
  for (let size = maxSize; size >= mustRead; size--) {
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
      const runs = lines.map((line, i) => ({
        line,
        baseline: center[1] - total / 2 + ascent + i * step,
        half: metrics[i].width * stretch / 2 + size * 0.10
      }));
      const fits = runs.every(run => [-1, 0, 1].every(dx => [-ascent, descent].every(dy =>
        pointInPolygon(points, center[0] + dx * run.half, run.baseline + dy))));
      if (fits) return { runs, fontSize: size };
    }
  }
  return null;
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

function mountOverlay(img, layer, source) {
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
  parent.append(layer);
  layer.style.cssText = 'position:absolute;pointer-events:none;z-index:1;margin:0;padding:0;border:0;max-width:none;max-height:none;display:block;';
  let frame = 0;
  function position() {
    if (!img.isConnected || source !== (img.currentSrc || img.src) || !visible(img)) {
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
    source, layer, position,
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
function renderPageOverlay(page, items, options = {}) {
  const img = page.img;
  removeOverlay(img);
  const unitsY = Math.max(1, Math.round(1000 * page.height / page.width));
  const layer = svgEl('svg', {
    xmlns: SVG_NS, viewBox: '0 0 1000 ' + unitsY, width: 1000, height: unitsY,
    preserveAspectRatio: 'none', 'aria-label': 'Перевод страницы'
  });
  const ctx = document.createElement('canvas').getContext('2d');
  const unplaced = [];
  if (!ctx) return { placed: 0, unplaced: items.slice(), svg: null };
  const renderCfg = (typeof CONTENT_CONFIG !== 'undefined' && CONTENT_CONFIG && CONTENT_CONFIG.render) ? CONTENT_CONFIG.render : {};
  const minCssPx = Number(renderCfg.minCssPx) || 12;
  const sansFont = typeof renderCfg.sansFont === 'string' && renderCfg.sansFont ? renderCfg.sansFont : 'Trebuchet MS';
  const titleFont = typeof renderCfg.titleFont === 'string' && renderCfg.titleFont ? renderCfg.titleFont : 'Arial';
  const screen = (img.getBoundingClientRect && img.getBoundingClientRect().width) || Math.min(window.innerWidth || 390, 390);
  const mustRead = Math.ceil(minCssPx * 1000 / Math.max(120, screen));
  const occupied = [];
  let placed = 0;
  const sx = value => value * 1000;
  const sy = value => value * unitsY;
  for (const item of items) {
    if (!item.ru || !item.ru.trim()) continue;
    if (!item.bubble && !(item.flat && item.background)) { unplaced.push(item); continue; }
    let points, box, center, letters = 0, flatTitle = false, ink = null, background, palette, lines = [];
    if (item.bubble) {
      const b = item.bubble;
      points = b.polygon.map(([x, y]) => [sx(x), sy(y)]);
      box = { x: sx(b.bbox.x), y: sy(b.bbox.y), w: sx(b.bbox.w), h: sy(b.bbox.h) };
      ink = b.ink || null;
      letters = Number(b.letters) || 0;
      flatTitle = Boolean(b.flatTitle);
      background = /^#[0-9a-f]{6}$/i.test(b.background || '') ? b.background : '#ffffff';
      palette = Array.isArray(b.palette) && b.palette.length >= 2 ? b.palette : ['#281518', '#281518'];
      center = ink ? [sx(ink.center[0]), sy(ink.center[1])] : [box.x + box.w / 2, box.y + box.h / 2];
    } else {
      points = item.polygon.map(([x, y]) => [sx(x), sy(y)]);
      box = { x: sx(item.bbox.x), y: sy(item.bbox.y), w: sx(item.bbox.w), h: sy(item.bbox.h) };
      background = item.background;
      palette = ['#161616', '#161616'];
      lines = item.lines || [];
      center = [box.x + box.w / 2, box.y + box.h / 2];
    }
    const area = box.w * box.h;
    const collides = occupied.some(o => {
      const overlap = Math.max(0, Math.min(o.x + o.w, box.x + box.w) - Math.max(o.x, box.x)) *
        Math.max(0, Math.min(o.y + o.h, box.y + box.h) - Math.max(o.y, box.y));
      return overlap > 0.14 * Math.min(area, o.area);
    });
    if (collides) { unplaced.push(item); continue; }

    const blockHeight = letters ? box.h * 0.98
      : ink && ink.height ? Math.min(box.h * 0.85, Math.max(box.h * 0.78, sy(ink.height) * 1.2))
        : box.h * 0.85;
    const caps = sourceCaps(item.text || '');
    const style = item.style || 'normal';
    const strong = Boolean(letters || flatTitle || style === 'emphasis' || caps);
    const italic = Boolean((ink && ink.slanted) || style === 'thought' || style === 'whisper');
    const family = flatTitle ? titleFont : sansFont;
    const proportionList = letters ? [0.96] : [0.84, 0.72, 0.60, 0.48];

    let layout = fitText(ctx, {
      phrase: item.ru,
      points, center, boxWidth: box.w, blockHeight, mustRead, strong, italic, family,
      stretch: flatTitle ? 0.80 : 1,
      maxSizeFactor: (letters || flatTitle) ? 0.95 : 0.55,
      proportionList, stepFactor: 1.16
    });
    let phrase = item.ru, stretch = flatTitle ? 0.80 : 1;
    if (!layout) {
      // Compact pass: no forced upper case, tighter leading, slightly narrower glyphs.
      phrase = item.ru;
      stretch = 0.82;
      layout = fitText(ctx, {
        phrase, points, center, boxWidth: box.w, blockHeight, mustRead, strong: false, italic, family,
        stretch, maxSizeFactor: (letters || flatTitle) ? 0.95 : 0.55,
        proportionList: [0.92, 0.80, 0.68, 0.56], stepFactor: 1.06
      });
    }
    if (!layout) { unplaced.push(item); continue; }
    const fontSize = layout.fontSize;

    // Erase the original lettering.
    const outline = 'M' + points.map(p => p.join(' ')).join('L') + 'Z';
    if (item.bubble) {
      if (flatTitle) {
        layer.append(svgEl('path', { d: outline, fill: background }));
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
    } else {
      for (const line of lines) {
        const pad = Math.max(2, sy(line.h) * 0.16);
        layer.append(svgEl('rect', {
          x: Math.max(0, sx(line.x) - pad), y: Math.max(0, sy(line.y) - pad),
          width: sx(line.w) + pad * 2, height: sy(line.h) + pad * 2,
          rx: pad, fill: background
        }));
      }
      layer.append(svgEl('path', { d: outline, fill: 'none' }));
    }

    // Text color: original ink color when known, otherwise contrast with paper.
    let color = (ink && ink.color) || (isDarkColor(background) ? '#ffffff' : '#161616');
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
    for (const run of layout.runs) {
      const text = svgEl('text', {
        x: center[0], y: run.baseline, 'font-family': family, 'font-size': fontSize,
        'font-weight': strong ? 700 : 500, 'font-style': italic ? 'italic' : 'normal',
        'text-anchor': 'middle', fill, style: 'font:' + ctx.font + ';text-anchor:middle;fill:' + fill
      });
      if (stretch !== 1) text.setAttribute('transform', 'translate(' + center[0] + ' 0) scale(' + stretch + ' 1) translate(' + (-center[0]) + ' 0)');
      text.textContent = run.line;
      layer.append(text);
    }
    occupied.push({ ...box, area });
    placed++;
  }
  if (!placed) return { placed: 0, unplaced, svg: null };
  mountOverlay(img, layer, page.source);
  return { placed, unplaced, svg: layer };
}
