// Pure geometry tests for the content-script OCR pipeline (no DOM needed).

import test from 'node:test';
import assert from 'node:assert/strict';

import { planBands, mapBandLine, clusterFreeLines, joinLines, buildBlocks, dedupeBlocks, detectRegionsInPixels } from '../src/content/pages.mjs';
import { letteringBlocks } from '../src/content/lettering.mjs';
import { findBubbles, enclosedInk, pointInPolygon } from '../src/content/bubbles.mjs';
import { fitText, sourceCaps, sourceMetrics, brushLettering, renderPageOverlay } from '../src/content/render.mjs';
import { serializeMarkedParagraph, tokenizeMarkedText, stripMarkers, hasFormattingTokens } from '../src/content/markup.mjs';

test('long webtoon strips are split into overlapping bands', () => {
  const normal = planBands(800, 1200);
  assert.equal(normal.length, 1);
  assert.deepEqual(normal[0], { top: 0, bottom: 1200, from: 0, to: 1200 });
  const tall = planBands(800, 16000);
  assert.equal(tall.length, 7);
  assert.equal(tall[0].top, 0);
  assert.equal(tall[0].from, 0);
  assert.equal(tall[tall.length - 1].bottom, 16000);
  assert.equal(tall[tall.length - 1].to, 16000);
  for (let i = 0; i < tall.length; i++) {
    assert.ok(tall[i].from <= tall[i].top && tall[i].to >= tall[i].bottom);
    if (i > 0) {
      assert.equal(tall[i].top, tall[i - 1].bottom);
      assert.ok(tall[i].from < tall[i].top, 'band has overlap with the previous one');
    }
  }
});

test('OCR lines map to page coordinates and keep true pixel orientation', () => {
  const W = 800, H = 16000;
  const bands = planBands(W, H);
  const band = bands[0];
  const span = band.to - band.from;

  // Horizontal caption: 400 x 100 px on an 800 x 16000 strip.
  const horizontal = mapBandLine(band, {
    text: 'Hello', x: 0.2, y: (200 - band.from) / span, w: 400 / W, h: 100 / span, confidence: 0.9
  }, H, W);
  assert.ok(Math.abs(horizontal.y * H - 200) < 1e-6);
  assert.ok(Math.abs(horizontal.h * H - 100) < 1e-6);
  assert.equal(horizontal.vertical, false);

  // Vertical CJK column: 40 x 400 px. On a tall strip its normalized h is tiny,
  // yet in real pixels it is a vertical line.
  const vertical = mapBandLine(band, {
    text: '縦', x: 0.1, y: (300 - band.from) / span, w: 40 / W, h: 400 / span, confidence: 0.8
  }, H, W);
  assert.equal(vertical.vertical, true);

  // A line whose center lies outside this band's core is ignored (it belongs to the next band).
  const outside = mapBandLine(band, {
    text: 'x', x: 0.1, y: (band.bottom + 80 - band.from) / span - 10 / span, w: 0.1, h: 20 / span
  }, H, W);
  assert.equal(outside, null);
});

