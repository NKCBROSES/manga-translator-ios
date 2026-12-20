// Background erasing patches: remove only the original lettering pixels and
// restore them from immediately neighbouring pixels. Unlike the first version
// (which masked whole text lines and smeared a large rectangle of artwork),
// non-bubble blocks are refined with a pixel-contrast mask inside their line
// boxes, so art/paper between letters, rows and outlines stays untouched.

function maskRects(block) {
  const rects = [];
  if (block.bubble) {
    const b = block.bubble;
    if (b.flatTitle) {
      rects.push([b.bbox.x, b.bbox.y, b.bbox.x + b.bbox.w, b.bbox.y + b.bbox.h]);
    } else if (b.ink && Array.isArray(b.ink.runs)) {
      for (const r of b.ink.runs) rects.push(r);
    }
    // OCR line boxes are always included too: detector rows can be partial
    // (e.g. glow/outline splits a line), and the whole phrase must be erased.
    if (Array.isArray(block.lines)) {
      for (const line of block.lines) {
        const pad = Math.max(0.004, (line.h || 0) * 0.40);
        rects.push([line.x - pad, line.y - pad, line.x + line.w + pad, line.y + line.h + pad]);
      }
    }
  } else if (Array.isArray(block.lines) && block.lines.length) {
    // Include the white glow/outline around lettering: otherwise white outline
    // pixels stay unmasked and become the fill source for masked black glyphs,
    // leaving grey/white rectangles instead of clean background.
    for (const line of block.lines) {
      const pad = Math.max(0.004, (line.h || 0) * 0.40);
      rects.push([line.x - pad, line.y - pad, line.x + line.w + pad, line.y + line.h + pad]);
    }
  }
  if (!rects.length) {
    const bb = block.bbox;
    rects.push([bb.x, bb.y, bb.x + bb.w, bb.y + bb.h]);
  }
  return rects;
}

/** Nearest-unmasked-pixel interpolation in 4 directions (inverse-square distance). */
function directionalBlend(orig, unknown, pw, ph, scratch) {
  const n = pw * ph;
  const accR = scratch.r, accG = scratch.g, accB = scratch.b, accW = scratch.w;
  accR.fill(0, 0, n); accG.fill(0, 0, n); accB.fill(0, 0, n); accW.fill(0, 0, n);
  const add = (idx, src, dist) => {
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
      if (!unknown[i]) { last = i; dist = 0; }
      else if (last >= 0) add(i, last, ++dist);
    }
    last = -1; dist = 0;
    for (let y = ph - 1; y >= 0; y--) {
      const i = y * pw + x;
      if (!unknown[i]) { last = i; dist = 0; }
      else if (last >= 0) add(i, last, ++dist);
    }
  }
  for (let y = 0; y < ph; y++) {
    let last = -1, dist = 0;
    for (let x = 0; x < pw; x++) {
      const i = y * pw + x;
      if (!unknown[i]) { last = i; dist = 0; }
      else if (last >= 0) add(i, last, ++dist);
    }
    last = -1; dist = 0;
    for (let x = pw - 1; x >= 0; x--) {
      const i = y * pw + x;
      if (!unknown[i]) { last = i; dist = 0; }
      else if (last >= 0) add(i, last, ++dist);
    }
  }
  return { accR, accG, accB, accW };
}

export function attachErasePatches(sourceEl, W, H, blocks) {
  const PATCH_MAX = 180;
  const maxN = PATCH_MAX * PATCH_MAX + 16;
  const scratch = {
    r: new Float32Array(maxN), g: new Float32Array(maxN),
    b: new Float32Array(maxN), w: new Float32Array(maxN)
  };
  const toHex = (r, g, b) => '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
  const lumOf = (r, g, b) => (r * 299 + g * 587 + b * 114) / 1000;
  for (const block of blocks) {
    try {
      const b = block.bubble;
      const enclosedBubble = Boolean(b && b.ink && !b.letters && !b.flatTitle && Array.isArray(b.ink.runs) && b.ink.runs.length);
      const rects = enclosedBubble ? b.ink.runs : maskRects(block);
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
      const n = pw * ph;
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

      const toPatchX = value => (value * W - rx1) / fullW * pw;
      const toPatchY = value => (value * H - ry1) / fullH * ph;
      const fillRects = (target, expand) => {
        for (const [mx1, my1, mx2, my2] of rects) {
          if (![mx1, my1, mx2, my2].every(Number.isFinite) || mx2 <= mx1 || my2 <= my1) continue;
          const ax = Math.max(0, Math.floor(toPatchX(mx1)) - expand);
          const bx = Math.min(pw - 1, Math.ceil(toPatchX(mx2)) + expand);
          const ay = Math.max(0, Math.floor(toPatchY(my1)) - expand);
          const by = Math.min(ph - 1, Math.ceil(toPatchY(my2)) + expand);
          for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) target[y * pw + x] = 1;
        }
      };

      let mask;
      if (enclosedBubble) {
        // True enclosed balloon: its ink runs are already pixel-precise glyph
        // silhouettes. Dilate by 2 patch pixels to remove anti-aliased edges
        // without ever touching OCR line boxes (which may be wider than the
        // balloon and would cut white smears into its outline).
        mask = new Uint8Array(n);
        fillRects(mask, 2);
      } else {
        // Candidate text boxes (runs + full OCR lines), then keep only pixels
        // that really contrast with the background predicted from outside them.
        // Do not expand the OCR line box here: at low patch resolution even
        // 2-3 patch pixels reach the balloon outline/dark artwork beside the
        // text, and those boundary pixels got masked as if they were glyphs
        // (dark smudges on white balloons). Anti-aliased glyph edges are covered
        // by the weak-pixel growth and one-pixel safety pass below.
        const candidate = new Uint8Array(n);
        fillRects(candidate, 0);
        const pred = directionalBlend(orig, candidate, pw, ph, scratch);
        const diffs = new Float32Array(n);
        let maxDiff = 0;
        for (let i = 0; i < n; i++) {
          if (!candidate[i]) continue;
          const w = pred.accW[i];
          if (w <= 0) continue;
          const r = orig[i * 4], g = orig[i * 4 + 1], b = orig[i * 4 + 2];
          const d = Math.max(
            Math.abs(r - pred.accR[i] / w),
            Math.abs(g - pred.accG[i] / w),
            Math.abs(b - pred.accB[i] / w)
          );
          diffs[i] = d;
          if (d > maxDiff) maxDiff = d;
        }
        const strongThr = Math.max(32, Math.min(60, maxDiff * 0.33));
        const weakThr = Math.max(12, Math.min(26, maxDiff * 0.09));
        const strong = new Uint8Array(n);
        let strongCount = 0;
        for (let i = 0; i < n; i++) {
          if (candidate[i] && diffs[i] >= strongThr) { strong[i] = 1; strongCount++; }
        }
        if (strongCount < 4) {
          // Very low contrast / unusual lettering: erase the whole line boxes
          // rather than leave the original phrase overlapping the translation.
          mask = candidate;
        } else {
        const weak = new Uint8Array(n);
        for (let i = 0; i < n; i++) if (candidate[i] && diffs[i] >= weakThr) weak[i] = 1;
        mask = strong;
        // Grow through weak outline/glow/anti-alias pixels until the whole
        // connected halo is included. A fixed 3-pass limit left the outer
        // white outline of Chinese glyphs visible as ghost blocks.
        for (let pass = 0; pass < 18; pass++) {
          const before = mask.slice();
          let changed = false;
          for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
            const i = y * pw + x;
            if (!before[i]) continue;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
              if (!dx && !dy) continue;
              const nx = x + dx, ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= pw || ny >= ph) continue;
              const ni = ny * pw + nx;
              if (weak[ni] && !mask[ni]) { mask[ni] = 1; changed = true; }
            }
          }
          if (!changed) break;
        }
          // One extra pixel of safety around every glyph so the ring used as
          // fill source contains only clean background, never grey text edges.
          const before = mask.slice();
          for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
            const i = y * pw + x;
            if (!before[i]) continue;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx, ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= pw || ny >= ph) continue;
              mask[ny * pw + nx] = 1;
            }
          }
        }
      }

      const masked = [];
      for (let i = 0; i < n; i++) if (mask[i]) masked.push(i);
      if (!masked.length) continue;
      // Ring of untouched original pixels around the mask: colour reference and
      // seamless edge when the transparent PNG is scaled back onto the page.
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
      // Estimate the actual letter colour, not the average of letters + glow.
      // On light/medium backgrounds that is the dark core of glyphs; a white
      // outline around black text must not turn the Russian text grey.
      let inkW = 0, inkR = 0, inkG = 0, inkB = 0;
      let coreW = 0, coreR = 0, coreG = 0, coreB = 0;
      for (const i of masked) {
        const r = orig[i * 4], g = orig[i * 4 + 1], b = orig[i * 4 + 2];
        const dist = Math.max(Math.abs(r - bg[0]), Math.abs(g - bg[1]), Math.abs(b - bg[2]));
        if (dist < 50) continue;
        const w = dist * dist;
        inkR += r * w; inkG += g * w; inkB += b * w; inkW += w;
        const l = lumOf(r, g, b);
        const isCore = bgLum >= 120 ? l < Math.min(150, bgLum - 40) : l > Math.max(110, bgLum + 45);
        if (isCore) { coreR += r; coreG += g; coreB += b; coreW++; }
      }
      let ink;
      if (coreW >= Math.max(3, masked.length * 0.02)) {
        ink = [coreR / coreW, coreG / coreW, coreB / coreW];
      } else {
        ink = inkW > 0 ? [inkR / inkW, inkG / inkW, inkB / inkW] : (bgLum > 128 ? [22, 22, 22] : [255, 255, 255]);
      }
      let inkLum = lumOf(ink[0], ink[1], ink[2]);
      if (Math.abs(inkLum - bgLum) < 55) {
        ink = bgLum > 128 ? [22, 22, 22] : [255, 255, 255];
        inkLum = lumOf(ink[0], ink[1], ink[2]);
      }
      // Restore masked glyph pixels from the nearest untouched pixels around
      // them (often 1-3 px away), so the surrounding art/texture is preserved.
      const fill = directionalBlend(orig, mask, pw, ph, scratch);
      const outCanvas = document.createElement('canvas');
      outCanvas.width = pw; outCanvas.height = ph;
      const octx = outCanvas.getContext('2d');
      if (!octx) continue;
      const outImage = octx.createImageData(pw, ph);
      const out = outImage.data;
      for (let i = 0; i < n; i++) {
        const p = i * 4;
        if (mask[i]) {
          const w = fill.accW[i];
          if (w > 0) {
            out[p] = Math.round(fill.accR[i] / w);
            out[p + 1] = Math.round(fill.accG[i] / w);
            out[p + 2] = Math.round(fill.accB[i] / w);
          } else {
            out[p] = Math.round(ink[0]); out[p + 1] = Math.round(ink[1]); out[p + 2] = Math.round(ink[2]);
          }
          out[p + 3] = 255;
        }
        // Ring pixels stay transparent: the untouched original image already
        // shows through there. Drawing them opaque duplicated high-contrast
        // edges (dark artwork next to a white balloon) as smudges after scaling.
      }
      octx.putImageData(outImage, 0, 0);
      const url = outCanvas.toDataURL('image/png');
      outCanvas.width = outCanvas.height = 1;
      block.erasePatch = { url, x: rx1 / W, y: ry1 / H, w: fullW / W, h: fullH / H };
      const inkHex = toHex(ink[0], ink[1], ink[2]);
      const bgHex = toHex(bg[0], bg[1], bg[2]);
      if (block.bubble) {
        // Keep the real paper fill sampled by the balloon detector; the ring
        // average around anti-aliased glyphs is slightly darker (e.g. #f0f0f0
        // instead of #ffffff) and made the whole erased balloon visibly grey.
        const sampled = /^#[0-9a-f]{6}$/i.test(block.bubble.background || '');
        if (!sampled || block.bubble.letters || block.bubble.flatTitle) block.bubble.background = bgHex;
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