test('OCR lines are grouped into bubble blocks and free caption clusters', () => {
  const bubble = {
    polygon: [[0.1, 0.1], [0.6, 0.1], [0.6, 0.3], [0.1, 0.3]],
    bbox: { x: 0.1, y: 0.1, w: 0.5, h: 0.2 },
    background: '#ffffff',
    ink: { center: [0.35, 0.2], height: 0.07, runs: [[0.15, 0.15, 0.5, 0.2]] }
  };
  const jpBubble = {
    polygon: [[0.1, 0.4], [0.7, 0.4], [0.7, 0.6], [0.1, 0.6]],
    bbox: { x: 0.1, y: 0.4, w: 0.6, h: 0.2 },
    background: '#ffffff',
    ink: { center: [0.45, 0.5], height: 0.15, runs: [[0.2, 0.42, 0.6, 0.58]] }
  };
  const lines = [
    { text: 'I thought you had', x: 0.15, y: 0.13, w: 0.3, h: 0.03, vertical: false },
    { text: 'already gone.', x: 0.15, y: 0.18, w: 0.25, h: 0.03, vertical: false },
    { text: 'MEANWHILE, FAR AWAY', x: 0.2, y: 0.62, w: 0.5, h: 0.025, vertical: false },
    { text: 'in another place', x: 0.2, y: 0.65, w: 0.4, h: 0.025, vertical: false },
    { text: 'A lonely caption', x: 0.2, y: 0.9, w: 0.4, h: 0.025, vertical: false },
    // Vertical Japanese columns, right to left.
    { text: 'おはよう', x: 0.5, y: 0.42, w: 0.04, h: 0.2, vertical: true },
    { text: 'ございます', x: 0.44, y: 0.42, w: 0.04, h: 0.2, vertical: true }
  ];
  const blocks = buildBlocks(lines, [bubble, jpBubble]);
  assert.equal(blocks.length, 4);
  const english = blocks.find(block => block.bubble === bubble);
  assert.equal(english.text, 'I thought you had already gone.');
  assert.equal(english.vertical, false);
  const japanese = blocks.find(block => block.bubble === jpBubble);
  assert.equal(japanese.text, 'おはようございます');
  assert.equal(japanese.vertical, true);
  const free = blocks.filter(block => !block.bubble);
  assert.deepEqual(free.map(block => block.text), ['MEANWHILE, FAR AWAY in another place', 'A lonely caption']);
  assert.equal(free[0].lines.length, 2);
  // Free blocks without a flat background are flagged later by sampleBackground().
  assert.ok(free.every(block => block.textOnly === false && block.flat === false));

  const deduped = dedupeBlocks([...blocks, { ...english, bubble: { ...bubble } }]);
  assert.equal(deduped.length, 4);
});

test('line clustering respects gaps and column orientation', () => {
  const lines = [
    { text: 'one', x: 0.1, y: 0.10, w: 0.3, h: 0.03, vertical: false },
    { text: 'two', x: 0.1, y: 0.14, w: 0.25, h: 0.03, vertical: false },
    { text: 'far', x: 0.1, y: 0.50, w: 0.3, h: 0.03, vertical: false },
    { text: '縦一', x: 0.79, y: 0.10, w: 0.03, h: 0.20, vertical: true },
    { text: '縦二', x: 0.74, y: 0.10, w: 0.03, h: 0.20, vertical: true }
  ];
  const clusters = clusterFreeLines(lines);
  assert.equal(clusters.length, 3);
  const joined = clusters.map(cluster => joinLines(cluster, cluster[0].vertical)).sort();
  assert.deepEqual(joined, ['far', 'one two', '縦一縦二']);
});

function blackPixel(data, W, x, y) {
  const i = (y * W + x) * 4;
  data[i] = 20; data[i + 1] = 20; data[i + 2] = 20;
}

function syntheticBalloonPage(insideFill = null) {
  // 320x240 white page with a closed dark balloon outline and three rows of letter-like bars.
  const W = 320, H = 240;
  const data = new Uint8ClampedArray(W * H * 4).fill(255);
  const left = 70, right = 249, top = 70, bottom = 179;
  if (insideFill) {
    for (let y = top + 1; y < bottom; y++) for (let x = left + 1; x < right; x++) {
      const i = (y * W + x) * 4;
      data[i] = insideFill[0]; data[i + 1] = insideFill[1]; data[i + 2] = insideFill[2];
    }
  }
  for (let x = left; x <= right; x++) { blackPixel(data, W, x, top); blackPixel(data, W, x, bottom); }
  for (let y = top; y <= bottom; y++) { blackPixel(data, W, left, y); blackPixel(data, W, right, y); }
  for (let row = 0; row < 3; row++) {
    for (let letter = 0; letter < 6; letter++) {
      const x0 = 88 + letter * 18, y0 = 86 + row * 24;
      for (let y = y0; y < y0 + 16; y++) for (let x = x0; x < x0 + 10; x++) blackPixel(data, W, x, y);
    }
  }
  return { data, width: W, height: H };
}

function fakeCanvasContext() {
  return {
    font: '',
    measureText(text) {
      const match = /(\d+)px/.exec(this.font);
      const size = match ? Number(match[1]) : 10;
      return { width: String(text).length * size * 0.55, actualBoundingBoxAscent: size * 0.75, actualBoundingBoxDescent: size * 0.2 };
    }
  };
}

test('typesetting preserves original size, alignment and lettering style', () => {
  const ctx = fakeCanvasContext();
  const square = [[0, 0], [1000, 0], [1000, 1000], [0, 1000]];
  // The source lettering was 30 SVG units tall: the translation must not be
  // blown up to fill the whole balloon (old renderer started at ~165).
  const fitted = fitText(ctx, {
    phrase: 'Привет, мир!', points: square, center: [500, 500], anchorX: 500, align: 'center',
    boxWidth: 520, blockHeight: 420, mustRead: 20, startSize: 30, strong: true, italic: false,
    family: 'Trebuchet MS', stretch: 1, maxSizeFactor: 0.55, proportionList: [0.84, 0.72, 0.60, 0.48], stepFactor: 1.16
  });
  assert.ok(fitted);
  assert.ok(fitted.fontSize <= 30 && fitted.fontSize >= 20, 'font size stays close to the source size');
  assert.equal(fitted.anchor, 'middle');
  assert.ok(fitted.runs.every(run => run.left >= 0 && run.right <= 1000));
  // A longer translation shrinks to fit but remains inside the contour.
  const long = fitText(ctx, {
    phrase: 'Я думал, что ты уже давно ушёл и не вернёшься обратно.', points: square,
    center: [500, 500], anchorX: 500, align: 'center', boxWidth: 420, blockHeight: 80,
    mustRead: 20, startSize: 30, strong: false, italic: false, family: 'Trebuchet MS',
    stretch: 1, maxSizeFactor: 0.55, proportionList: [0.84, 0.72, 0.60, 0.48], stepFactor: 1.16
  });
  assert.ok(long && long.fontSize < fitted.fontSize);

  assert.equal(sourceCaps('WAIT FOR ME!'), true);
  assert.equal(sourceCaps('Wait for me!'), false);
  assert.equal(sourceCaps('OK'), false);
  assert.equal(brushLettering({ kind: 'speech', bubble: { ink: { slanted: true } } }), true);
  assert.equal(brushLettering({ kind: 'caption', ink: { slanted: true } }), false);
  assert.equal(brushLettering({ kind: 'speech', ink: { slanted: false } }), false);

  const left = sourceMetrics({ lines: [
    { x: 0.1, y: 0.1, w: 0.5, h: 0.02 }, { x: 0.1, y: 0.13, w: 0.3, h: 0.024 }
  ] });
  assert.equal(left.align, 'left');
  assert.equal(left.medianLineH, 0.022);
  const right = sourceMetrics({ lines: [
    { x: 0.2, y: 0.1, w: 0.3, h: 0.02 }, { x: 0.1, y: 0.13, w: 0.4, h: 0.02 }
  ] });
  assert.equal(right.align, 'right');
  const centered = sourceMetrics({ lines: [
    { x: 0.2, y: 0.1, w: 0.6, h: 0.02 }, { x: 0.3, y: 0.13, w: 0.4, h: 0.02 }
  ] });
  assert.equal(centered.align, 'center');
  const freeLeftAlign = fitText(ctx, {
    phrase: 'Он посмотрел на небо и улыбнулся.', points: square, center: [500, 500], anchorX: 100,
    align: 'left', boxWidth: 600, blockHeight: 300, mustRead: 20, startSize: 32, strong: false,
    italic: false, family: 'Trebuchet MS', stretch: 1, maxSizeFactor: 0.55, proportionList: [0.84, 0.72, 0.60], stepFactor: 1.16
  });
  assert.ok(freeLeftAlign);
  assert.equal(freeLeftAlign.anchor, 'start');
  assert.ok(freeLeftAlign.runs.every(run => Math.abs(run.left - 100) < 1e-6), 'left-aligned caption keeps its left edge');
  const freeRightAlign = fitText(ctx, {
    phrase: 'Конец главы.', points: square, center: [500, 500], anchorX: 1000,
    align: 'right', boxWidth: 600, blockHeight: 300, mustRead: 20, startSize: 30, strong: false,
    italic: false, family: 'Trebuchet MS', stretch: 1, maxSizeFactor: 0.55, proportionList: [0.84, 0.72, 0.60], stepFactor: 1.16
  });
  assert.ok(freeRightAlign, 'right-aligned caption positioned on the box edge still fits');
  assert.equal(freeRightAlign.anchor, 'end');
  assert.ok(freeRightAlign.runs.every(run => Math.abs(run.right - 1000) < 1e-6));
});

function fakeTextNode(value) {
  return { nodeType: 3, nodeValue: value };
}

function fakeElement(tag, attrs, children) {
  const node = {
    nodeType: 1, tagName: tag.toUpperCase(),
    attributes: (attrs || []).map(([name, value]) => ({ name, value })),
    childNodes: children || []
  };
  Object.defineProperty(node, 'textContent', {
    get() {
      return node.childNodes.map(child => child.nodeType === 3 ? child.nodeValue : child.textContent).join('');
    }
  });
  return node;
}

test('novel inline formatting survives translation via markers', () => {
  const paragraph = fakeElement('p', [], [
    fakeTextNode('I '),
    fakeElement('em', [], [fakeTextNode('thought')]),
    fakeTextNode(' you had '),
    fakeElement('strong', [], [fakeTextNode('already gone')]),
    fakeTextNode('. '),
    fakeElement('a', [['href', '/x'], ['id', 'dup'], ['class', 'lnk']], [fakeTextNode('Look')]),
    fakeTextNode(' '),
    fakeElement('span', [], [fakeTextNode('plain')]),
    fakeTextNode(' '),
    fakeElement('span', [['style', 'color:red']], [fakeTextNode('red')]),
    fakeElement('br', [], []),
    fakeTextNode('Next   line')
  ]);
  const marked = serializeMarkedParagraph(paragraph);
  assert.equal(marked.hasMarkup, true);
  assert.equal(marked.text,
    'I ⟦1⟧thought⟦/1⟧ you had ⟦2⟧already gone⟦/2⟧. ⟦3⟧Look⟦/3⟧ plain ⟦4⟧red⟦/4⟧⟦br⟧Next line');
  assert.deepEqual(marked.blueprint['1'], { tag: 'em', attrs: [] });
  assert.deepEqual(marked.blueprint['3'], { tag: 'a', attrs: [['href', '/x'], ['class', 'lnk']] });
  assert.equal(marked.blueprint['4'].attrs[0][1], 'color:red');
  assert.equal(marked.blueprint['5'], undefined, 'unstyled span is not wrapped in markers');

  const translated = 'Я ⟦1⟧думал⟦/1⟧, что ты ⟦2⟧уже ушёл⟦/2⟧. ⟦3⟧Смотри⟦/3⟧ обычно ⟦4⟧красный⟦/4⟧⟦br⟧Дальше ⟦/9⟧строка';
  const tokens = tokenizeMarkedText(translated);
  assert.equal(hasFormattingTokens(tokens), true);
  assert.deepEqual(tokens.map(token => token.type + (token.id ? ':' + token.id : '')), [
    'text', 'open:1', 'text', 'close:1', 'text', 'open:2', 'text', 'close:2', 'text',
    'open:3', 'text', 'close:3', 'text', 'open:4', 'text', 'close:4', 'br', 'text', 'close:9', 'text'
  ]);
  assert.equal(stripMarkers(translated), 'Я думал, что ты уже ушёл. Смотри обычно красныйДальше строка');
  assert.equal(hasFormattingTokens(tokenizeMarkedText('Обычный перевод без разметки.')), false);

  const plain = serializeMarkedParagraph(fakeElement('p', [], [fakeTextNode('  Just text.  ')]));
  assert.equal(plain.hasMarkup, false);
  assert.equal(plain.text, 'Just text.');
  assert.equal(stripMarkers('⟦1⟧битый маркер'), 'битый маркер');
});

function fakeSvgNode(tag) {
  const attrs = new Map();
  const node = {
    tagName: tag, attributes: attrs, children: [], style: {}, parentNode: null,
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    append(...nodes) { for (const child of nodes) { if (!child) continue; child.parentNode = node; node.children.push(child); } },
    remove() { if (node.parentNode) { const i = node.parentNode.children.indexOf(node); if (i >= 0) node.parentNode.children.splice(i, 1); } },
    set textContent(value) { node._text = String(value); },
    get textContent() { return node._text || ''; }
  };
  return node;
}

function collectSvg(node, tag, out = []) {
  if (node.tagName === tag) out.push(node);
  for (const child of node.children || []) collectSvg(child, tag, out);
  return out;
}

test('cream/off-white balloons are detected as bubbles with their real fill colour', () => {
  const pixels = syntheticBalloonPage([243, 234, 223]); // #f3eadf
  const bubbles = findBubbles(pixels);
  assert.ok(bubbles.length >= 1, 'off-white balloon is found');
  const bubble = bubbles[0];
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(bubble.background || '');
  assert.ok(match, 'bubble background is sampled: ' + bubble.background);
  const rgb = [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)];
  assert.ok(Math.abs(rgb[0] - 243) <= 6 && Math.abs(rgb[1] - 234) <= 6 && Math.abs(rgb[2] - 223) <= 6,
    'sampled fill matches the cream balloon: ' + bubble.background);
  const ink = enclosedInk(pixels, bubble);
  assert.ok(ink && ink.runs.length > 0, 'lettering inside the cream balloon is masked pixel-precisely');

  // With both detectors firing, the real enclosed balloon (contour, pixel mask,
  // fill colour) must replace the bare lettering rows inside it.
  const regions = detectRegionsInPixels(pixels);
  const chosen = regions.find(region => pointInPolygon(region.polygon, region.ink.center[0], region.ink.center[1]));
  assert.ok(chosen, 'a region was detected for the balloon text');
  assert.equal(chosen.letters, undefined, 'enclosed balloon wins over letteringBlocks rows');
  assert.equal(typeof chosen.ink.slanted, 'boolean', 'enclosed ink mask carries style info');
  assert.match(chosen.background, /^#[0-9a-f]{6}$/i);
});

test('page overlay renders bubbles, brush lettering and free captions in the original style', async () => {
  const parent = fakeSvgNode('div');
  parent.style = {};
  parent.offsetWidth = 350; parent.offsetHeight = 567;
  parent.clientLeft = 0; parent.clientTop = 0; parent.scrollLeft = 0; parent.scrollTop = 0;
  parent.getBoundingClientRect = () => ({ left: 0, top: 0, width: 350, height: 567 });
  parent.addEventListener = () => {};
  parent.removeEventListener = () => {};
  const ctx = fakeCanvasContext();
  const previous = {
    document: globalThis.document, window: globalThis.window, getComputedStyle: globalThis.getComputedStyle,
    ResizeObserver: globalThis.ResizeObserver, requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame, visible: globalThis.visible,
    CONTENT_CONFIG: globalThis.CONTENT_CONFIG, FontFace: globalThis.FontFace, atob: globalThis.atob
  };
  try {
    globalThis.document = {
      fonts: { add() {} },
      createElement(tag) {
        if (tag === 'canvas') return { width: 0, height: 0, getContext: () => ctx };
        return fakeSvgNode(String(tag));
      },
      createElementNS(ns, tag) { return fakeSvgNode(String(tag)); }
    };
    globalThis.window = { innerWidth: 390, addEventListener() {}, removeEventListener() {} };
    globalThis.getComputedStyle = () => ({
      display: 'block', position: 'static', borderLeftWidth: '0', borderTopWidth: '0',
      borderRightWidth: '0', borderBottomWidth: '0', paddingLeft: '0', paddingTop: '0',
      paddingRight: '0', paddingBottom: '0', objectFit: 'fill', objectPosition: '50% 50%'
    });
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    globalThis.requestAnimationFrame = fn => { fn(); return 1; };
    globalThis.cancelAnimationFrame = () => {};
    globalThis.visible = () => true;
    globalThis.CONTENT_CONFIG = { render: { minCssPx: 12, sansFont: 'Trebuchet MS', titleFont: 'Arial' } };
    globalThis.atob = () => 'AAAA';
    globalThis.FontFace = class { constructor() {} load() { return Promise.resolve(this); } };

    const img = {
      naturalWidth: 900, naturalHeight: 1457, complete: true, isConnected: true,
      currentSrc: 'https://example.org/page.jpg', src: 'https://example.org/page.jpg',
      parentElement: parent, style: {},
      closest: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 350, height: 567 })
    };
    const items = [
      {
        text: 'WAIT FOR ME!', ru: 'Жди меня!', kind: 'speech',
        lines: [{ x: 0.15, y: 0.15, w: 0.3, h: 0.025 }, { x: 0.17, y: 0.19, w: 0.26, h: 0.025 }],
        bubble: {
          polygon: [[0.1, 0.1], [0.5, 0.1], [0.5, 0.3], [0.1, 0.3]],
          bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.2 }, background: '#ffffff',
          ink: { center: [0.3, 0.2], height: 0.05, runs: [[0.15, 0.15, 0.45, 0.13]], slanted: false }
        }
      },
      {
        text: 'I thought so...', ru: 'Я так думал...', kind: 'speech',
        lines: [{ x: 0.58, y: 0.14, w: 0.28, h: 0.02 }],
        bubble: {
          polygon: [[0.55, 0.1], [0.9, 0.1], [0.9, 0.26], [0.55, 0.26]],
          bbox: { x: 0.55, y: 0.1, w: 0.35, h: 0.16 }, background: '#ffffff',
          ink: { center: [0.72, 0.18], height: 0.03, runs: [[0.58, 0.14, 0.86, 0.17]], slanted: true }
        }
      },
      {
        text: 'MEANWHILE...', ru: 'Тем временем...', kind: 'caption', flat: true,
        polygon: [[0.1, 0.6], [0.6, 0.6], [0.6, 0.65], [0.1, 0.65]],
        bbox: { x: 0.1, y: 0.6, w: 0.5, h: 0.05 }, background: '#f5f5f5', inkColor: '#b22222',
        lines: [{ x: 0.12, y: 0.61, w: 0.4, h: 0.025 }, { x: 0.12, y: 0.64, w: 0.3, h: 0.025 }]
      },
      {
        text: 'BANG', ru: 'БАХ!', kind: 'speech',
        bubble: {
          polygon: [[0.55, 0.6], [0.9, 0.6], [0.9, 0.75], [0.55, 0.75]],
          bbox: { x: 0.55, y: 0.6, w: 0.35, h: 0.15 }, background: '#241e1b', light: true, letters: 24,
          ink: { center: [0.72, 0.67], height: 0.1, runs: [[0.6, 0.62, 0.85, 0.72]], slanted: false }
        }
      },
      {
        text: 'HIDDEN', ru: 'Скрытый текст', kind: 'speech', flat: false, halo: true, inkColor: '#ffffff',
        polygon: [[0.1, 0.8], [0.6, 0.8], [0.6, 0.9], [0.1, 0.9]],
        bbox: { x: 0.1, y: 0.8, w: 0.5, h: 0.1 },
        erasePatch: { url: 'data:image/png;base64,iVBORw0KGgo=', x: 0.08, y: 0.78, w: 0.54, h: 0.14 }
      },
      {
        text: 'LONG', ru: 'Очень длинная фраза, которая не помещается в крошечный контур облачка.', kind: 'speech', flat: false, halo: true,
        polygon: [[0.3, 0.35], [0.32, 0.35], [0.32, 0.37], [0.3, 0.37]],
        bbox: { x: 0.3, y: 0.35, w: 0.02, h: 0.02 },
        lines: [{ x: 0.3, y: 0.35, w: 0.02, h: 0.02 }],
        erasePatch: { url: 'data:image/png;base64,iVBORw0KGgo=', x: 0.28, y: 0.33, w: 0.3, h: 0.2 }
      }
    ];
    const result = await renderPageOverlay({ img, source: img.currentSrc, index: 0, width: 900, height: 1457 }, items, { sfx: false });
    assert.equal(result.placed, 6, 'all six blocks are typeset (including a poorly detected small block); unplaced: ' + JSON.stringify((result.unplaced || []).map(item => item.ru)));
    assert.deepEqual(result.unplaced, []);
    assert.ok(result.svg && result.svg.parentNode === parent, 'overlay is mounted on the page');
    const patchImage = collectSvg(result.svg, 'image')[0];
    assert.ok(patchImage, 'prepared background patch is drawn over the original lettering');
    assert.equal(patchImage.getAttribute('href'), 'data:image/png;base64,iVBORw0KGgo=');
    const haloText = collectSvg(result.svg, 'text').find(node =>
      node.getAttribute('fill') === '#ffffff' && node.getAttribute('stroke') === '#111111');
    assert.ok(haloText, 'text over busy art gets a contrasting outline instead of a solid box');
    assert.equal(haloText.getAttribute('paint-order'), 'stroke fill');

    const texts = collectSvg(result.svg, 'text');
    assert.ok(texts.length >= 4);
    const first = texts.find(node => node.getAttribute('font-family') === 'Trebuchet MS');
    assert.ok(first, 'normal speech uses the sans font');
    assert.equal(texts.filter(node => node.getAttribute('font-family') === 'MT Caveat').length >= 1, true, 'slanted speech uses the embedded brush font');
    const brush = texts.find(node => node.getAttribute('font-family') === 'MT Caveat');
    assert.equal(brush.getAttribute('stroke'), '#161616');
    assert.match(brush.getAttribute('paint-order'), /stroke/);
    const caption = texts.find(node => node.getAttribute('fill') === '#b22222');
    assert.ok(caption, 'free caption keeps its original ink colour');
    assert.equal(caption.getAttribute('text-anchor'), 'start', 'left-aligned caption stays left-aligned');
    const bubbleFill = collectSvg(result.svg, 'path').find(node =>
      node.getAttribute('fill') === '#ffffff' && /^M/.test(node.getAttribute('d') || ''));
    assert.ok(bubbleFill, 'whole flat balloon contour is filled with its paper colour so every original glyph is erased');
    const rects = collectSvg(result.svg, 'rect');
    assert.ok(rects.some(rect => rect.getAttribute('fill') === '#f5f5f5'), 'free caption background is erased with the sampled paper colour');
    assert.ok(rects.some(rect => rect.getAttribute('fill') === '#241e1b'), 'lettering blocks are masked with their own background');
    assert.ok(texts.some(node => /[А-ЯЁ]{2,}/.test(node.textContent)), 'translated caps stay uppercase');
    const fallbackText = texts.find(node => /Очень длинная/.test(node.textContent));
    assert.ok(fallbackText, 'fallback block with an impossible polygon is still typeset');
    assert.ok(Number(fallbackText.getAttribute('font-size')) >= 10, 'fallback text stays readable instead of shrinking to a 2-3 px dash');
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  }
});

test('detector port still finds a synthetic white balloon with dark lettering', () => {
  const pixels = syntheticBalloonPage();
  const blocks = letteringBlocks(pixels);
  assert.ok(blocks.length >= 1, 'lettering blocks detected');
  const block = blocks[0];
  assert.ok(block.ink.runs.length >= 3, 'ink runs cover the text rows');
  assert.equal(pointInPolygon(block.polygon, block.ink.center[0], block.ink.center[1]), true);
  const bubbles = findBubbles(pixels);
  assert.ok(Array.isArray(bubbles));
  if (bubbles.length) {
    const ink = enclosedInk(pixels, bubbles[0]);
    assert.ok(ink && ink.runs.length > 0);
  }
});

function paintRect(data, W, x1, y1, x2, y2, color) {
  for (let y = y1; y <= y2; y++) for (let x = x1; x <= x2; x++) {
    const i = (y * W + x) * 4;
    data[i] = color[0]; data[i + 1] = color[1]; data[i + 2] = color[2]; data[i + 3] = 255;
  }
}

test('balloon detector accepts wide and top-clipped balloons instead of leaving them to fallback masks', () => {
  // Wide flat balloon (81% of the page width, taller than half its width):
  // both were rejected by the old 62%-width / 50%-width-height cutoffs.
  const W = 320, H = 240;
  const dark = [28, 32, 46], white = [255, 255, 255], ink = [18, 18, 18];
  const wide = new Uint8ClampedArray(W * H * 4);
  paintRect(wide, W, 0, 0, W - 1, H - 1, dark);
  paintRect(wide, W, 28, 52, 294, 188, ink);
  paintRect(wide, W, 31, 55, 291, 185, white);
  for (const row of [78, 108, 138]) paintRect(wide, W, 76, row, 244, row + 15, ink);
  const wideBubbles = findBubbles({ data: wide, width: W, height: H });
  assert.ok(wideBubbles.length >= 1, 'wide balloon is detected as an enclosed bubble');
  assert.ok(wideBubbles.some(bubble => bubble.left > 20 && bubble.right < 300 && bubble.right - bubble.left > W * 0.65));

  // Balloon clipped by the top panel edge (common in vertical manhua pages).
  const clipped = new Uint8ClampedArray(W * H * 4);
  paintRect(clipped, W, 0, 0, W - 1, H - 1, dark);
  paintRect(clipped, W, 86, -1, 234, 128, ink);
  paintRect(clipped, W, 89, 0, 231, 125, white);
  for (const row of [34, 62, 90]) paintRect(clipped, W, 118, row, 202, row + 14, ink);
  const clippedBubbles = findBubbles({ data: clipped, width: W, height: H });
  assert.ok(clippedBubbles.length >= 1, 'top-edge-clipped balloon is detected');
  assert.ok(clippedBubbles.some(bubble => bubble.top <= 2));
});
