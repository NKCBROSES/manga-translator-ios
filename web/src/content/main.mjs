// Content script: floating button, in-page menu, chapter job orchestration.
// Talks to background.js through runtime messages.

import { serializeMarkedParagraph, tokenizeMarkedText, stripMarkers, hasFormattingTokens } from './markup.mjs';

let settings = { sourceLanguage: 'auto', sfx: false };
let shadow = null;
let button = null;
let menu = null;
let pageMode = null;
let busy = false;
let currentAbort = null;
let unplacedItems = [];              // [{ ru, source, kind, page }]
let novelRecords = [];               // [{ el, original, id }]
let autoFollow = false;              // continue translating pages loaded while scrolling
let followTimer = 0;
let lastChapterHref = '';
const diagStart = performance.now();
const diagLines = [];
let positionPrefs = { side: 'right', y: 0.62 };
let drag = null;
let pressTimer = 0;
let messageTimer = 0;
let noteTimer = 0;
let tapCount = 0;
let tapTimer = 0;
let detectTimer = 0;
let profileRequestedKey = '';
let siteRecords = [];
let siteSeenNodes = new WeakSet();
let siteAppliedValues = new WeakMap();
let siteSeenAttrs = new WeakMap();
let siteAppliedAttrValues = new WeakMap();
let siteRunning = false;
let siteAutoStarting = false;
let siteAutoCooldownUntil = 0;
const siteTranslationCache = new Map();
let siteProbeCache = { at: 0, href: '', value: false };
const SITE_AUTO_KEY = 'mt-site-auto';
const SITE_CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

function ui(id) {
  return shadow ? shadow.getElementById(id) : null;
}

function traceDiag(text) {
  const line = '+' + ((performance.now() - diagStart) / 1000).toFixed(1) + ' с  ' + text;
  diagLines.push(line);
  if (diagLines.length > 80) diagLines.splice(5, 1);
  const box = ui('mt-diag-text');
  if (box) box.textContent = diagLines.join('\n');
}

function sendMessage(message, timeoutMs = 60_000) {
  // Works with both promise-based and callback-based runtime.sendMessage and
  // never waits forever if the background worker stopped responding.
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => fail(Object.assign(
      new Error('Фоновая часть расширения не ответила за ' + Math.round(timeoutMs / 1000) + ' с.'),
      { code: 'timeout' }
    )), timeoutMs);
    const finish = response => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (response && response.error) {
        reject(Object.assign(new Error(response.error), {
          code: response.code, status: response.status, retryAt: response.retryAt, details: response.details
        }));
      } else if (response === undefined || response === null) {
        // Safari sometimes resolves sendMessage with undefined when the
        // background page drops a long request. Treat it as an error instead
        // of crashing later on `response.items` / `response.translations`.
        reject(Object.assign(new Error('Фоновая часть расширения не вернула ответ. Попробуйте ещё раз.'), { code: 'empty-response' }));
      } else resolve(response);
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(Object.assign(new Error((error && error.message) || 'Расширение недоступно.'), { code: 'disconnected' }));
    };
    try {
      const maybe = browser.runtime.sendMessage(message, response => {
        const lastError = browser.runtime.lastError;
        if (lastError) fail(new Error(lastError.message || 'Расширение недоступно.'));
        else finish(response);
      });
      if (maybe && typeof maybe.then === 'function') maybe.then(finish, fail);
    } catch (error) { fail(error); }
  });
}

/** Uploads the in-page diagnostic journal (no keys, no image data) and returns a short URL. */
async function uploadLog(note) {
  const text = [
    '--- страница ---',
    'URL: ' + location.href,
    'UA: ' + navigator.userAgent,
    'Viewport: ' + innerWidth + 'x' + innerHeight + (window.visualViewport ? ' · visual ' + Math.round(window.visualViewport.width) + 'x' + Math.round(window.visualViewport.height) : ''),
    'Язык: ' + settings.sourceLanguage + ' · SFX: ' + settings.sfx,
    '',
    '--- журнал ---',
    ...diagLines
  ].join('\n');
  const response = await sendMessage({ type: 'mt-log-upload', text, note: note || '' }, 25_000);
  if (!response || !response.url) throw new Error('Сервис не вернул ссылку');
  traceDiag('Лог отправлен: ' + response.url);
  return response.url;
}

async function sendLogFromMenu() {
  const out = ui('mt-log-url');
  if (out) out.textContent = 'Отправляю лог…';
  try {
    const url = await uploadLog('manual');
    if (out) out.textContent = 'Лог: ' + url;
    notify('Лог отправлен: ' + url, 8000);
  } catch (error) {
    const message = 'Не удалось отправить лог: ' + ((error && error.message) || error);
    if (out) out.textContent = message;
    traceDiag(message);
  }
}

// ---------------------------------------------------------------------------
// Whole-page website translation (menus, buttons, descriptions, chapter lists).
// It only replaces text-node values in place, preserving CSS/layout, and never
// touches images or the manga overlay pipeline.

function siteNodeSeen(node) {
  if (!siteSeenNodes.has(node)) return false;
  // A dynamic carousel/SPA may update an existing text node in place; if its
  // value no longer equals what we wrote, translate the new text again.
  if (siteAppliedValues.get(node) !== (node.nodeValue || '')) {
    siteSeenNodes.delete(node);
    return false;
  }
  return true;
}

function siteTextNeedsTranslation(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.length > 2000) return false;
  if (!/\p{L}/u.test(trimmed)) return false;
  if (/^(?:https?:\/\/|www\.|mailto:)\S+$/i.test(trimmed)) return false;
  // Only skip strings that are entirely phone/number formatting. A leading
  // number followed by CJK words (dates + «统计进行中», «359612张») is real UI text.
  if (/^\+?\d[\d\s().-]{5,}$/.test(trimmed)) return false;
  if (SITE_CJK_RE.test(trimmed)) return true;
  const letters = (trimmed.match(/\p{L}/gu) || []).length || 1;
  const cyr = (trimmed.match(/[А-Яа-яЁё]/g) || []).length;
  if (cyr / letters > 0.35) return false;
  return /[A-Za-z]/.test(trimmed);
}

function siteElementSkipped(el) {
  if (!el) return true;
  return Boolean(el.closest('script,style,noscript,template,svg,canvas,textarea,input,select,option,code,pre,[contenteditable="true"],[translate="no"],.notranslate,#manga-translate-host'));
}

function siteElementVisible(el, cache) {
  let cached = cache.get(el);
  if (cached !== undefined) return cached;
  let visibleOk = false;
  try {
    if (!el.closest('[hidden],[aria-hidden="true"]')) {
      const style = getComputedStyle(el);
      visibleOk = style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
    }
  } catch { visibleOk = false; }
  cache.set(el, visibleOk);
  return visibleOk;
}

const SITE_GROUP_SELECTOR = 'a,button,p,h1,h2,h3,h4,h5,h6,li,td,th,dt,dd,figcaption,label,summary,blockquote,legend,option';

function makeSiteGroup(nodes) {
  const usable = nodes.filter(node => node && node.nodeValue && node.nodeValue.length);
  if (!usable.length) return null;
  const joined = usable.map(node => node.nodeValue).join('');
  const key = joined.replace(/\s+/g, ' ').trim();
  if (!siteTextNeedsTranslation(key)) return null;
  const leadMatch = joined.match(/^\s*/);
  const trailMatch = joined.match(/\s*$/);
  const firstNode = usable.find(node => node.nodeValue.trim()) || usable[0];
  return {
    nodes: usable, firstNode, key,
    snapshot: usable.map(node => node.nodeValue || ''),
    lead: leadMatch ? leadMatch[0] : '',
    trail: trailMatch ? trailMatch[0] : ''
  };
}

function collectSiteSegments(limit = Infinity) {
  if (!document.body) return [];
  const records = [];
  const owned = new WeakSet();
  const visibility = new Map();

  // Collect whole phrases inside links/buttons/headings/paragraphs/list items
  // instead of translating tiny fragmented spans separately (critical for
  // Chinese/Korean/Japanese sentences split by inline markup).
  const collectOwned = (root, out) => {
    const walk = parent => {
      for (const child of parent.childNodes || []) {
        if (child.nodeType === 3) {
          if (siteNodeSeen(child)) continue;
          owned.add(child);
          out.push(child);
        } else if (child.nodeType === 1) {
          if (siteElementSkipped(child)) continue;
          if (child !== root && child.matches(SITE_GROUP_SELECTOR)) continue;
          // Stop at child blocks with their own layout (e.g. a cover card:
          // <strong>title</strong><span>status</span>) so each keeps its style.
          if (child !== root) {
            try {
              const display = getComputedStyle(child).display;
              if (display && !display.startsWith('inline') && display !== 'contents') continue;
            } catch { /* ignore */ }
          }
          let visibleOk = true;
          try { visibleOk = siteElementVisible(child, visibility); } catch { visibleOk = false; }
          if (!visibleOk) continue;
          walk(child);
        }
      }
    };
    walk(root);
  };

  const makeVisibleGroup = (nodes) => {
    const filtered = [];
    for (const node of nodes) {
      if (siteNodeSeen(node)) continue;
      const parent = node.parentElement;
      if (!parent || siteElementSkipped(parent)) continue;
      let visibleOk = true;
      try { visibleOk = siteElementVisible(parent, visibility); } catch { visibleOk = false; }
      if (visibleOk) filtered.push(node);
    }
    return makeSiteGroup(filtered);
  };

  const boundaries = [...document.body.querySelectorAll(SITE_GROUP_SELECTOR)];
  for (const root of boundaries) {
    if (records.length >= limit) break;
    if (siteElementSkipped(root)) continue;
    try { if (!siteElementVisible(root, visibility)) continue; } catch { continue; }
    const nodes = [];
    collectOwned(root, nodes);
    if (!nodes.length) continue;
    const group = makeVisibleGroup(nodes);
    if (group) records.push(group);
  }

  if (records.length < limit) {
    // Remaining text outside known phrase containers: group by nearest block
    // container so text split across inline spans stays one phrase.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    const buckets = new Map();
    const order = [];
    const displayCache = new Map();
    const blockAncestorFor = node => {
      let el = node.parentElement;
      while (el && el !== document.body && el !== document.documentElement) {
        let display = displayCache.get(el);
        if (display === undefined) {
          try { display = getComputedStyle(el).display || 'block'; } catch { display = 'block'; }
          displayCache.set(el, display);
        }
        if (display && !display.startsWith('inline') && display !== 'contents') return el;
        el = el.parentElement;
      }
      return document.body || document.documentElement;
    };
    let node;
    while ((node = walker.nextNode())) {
      if (siteNodeSeen(node) || owned.has(node)) continue;
      const raw = node.nodeValue || '';
      if (!raw.trim()) continue;
      const parent = node.parentElement;
      if (!parent || siteElementSkipped(parent)) continue;
      let visibleOk = true;
      try { visibleOk = siteElementVisible(parent, visibility); } catch { visibleOk = false; }
      if (!visibleOk) continue;
      const bucket = blockAncestorFor(node);
      if (!buckets.has(bucket)) { buckets.set(bucket, []); order.push(bucket); }
      buckets.get(bucket).push(node);
    }
    for (const bucket of order) {
      if (records.length >= limit) break;
      const group = makeSiteGroup(buckets.get(bucket) || []);
      if (group) records.push(group);
    }
  }

  if (records.length < limit) {
    // Visible UI attributes: input placeholders, tooltips, aria labels.
    const attrEls = [...document.body.querySelectorAll('[placeholder],[title],[aria-label],input[type="button"],input[type="submit"]')];
    for (const el of attrEls) {
      if (records.length >= limit) break;
      const attrParent = el.parentElement;
      if (!attrParent || siteElementSkipped(attrParent)) continue;
      try { if (!siteElementVisible(el, visibility)) continue; } catch { continue; }
      const attrs = ['placeholder', 'title', 'aria-label'];
      if (el.tagName === 'INPUT' && /^(?:button|submit)$/i.test(el.type || '')) attrs.push('value');
      for (const attr of attrs) {
        const raw = el.getAttribute(attr);
        if (!raw || !raw.trim()) continue;
        const key = raw.replace(/\s+/g, ' ').trim();
        if (!siteTextNeedsTranslation(key)) continue;
        let seenMap = siteSeenAttrs.get(el);
        const appliedMap = siteAppliedAttrValues.get(el);
        if (seenMap && seenMap.has(attr)) {
          const applied = appliedMap && appliedMap.get(attr);
          if (applied === raw) continue; // unchanged translated value
          seenMap.delete(attr);
        }
        records.push({ kind: 'attr', el, attr, key, original: raw, snapshot: raw, lead: '', trail: '' });
      }
    }
  }
  return records;
}

function siteTranslatable(bypassCache = false) {
  const now = performance.now();
  if (!bypassCache && siteProbeCache.href === location.href && now - siteProbeCache.at < 900) return siteProbeCache.value;
  const found = collectSiteSegments(1).length > 0;
  siteProbeCache = { at: now, href: location.href, value: found };
  return found;
}

function siteAutoForOrigin() {
  try { return sessionStorage.getItem(SITE_AUTO_KEY) === location.origin; } catch { return false; }
}

function applySiteRecord(record, ru) {
  if (!record || typeof ru !== 'string' || !ru.trim()) return false;
  const value = ru.trim();
  if (record.kind === 'attr') {
    try {
      if (record.el.getAttribute(record.attr) !== record.snapshot) return false; // text changed while translating
      record.el.setAttribute(record.attr, record.lead + value + record.trail);
      let seenMap = siteSeenAttrs.get(record.el);
      if (!seenMap) { seenMap = new Set(); siteSeenAttrs.set(record.el, seenMap); }
      seenMap.add(record.attr);
      let appliedMap = siteAppliedAttrValues.get(record.el);
      if (!appliedMap) { appliedMap = new Map(); siteAppliedAttrValues.set(record.el, appliedMap); }
      appliedMap.set(record.attr, record.lead + value + record.trail);
      siteRecords.push({ kind: 'attr', el: record.el, attr: record.attr, original: record.snapshot });
      return true;
    } catch { return false; }
  }
  for (let i = 0; i < record.nodes.length; i++) {
    if ((record.nodes[i].nodeValue || '') !== record.snapshot[i]) return false; // replaced/changed meanwhile
  }
  const first = record.firstNode || record.nodes[0];
  if (!first) return false;
  const originals = record.snapshot.slice();
  for (const node of record.nodes) node.nodeValue = '';
  first.nodeValue = record.lead + value + record.trail;
  for (const node of record.nodes) {
    siteSeenNodes.add(node);
    siteAppliedValues.set(node, node.nodeValue || '');
  }
  siteRecords.push({ nodes: record.nodes, originals });
  return true;
}

/** Applies already-known translations instantly to new/changed site text. */
function applyCachedSiteUpdates() {
  if (!siteTranslationCache.size) return 0;
  const records = collectSiteSegments();
  let applied = 0;
  for (const record of records) {
    if (!siteTranslationCache.has(record.key)) continue;
    if (applySiteRecord(record, siteTranslationCache.get(record.key))) applied++;
  }
  return applied;
}

/** Translates newly inserted / in-place-updated site text while site auto is on. */
function scheduleAutoSiteCheck() {
  if (siteAutoStarting || busy || siteRunning || !siteAutoForOrigin()) return;
  if (Date.now() < siteAutoCooldownUntil) return;
  if (pageMode === 'manga' || pageMode === 'novel') return;
  if (menu && !menu.hidden) return;
  if (detectPageMode()) return;
  // Carousels/SPAs often cycle a small set of phrases: re-apply cached
  // translations synchronously so the moving text never flashes source language
  // again after its first translation.
  applyCachedSiteUpdates();
  if (!siteTranslatable(true)) return;
  siteAutoStarting = true;
  startTranslation({ site: true, auto: true })
    .catch(error => traceDiag('Авто-перевод сайта: ' + ((error && error.message) || error)))
    .finally(() => {
      siteAutoStarting = false;
      setTimeout(scheduleAutoSiteCheck, 50);
    });
}

function clearSiteAuto() {
  try { sessionStorage.removeItem(SITE_AUTO_KEY); } catch { /* ignore */ }
}

function restoreSiteText() {
  for (const record of siteRecords) {
    if (record.kind === 'attr') {
      try { record.el.setAttribute(record.attr, record.original); } catch { /* element gone */ }
      continue;
    }
    for (let i = 0; i < record.nodes.length; i++) {
      try { record.nodes[i].nodeValue = record.originals[i]; } catch { /* node gone */ }
    }
  }
  siteRecords = [];
  siteSeenNodes = new WeakSet();
  siteAppliedValues = new WeakMap();
  siteSeenAttrs = new WeakMap();
  siteAppliedAttrValues = new WeakMap();
  siteProbeCache = { at: 0, href: '', value: false };
}

async function startSiteTranslation(job, options = {}) {
  if (siteRunning) return;
  siteRunning = true;
  try {
    const records = collectSiteSegments();
    if (!records.length) {
      if (!options.auto) notify('На странице нет текста для перевода.', 3000);
      return;
    }
    try { sessionStorage.setItem(SITE_AUTO_KEY, location.origin); } catch { /* ignore */ }
    const groups = new Map();
    for (const record of records) {
      if (!groups.has(record.key)) groups.set(record.key, []);
      groups.get(record.key).push(record);
    }
    const total = records.length;
    let done = 0;
    // Apply already-known phrases immediately (menus, recurring carousel text).
    const pendingKeys = [];
    for (const key of groups.keys()) {
      if (siteTranslationCache.has(key)) {
        for (const record of groups.get(key)) {
          if (applySiteRecord(record, siteTranslationCache.get(key))) done++;
        }
      } else {
        pendingKeys.push(key);
      }
    }
    if (!pendingKeys.length) {
      if (!job.aborted && done > 0) {
        siteProbeCache = { at: 0, href: '', value: false };
        notify('Сайт переведён: ' + done + ' фрагм.', options.auto ? 1800 : 3500);
      }
      return;
    }
    // Big chunks + a few parallel requests make large portals fast: one
    // background call handles up to 80 strings / ~4000 chars in one model call.
    const SITE_CHUNK_ITEMS = 80;
    const SITE_CHUNK_CHARS = 4000;
    const SITE_PARALLEL = 3;
    const chunks = [];
    let current = [], size = 0;
    for (const key of pendingKeys) {
      if (current.length && (current.length >= SITE_CHUNK_ITEMS || size + key.length > SITE_CHUNK_CHARS)) {
        chunks.push(current); current = []; size = 0;
      }
      current.push(key); size += key.length;
    }
    if (current.length) chunks.push(current);
    if (!options.auto) notify('Перевод сайта · ' + done + ' из ' + total + '…', 0);
    let missingKeys = 0;
    let firstError = null;
    let chunkCursor = 0;
    const runChunk = async () => {
      while (!job.aborted && !firstError) {
        const chunkIndex = chunkCursor++;
        if (chunkIndex >= chunks.length) return;
        const chunk = chunks[chunkIndex];
        let response;
        try {
          response = await sendMessage({
            type: 'mt-site-translate',
            items: chunk.map((text, i) => ({ id: 's' + i, text }))
          }, 65_000);
        } catch (error) {
          if (!firstError) firstError = error;
          return;
        }
        const map = new Map((response.translations || []).map(item => [item.id, item.ru]));
        let chunkMissing = 0;
        for (let i = 0; i < chunk.length; i++) {
          const key = chunk[i];
          const rawRu = map.get('s' + i);
          if (typeof rawRu !== 'string' || !rawRu.trim()) { chunkMissing++; continue; }
          const ru = rawRu.trim();
          siteTranslationCache.set(key, ru);
          if (siteTranslationCache.size > 800) {
            const firstKey = siteTranslationCache.keys().next().value;
            if (firstKey !== undefined) siteTranslationCache.delete(firstKey);
          }
          for (const record of groups.get(key) || []) {
            if (applySiteRecord(record, ru)) done++;
          }
        }
        missingKeys += chunkMissing;
        notify('Перевод сайта · ' + done + ' из ' + total + '…', 0);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SITE_PARALLEL, chunks.length) }, runChunk));
    if (firstError) throw firstError;
    if (missingKeys) {
      throw new Error('Не удалось перевести часть текста сайта (' + missingKeys + '). Нажмите кнопку ещё раз, чтобы повторить.');
    }
    if (!job.aborted) {
      siteAutoCooldownUntil = 0;
      siteProbeCache = { at: 0, href: '', value: false };
      notify('Сайт переведён: ' + done + ' фрагм. ' + (options.auto ? 'Текст сайта переводится автоматически.' : 'Изображения не тронуты.'), options.auto ? 2000 : 4500);
    }
  } finally {
    siteRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Notifications and menu

function notify(text, ms = 3500) {
  const note = ui('mt-note');
  if (!note) return;
  clearTimeout(noteTimer);
  note.textContent = text;
  note.hidden = false;
  if (ms > 0) noteTimer = setTimeout(() => { note.hidden = true; }, ms);
}

function menuStatusText() {
  if (busy) return 'Идёт перевод…';
  if (pageMode === 'manga') return 'Найдена глава: манга / комикс. Кнопка переводит мангу.';
  if (pageMode === 'novel') return 'Найдена глава: новелла. Кнопка переводит текст главы.';
  if (siteRecords.length || siteTranslatable()) return 'Страница сайта. Кнопка переводит текст сайта, не трогая картинки.';
  return 'Глава не найдена. Откройте страницу главы или добавьте сайт в настройках расширения.';
}

function renderUnplaced() {
  const box = ui('mt-unplaced');
  const list = ui('mt-unplaced-list');
  if (!box || !list) return;
  box.hidden = !unplacedItems.length;
  list.textContent = unplacedItems.map(item => item.ru).join('\n\n');
}

function openMenu() {
  pageMode = detectPageMode();
  const status = ui('mt-menu-status');
  if (status) status.textContent = menuStatusText();
  const single = ui('mt-single');
  if (single) single.hidden = busy || pageMode !== 'manga';
  const site = ui('mt-site');
  if (site) site.hidden = busy || !(siteTranslatable() || siteRecords.length > 0);
  const stop = ui('mt-stop');
  if (stop) stop.hidden = !busy;
  renderUnplaced();
  if (menu) menu.hidden = false;
  if (button) button.setAttribute('aria-expanded', 'true');
}

function closeMenu() {
  if (menu) menu.hidden = true;
  if (button) button.setAttribute('aria-expanded', 'false');
}

// ---------------------------------------------------------------------------
// Floating button

function floatViewport() {
  const view = window.visualViewport;
  return { left: view?.offsetLeft ?? 0, top: view?.offsetTop ?? 0, width: view?.width ?? innerWidth, height: view?.height ?? innerHeight };
}

function placeButton() {
  if (busy || drag || !button) { /* position can still update while busy */ }
  if (drag || !button) return;
  const { left, top, width, height } = floatViewport();
  const side = positionPrefs.side === 'left' ? 'left' : 'right';
  button.dataset.side = side;
  button.style.left = (left + (side === 'left' ? 7 : Math.max(7, width - 55))) + 'px';
  button.style.top = (top + Math.max(7, Math.min(height - 55, positionPrefs.y * height))) + 'px';
}

async function loadPosition() {
  try {
    const data = await browser.storage.local.get('mt-position');
    const saved = data && data['mt-position'];
    if (saved && typeof saved === 'object') {
      const y = Number(saved.y);
      positionPrefs = { side: saved.side === 'left' ? 'left' : 'right', y: Number.isFinite(y) ? Math.min(0.92, Math.max(0.08, y)) : 0.62 };
    }
  } catch { /* defaults */ }
}

async function savePosition() {
  try { await browser.storage.local.set({ 'mt-position': positionPrefs }); } catch { /* ignore */ }
}

function resetTaps() {
  clearTimeout(tapTimer);
  tapCount = 0;
}

function handleTap() {
  if (++tapCount === 3) {
    resetTaps();
    openMenu();
    return;
  }
  tapTimer = setTimeout(() => {
    const single = tapCount === 1;
    resetTaps();
    if (single) startTranslation().catch(error => notify((error && error.message) || 'Ошибка перевода.', 5000));
  }, 320);
}

function bindButton() {
  button.addEventListener('contextmenu', event => { event.preventDefault(); openMenu(); });
  button.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    const touch = event.pointerType === 'touch';
    if (touch) clearTimeout(tapTimer); else resetTaps();
    const box = button.getBoundingClientRect();
    try { button.setPointerCapture?.(event.pointerId); } catch { /* ignore */ }
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: box.left, top: box.top, moved: false, long: false, touch };
    pressTimer = setTimeout(() => {
      if (!drag) return;
      resetTaps();
      drag.long = true;
      openMenu();
    }, 520);
  });
  button.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id || drag.long) return;
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 7 && !drag.moved) return;
    drag.moved = true;
    clearTimeout(pressTimer);
    resetTaps();
    const { left, top, width, height } = floatViewport();
    button.dataset.dragging = '';
    button.style.left = (left + Math.max(7, Math.min(width - 55, drag.left + event.clientX - drag.x - left))) + 'px';
    button.style.top = (top + Math.max(7, Math.min(height - 55, drag.top + event.clientY - drag.y - top))) + 'px';
  });
  const finish = event => {
    if (!drag || event.pointerId !== drag.id) return;
    clearTimeout(pressTimer);
    const last = drag;
    drag = null;
    delete button.dataset.dragging;
    if (last.moved) {
      const { left, top, width, height } = floatViewport();
      positionPrefs.side = (parseFloat(button.style.left) + 24 < left + width / 2) ? 'left' : 'right';
      positionPrefs.y = Math.min(0.92, Math.max(0.08, (parseFloat(button.style.top) - top) / height));
      placeButton();
      savePosition();
    } else if (!last.long) {
      if (last.touch) handleTap();
      else startTranslation().catch(error => notify((error && error.message) || 'Ошибка перевода.', 5000));
    }
  };
  button.addEventListener('pointerup', finish);
  const cancel = event => {
    if (!drag || event.pointerId !== drag.id) return;
    clearTimeout(pressTimer);
    resetTaps();
    drag = null;
    delete button.dataset.dragging;
    placeButton();
  };
  button.addEventListener('pointercancel', cancel);
  button.addEventListener('lostpointercapture', cancel);
}

// ---------------------------------------------------------------------------
// Page translation: manga

/** Asks the background worker to build the persistent series profile once. */
function requestSeriesProfile(seriesKeyOverride, seriesTitleOverride, chapterTitleOverride) {
  const mode = pageMode === 'novel' ? 'novel' : pageMode === 'manga' ? 'manga' : '';
  if (!mode) return;
  const seriesKey = seriesKeyOverride || seriesKeyFor({ domain: DOMAIN, pathname: location.pathname, title: document.title, mode });
  if (!seriesKey || profileRequestedKey === seriesKey) return;
  profileRequestedKey = seriesKey;
  const metaContent = selectors => {
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      const value = el && (el.content || el.textContent || '');
      if (value && String(value).trim()) return String(value).trim().slice(0, 1600);
    }
    return '';
  };
  const description = metaContent(['meta[name="description"]', 'meta[property="og:description"]', 'meta[name="twitter:description"]']);
  const ogTitle = metaContent(['meta[property="og:title"]', 'meta[name="twitter:title"]']) || document.title || '';
  const heading = [...document.querySelectorAll('h1,h2')].slice(0, 4)
    .map(el => String(el.textContent || '').trim()).filter(Boolean).join(' | ').slice(0, 300);
  traceDiag('Профиль серии: запрашиваю');
  sendMessage({
    type: 'mt-profile-ensure', seriesKey,
    seriesTitle: seriesTitleOverride || comicSeriesTitle(document.title) || document.title || DOMAIN,
    chapterTitle: chapterTitleOverride || String(document.title || '').trim().slice(0, 180),
    description, heading, ogTitle, domain: DOMAIN, url: location.href
  }, 15_000).then(response => {
    if (response && response.queued) traceDiag('Профиль серии: поставлен в очередь');
    else if (response && response.profile) traceDiag('Профиль серии: готов');
    else { profileRequestedKey = ''; traceDiag('Профиль серии: пустой ответ, повторим позже'); }
  }).catch(error => {
    profileRequestedKey = '';
    traceDiag('Профиль серии: ошибка · ' + ((error && error.message) || error));
  });
}

function addUnplaced(item, pageNumber) {
  const ru = String(item.ru || '').trim();
  const source = String(item.text || '');
  if (!ru) return;
  if (unplacedItems.some(entry => entry.ru === ru && entry.source === source)) return;
  unplacedItems.push({ ru, source, kind: item.kind || 'speech', page: pageNumber });
}

// Page and translation state are keyed by the canonical page image URL, not by
// the <img> element. Lazy readers may recreate DOM nodes or throw away/restore
// images while scrolling; the cache lets the same translation be mounted again
// instantly without another OCR pass or model request.
let pageStateSeq = 0;
const pageStates = new Map(); // canonical page URL -> state
const overlayRenderingImgs = new WeakSet();
let overlaySyncTimer = 0;
let overlaySyncRunning = false;
let autoRetryAfter = 0;
let autoRetryStep = 0;

function updateStateResult(state) {
  const missing = [];
  const items = [];
  for (const block of state.page.blocks) {
    const translation = state.translations.get(block.localId);
    if (!translation || !translation.ru || !String(translation.ru).trim()) {
      missing.push(block);
      continue;
    }
    if (translation.kind === 'sfx' && !settings.sfx) continue;
    items.push({ ...block, ru: String(translation.ru).trim(), kind: translation.kind || 'speech' });
  }
  state.missingBlocks = missing;
  state.items = items;
  state.revision = (state.revision || 0) + 1;
  state.done = missing.length === 0;
  return state;
}

function ensurePageState(img, all) {
  const source = pageSourceUrl(img);
  if (!source) return null;
  let state = pageStates.get(source);
  if (!state) {
    state = {
      source, img, page: null, prefix: 'p' + (++pageStateSeq) + ':',
      translations: new Map(), items: [], revision: 0, done: false,
      missingBlocks: [], error: '', preparing: null, prepFailed: false, prepAttempts: 0,
      displayNumber: Math.max(1, all.indexOf(img) + 1),
      countedDone: false
    };
    pageStates.set(source, state);
  }
  if (img.isConnected) state.img = img;
  const index = all.indexOf(img);
  if (index >= 0) state.displayNumber = index + 1;
  return state;
}

async function renderStateToImg(state, img) {
  if (!state.page || !state.items.length) return { placed: 0, unplaced: [] };
  const target = img || state.img;
  if (!target || !target.isConnected) return { placed: 0, unplaced: state.items.slice() };
  overlayRenderingImgs.add(target);
  try {
    const page = { ...state.page, img: target, source: state.source };
    return await renderPageOverlay(page, state.items, { sfx: settings.sfx, revision: state.revision });
  } finally {
    overlayRenderingImgs.delete(target);
  }
}

async function syncCachedOverlays() {
  if (overlaySyncRunning || !pageStates.size) return;
  overlaySyncRunning = true;
  try {
    for (const img of document.images) {
      if (!(img instanceof HTMLImageElement) || !img.isConnected) continue;
      const source = pageSourceUrl(img);
      if (!source) continue;
      const state = pageStates.get(source);
      if (!state || !state.page || !state.items.length) continue;
      if (!state.img || !state.img.isConnected || pageSourceUrl(state.img) !== state.source) state.img = img;
      if (overlayMatches(img, state.source, state.revision) || overlayRenderingImgs.has(img)) continue;
      try { await renderStateToImg(state, img); }
      catch (error) { traceDiag('Оверлей: ошибка · ' + ((error && error.message) || error)); }
    }
    try { refreshOverlayPositions(); } catch { /* ignore */ }
  } finally {
    overlaySyncRunning = false;
  }
}

function queueOverlaySync(delay = 120) {
  if (overlaySyncTimer) return;
  overlaySyncTimer = setTimeout(() => {
    overlaySyncTimer = 0;
    syncCachedOverlays().catch(() => {});
  }, delay);
}

function orderPendingStates(states, all) {
  if (states.length <= 1) return states.slice();
  const current = currentMangaImage();
  const currentSource = current ? pageSourceUrl(current) : '';
  const byPage = [...states].sort((a, b) => {
    const ai = a.img && a.img.isConnected ? all.indexOf(a.img) : a.displayNumber - 1;
    const bi = b.img && b.img.isConnected ? all.indexOf(b.img) : b.displayNumber - 1;
    return (ai - bi) || (a.displayNumber - b.displayNumber);
  });
  const ordered = [];
  const used = new Set();
  const push = state => {
    if (state && !used.has(state)) { used.add(state); ordered.push(state); }
  };
  const currentIndex = currentSource ? byPage.findIndex(state => state.source === currentSource) : -1;
  if (currentIndex < 0) {
    byPage.forEach(push);
    return ordered;
  }
  push(byPage[currentIndex]);
  // Translate both directions around the visible page: scrolling up or down
  // finds ready translations instead of waiting for the far end of the chapter.
  for (let distance = 1; distance < byPage.length; distance++) {
    if (currentIndex + distance < byPage.length) push(byPage[currentIndex + distance]);
    if (currentIndex - distance >= 0) push(byPage[currentIndex - distance]);
  }
  return ordered;
}

/**
 * Starts a background translation job and polls it with short messages.
 * A single runtime.sendMessage kept open for 30+ seconds is dropped by Safari
 * on iOS (observed as `empty-response` even when the model answered later).
 */
async function requestTranslationJob(message, ctx) {
  const started = await sendMessage({ ...message, type: 'mt-translate-batch-start' }, 15_000);
  if (!started || typeof started.jobId !== 'string' || !started.jobId) {
    throw Object.assign(new Error('Фоновая часть расширения не запустила перевод.'), { code: 'empty-response' });
  }
  const startedAt = performance.now();
  const deadline = startedAt + 300_000;
  let lastPendingUi = 0;
  while (performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 450));
    const elapsedSeconds = (performance.now() - startedAt) / 1000;
    if (elapsedSeconds - lastPendingUi >= 1.5) {
      lastPendingUi = elapsedSeconds;
      if (typeof ctx.onPending === 'function') {
        try { ctx.onPending(elapsedSeconds); } catch { /* UI only */ }
      }
    }
    const poll = await sendMessage({ type: 'mt-translate-batch-poll', jobId: started.jobId }, 15_000);
    if (!poll) {
      throw Object.assign(new Error('Фоновая часть расширения не вернула ответ.'), { code: 'empty-response' });
    }
    if (poll.pending) continue;
    return poll;
  }
  throw Object.assign(new Error('Перевод занимает слишком долго, повторяю запрос.'), { code: 'timeout' });
}

async function runTranslationBatch(group, ctx, depth = 0) {
  const blocks = group.flatMap(entry => entry.blocks);
  if (!blocks.length) return { ok: true, applied: 0, missing: 0, error: '', code: '' };
  const started = performance.now();
  try {
    const response = await requestTranslationJob({
      mode: 'manga', seriesKey: ctx.seriesKey, seriesTitle: ctx.seriesTitle,
      chapterUrl: location.href, chapterTitle: ctx.chapterTitle,
      blocks: blocks.map(block => ({ id: block.localId, text: block.text })),
      sourceLanguage: settings.sourceLanguage,
      resetChapterSummary: !ctx.chapterResetSent
    }, ctx);
    if (!response || !Array.isArray(response.items)) {
      throw Object.assign(new Error('Сервис перевода вернул пустой ответ.'), { code: 'empty-response' });
    }
    ctx.chapterResetSent = true;
    const byId = new Map();
    for (const item of response.items) {
      if (!item || typeof item.id !== 'string') continue;
      const ru = typeof item.ru === 'string' ? item.ru.trim() : '';
      if (!ru) continue;
      byId.set(item.id, { ru: ru.slice(0, 4000), kind: item.kind || 'speech' });
    }
    let applied = 0;
    for (const entry of group) {
      for (const block of entry.blocks) {
        const translation = byId.get(block.localId);
        if (translation) { entry.state.translations.set(block.localId, translation); applied++; }
      }
    }
    const route = response.route || '';
    if (route) ctx.lastRoute = route;
    traceDiag('Текст: ' + blocks.length + ' фрагм. → ' + applied + ' переводов за ' + Math.round(performance.now() - started) + ' мс · ' + (route || '?'));
    if (applied > 0) { ctx.anySuccess = true; ctx.lastErrorText = ''; }
    const missing = blocks.length - applied;
    if (missing > 0 && depth < 1 && applied > 0) {
      const leftEntries = group
        .map(entry => ({ state: entry.state, blocks: entry.blocks.filter(block => !entry.state.translations.has(block.localId)) }))
        .filter(entry => entry.blocks.length);
      if (leftEntries.length) {
        const retry = await runTranslationBatch(leftEntries, ctx, depth + 1);
        return {
          ok: retry.ok, applied: applied + retry.applied, missing: retry.missing,
          error: retry.error, code: retry.code
        };
      }
    }
    return {
      ok: missing === 0, applied, missing,
      error: missing ? 'Часть реплик не переведена моделью.' : '', code: missing ? 'missing' : ''
    };
  } catch (error) {
    const code = (error && error.code) || '';
    const message = (error && error.message) || String(error);
    const detailText = Array.isArray(error && error.details) && error.details.length
      ? ' · попытки: ' + error.details.slice(0, 6).join(' | ') : '';
    traceDiag('Текст: ошибка за ' + Math.round(performance.now() - started) + ' мс · ' + message + (code ? ' [' + code + ']' : '') + detailText);
    const splittable = code === 'truncated' || code === 'response-format' || code === 'job-lost' ||
      code === 'disconnected' || code === 'empty-response' || /слишком больш/i.test(message);
    if (splittable && depth < 2) {
      if (group.length > 1) {
        const middle = Math.ceil(group.length / 2);
        const first = await runTranslationBatch(group.slice(0, middle), ctx, depth + 1);
        if (ctx.job.aborted) return first;
        const second = await runTranslationBatch(group.slice(middle), ctx, depth + 1);
        return {
          ok: first.ok && second.ok, applied: first.applied + second.applied,
          missing: first.missing + second.missing, error: second.error || first.error,
          code: second.code || first.code
        };
      }
      if (blocks.length > 1) {
        const entry = group[0];
        const half = Math.ceil(blocks.length / 2);
        const first = await runTranslationBatch([{ state: entry.state, blocks: blocks.slice(0, half) }], ctx, depth + 1);
        if (ctx.job.aborted) return first;
        const second = await runTranslationBatch([{ state: entry.state, blocks: blocks.slice(half) }], ctx, depth + 1);
        return {
          ok: first.ok && second.ok, applied: first.applied + second.applied,
          missing: first.missing + second.missing, error: second.error || first.error,
          code: second.code || first.code
        };
      }
    }
    if (!ctx.logSent) {
      ctx.logSent = true;
      // Never wait for the log upload before continuing translation: it used
      // to block the UI for 13-15 seconds right when an error occurred.
      uploadLog('translate-error')
        .then(url => { ctx.logUrl = url; })
        .catch(logError => traceDiag('Отправка лога: ошибка · ' + ((logError && logError.message) || logError)));
    }
    if (!ctx.lastNotifiedAt || Date.now() - ctx.lastNotifiedAt > 10_000) {
      ctx.lastNotifiedAt = Date.now();
      notify(message + (ctx.auto ? ' Повторю автоматически.' : ' Повторю автоматически, как только сервис освободится.'), 7000);
    }
    ctx.lastErrorText = message;
    ctx.lastErrorCode = code;
    return { ok: false, applied: 0, missing: blocks.length, error: message, code };
  }
}

async function finalizeStateOverlay(state, counters) {
  if (!state.page) return;
  if (state.page.blocks.length === 0) {
    updateStateResult(state);
    if (!state.countedDone) {
      state.countedDone = true;
      counters.done++;
    }
    traceDiag('Стр. ' + state.displayNumber + ': размещено 0 из 0 · в меню 0');
    return;
  }
  updateStateResult(state);
  if (!state.items.length) {
    if (state.done) {
      // Page had only SFX blocks and SFX translation is disabled: nothing to draw.
      state.error = '';
      if (!state.countedDone) {
        state.countedDone = true;
        counters.done++;
      }
      traceDiag('Стр. ' + state.displayNumber + ': размещено 0 из 0 · в меню 0');
      return;
    }
    state.done = false;
    if (!state.error) state.error = 'missing-translation';
    traceDiag('Стр. ' + state.displayNumber + ': нет перевода · в меню 0');
    return;
  }
  let rendered;
  try { rendered = await renderStateToImg(state, state.img); }
  catch (error) {
    traceDiag('Вёрстка: ошибка · ' + ((error && error.message) || error));
    rendered = { placed: 0, unplaced: state.items.slice() };
  }
  for (const item of rendered.unplaced || []) addUnplaced(item, state.displayNumber);
  const layoutFailed = rendered.placed === 0;
  traceDiag('Стр. ' + state.displayNumber + ': размещено ' + rendered.placed + ' из ' + state.items.length +
    ' · в меню ' + (rendered.unplaced || []).length +
    (state.missingBlocks.length ? ' · нет перевода: ' + state.missingBlocks.length : '') +
    (layoutFailed ? ' · ОШИБКА ВЁРСТКИ' : ''));
  if (layoutFailed) {
    state.done = false;
    state.error = 'layout';
    notify('Страница ' + state.displayNumber + ': не удалось разместить перевод. Нажмите кнопку ещё раз, чтобы повторить.', 4200);
    return;
  }
  if (!state.done) {
    state.error = 'missing-translation';
    return;
  }
  state.error = '';
  if (!state.countedDone) {
    state.countedDone = true;
    counters.done++;
  }
}

function scheduleAutoRetry(remainingCount, ctx) {
  if (!remainingCount) {
    autoRetryAfter = 0;
    autoRetryStep = 0;
    return 0;
  }
  const fatal = /API-ключ|не добавлено ни одного|ключ отклонён|требуется баланс|модель не найдена|нет доступа к модели|OCR не распознал текст/i.test(ctx.lastErrorText || '');
  if (fatal) {
    autoRetryAfter = 0;
    return 0;
  }
  const delays = [15, 30, 60, 120];
  const seconds = delays[Math.min(autoRetryStep, delays.length - 1)];
  autoRetryStep = Math.min(autoRetryStep + 1, delays.length - 1);
  autoRetryAfter = Date.now() + seconds * 1000;
  return seconds;
}

async function translateManga(job, options = {}) {
  const auto = Boolean(options.auto);
  const all = comicImages(true);
  if (!all.length) {
    if (auto) return;
    throw new Error('На этой странице не найдены изображения манги.');
  }
  let candidateImgs;
  if (options.single) {
    const current = currentMangaImage();
    if (!current) throw new Error('На экране нет страницы манги.');
    candidateImgs = [current];
  } else {
    candidateImgs = all.filter(img => {
      if (!img.isConnected) return false;
      const source = pageSourceUrl(img);
      if (!source) return false;
      return Boolean(img.naturalWidth || hasDeferredImage(img));
    });
  }
  const states = [];
  const seenStates = new Set();
  for (const img of candidateImgs) {
    const state = ensurePageState(img, all);
    if (!state || seenStates.has(state)) continue;
    seenStates.add(state);
    if (state.done) continue;
    states.push(state);
  }
  if (!states.length) {
    queueOverlaySync(0);
    if (auto) return;
    notify(options.single ? 'Текущая страница уже переведена.' : 'Все страницы главы переведены.', 4500);
    if (!options.single && !autoFollow) startFollowing();
    return;
  }
  const ordered = orderPendingStates(states, all);
  const total = ordered.length;
  const jobStarted = performance.now();
  traceDiag('Старт перевода: не переведено страниц ' + total + ' из ' + all.length + (auto ? ' (авто)' : ''));
  const counters = { done: 0 };
  job.watchdog = setTimeout(() => {
    if (job.aborted || counters.done > 0) return;
    uploadLog('no-frames-25s').catch(() => {});
  }, 25_000);
  const seriesKey = seriesKeyFor({ domain: DOMAIN, pathname: location.pathname, title: document.title, mode: 'manga' });
  const seriesTitle = comicSeriesTitle(document.title) || document.title || DOMAIN;
  const chapterTitle = String(document.title || '').trim().slice(0, 180);
  const ctx = {
    job, auto, seriesKey, seriesTitle, chapterTitle,
    logSent: false, lastErrorText: '', lastErrorCode: '', lastRoute: '', anySuccess: false,
    lastNotifiedAt: 0, chapterResetSent: false,
    onPending(seconds) {
      notify('Перевод главы · ' + counters.done + ' из ' + total + ' · жду ответ модели (' + Math.round(seconds) + ' с)…', 0);
    }
  };

  // Download, OCR and detect all chapter pages in the background, not only the
  // pages the reader has loaded near the viewport.
  const PREP_CONCURRENCY = 3;
  const prepQueue = ordered.filter(state => !state.page);
  for (const state of prepQueue) {
    state.prepFailed = false;
    state.error = '';
    state.prepSettled = false;
    state.prepPromise = new Promise(resolve => { state.prepResolve = resolve; });
  }
  let prepRunning = 0;
  function settlePrep(state) {
    if (state.prepSettled) return;
    state.prepSettled = true;
    const resolve = state.prepResolve;
    state.prepResolve = null;
    if (resolve) resolve();
  }
  function pumpPrep() {
    while (prepRunning < PREP_CONCURRENCY && prepQueue.length && !job.aborted) {
      const state = prepQueue.shift();
      if (state.page) { settlePrep(state); continue; }
      if (state.preparing) continue;
      const img = state.img && state.img.isConnected ? state.img : null;
      if (!img) {
        state.prepFailed = true;
        state.error = 'Страница исчезла со страницы.';
        settlePrep(state);
        continue;
      }
      prepRunning++;
      state.preparing = (async () => {
        try {
          if (job.aborted) return;
          if (!img.isConnected || (!img.naturalWidth && !hasDeferredImage(img))) {
            throw new Error('Страница ещё не загрузилась.');
          }
          const page = await prepareMangaPage(img, Math.max(0, state.displayNumber - 1));
          page.displayNumber = state.displayNumber;
          page.blockPrefix = state.prefix;
          page.blocks.forEach((block, bi) => { block.localId = state.prefix + bi; });
          state.page = page;
          state.prepFailed = false;
          state.error = '';
          updateStateResult(state);
        } catch (error) {
          state.prepFailed = true;
          state.prepAttempts++;
          state.error = (error && error.message) || String(error);
          traceDiag('Стр. ' + state.displayNumber + ': ошибка подготовки · ' + state.error);
          if (!ctx.lastErrorText) ctx.lastErrorText = state.error;
          notify('Страница ' + state.displayNumber + ' пропущена: ' + state.error, 3500);
        } finally {
          state.preparing = null;
          prepRunning--;
          settlePrep(state);
          pumpPrep();
        }
      })().catch(() => {});
    }
  }
  pumpPrep();
  async function waitPrep(state) {
    while (!state.page && !state.prepFailed && !job.aborted) {
      if (state.prepPromise && !state.prepSettled) {
        // Queued pages that are not even started yet must still be awaited;
        // returning early skipped them for the whole translation pass.
        await Promise.race([state.prepPromise, new Promise(resolve => setTimeout(resolve, 200))]);
      } else if (!state.prepPromise && !state.preparing) {
        await new Promise(resolve => setTimeout(resolve, 30));
      } else {
        break;
      }
    }
    return state.page ? state : null;
  }

  // Fewer, larger requests: each request carries a lot of scene context, so
  // pronouns/terms stay coherent and the fixed prompt overhead is paid fewer
  // times per chapter (important for free-tier tokens-per-minute quotas).
  const PAGE_GROUP_PLAN = [1, 4, 12, 28, 48, 48, 48, 48, 48];
  async function processStateList(list, firstPageAlone) {
    let cursor = 0;
    let planIndex = firstPageAlone ? 0 : 1;
    while (cursor < list.length && !job.aborted && !ctx.stopFurther) {
      const pageCount = PAGE_GROUP_PLAN[Math.min(planIndex, PAGE_GROUP_PLAN.length - 1)];
      planIndex++;
      const stateSlice = list.slice(cursor, cursor + pageCount);
      cursor += stateSlice.length;
      const group = [];
      let blockCount = 0;
      for (const state of stateSlice) {
        if (job.aborted) break;
        const ready = await waitPrep(state);
        if (!ready) continue;
        if (state.done) {
          if (!state.countedDone) {
            state.countedDone = true;
            counters.done++;
            if (state.page.blocks.length === 0) traceDiag('Стр. ' + state.displayNumber + ': размещено 0 из 0 · в меню 0');
          }
          continue;
        }
        const needed = state.page.blocks.filter(block => !state.translations.has(block.localId));
        if (!needed.length) {
          await finalizeStateOverlay(state, counters);
          continue;
        }
        group.push({ state, blocks: needed });
        blockCount += needed.length;
      }
      if (!group.length) continue;
      notify('Перевод главы · ' + counters.done + ' из ' + total + ' · перевожу текст (' + blockCount + ' фрагм.)…', 0);
      const result = await runTranslationBatch(group, ctx, 0);
      const affected = [...new Set(group.map(entry => entry.state))];
      for (const state of affected) {
        if (job.aborted) break;
        await finalizeStateOverlay(state, counters);
        if (!state.done && result.error && !ctx.lastErrorText) ctx.lastErrorText = result.error;
      }
      queueOverlaySync(0);
      notify('Перевод главы · ' + counters.done + ' из ' + total + (ctx.lastRoute ? ' · ' + ctx.lastRoute : ''), 0);
      if (!result.ok && result.applied === 0 && result.code !== 'missing') {
        // Every provider failed for this request; do not spend the same timeout
        // on each remaining batch. The auto-retry timer will resume the chapter
        // after the provider cooldown.
        ctx.stopFurther = true;
      }
    }
  }

  await processStateList(ordered, true);
  if (!job.aborted && !ctx.stopFurther) {
    // Retry partially translated pages once inside this job; pages whose whole
    // request failed are retried by the automatic follow/retry timer after a
    // backoff so a rate-limited provider is not hammered.
    const partial = ordered.filter(state => !state.done && state.page && state.page.blocks.length > 0 && state.translations.size > 0);
    if (partial.length) await processStateList(partial, false);
  }
  if (job.aborted) return;
  await syncCachedOverlays().catch(() => {});
  const remaining = ordered.filter(state => !state.done);
  const failed = remaining.length;
  if (!counters.done && failed) {
    const logUrl = ctx.logUrl || '';
    if (!ctx.logSent) {
      ctx.logSent = true;
      uploadLog('prepare-failed').catch(error => traceDiag('Отправка лога: ошибка · ' + ((error && error.message) || error)));
    }
    const retrySeconds = options.single ? 0 : scheduleAutoRetry(failed, ctx);
    if (!options.single && retrySeconds > 0 && !autoFollow) startFollowing();
    const suffix = options.single
      ? 'Нажмите кнопку ещё раз, чтобы повторить.'
      : (retrySeconds > 0 ? 'Повторю автоматически через ' + retrySeconds + ' с.' : 'Проверьте настройки и нажмите кнопку ещё раз.');
    throw new Error((ctx.lastErrorText ? ctx.lastErrorText + ' ' : 'Не удалось перевести страницы. ') +
      suffix + (logUrl ? ' Лог отправлен: ' + logUrl : ''));
  }
  const unplacedCount = unplacedItems.length;
  const jobSeconds = ((performance.now() - jobStarted) / 1000).toFixed(1);
  if (!failed) {
    autoRetryAfter = 0;
    autoRetryStep = 0;
  }
  traceDiag('Перевод главы завершён: ' + counters.done + ' стр. за ' + jobSeconds + ' с' +
    (failed ? ', осталось страниц: ' + failed : '') + (unplacedCount ? ', реплик в меню: ' + unplacedCount : ''));
  if (failed) {
    const retrySeconds = options.single ? 0 : scheduleAutoRetry(failed, ctx);
    if (retrySeconds > 0) {
      notify('Готово: ' + counters.done + ' из ' + total + ' страниц. Осталось ' + failed + ' — повторю автоматически через ' + retrySeconds + ' с.', 8000);
    } else if (options.single) {
      notify('Не удалось перевести часть страницы. Нажмите кнопку ещё раз, чтобы повторить.', 8000);
    } else {
      notify('Готово: ' + counters.done + ' из ' + total + ' страниц. Не удалось перевести ' + failed + '. ' +
        (ctx.lastErrorText || 'Проверьте ключи API и нажмите кнопку ещё раз.'), 9000);
    }
    if (!options.single && !autoFollow) startFollowing();
  } else if (auto) {
    if (counters.done || failed) notify('Перевод главы · ' + counters.done + ' из ' + total + (failed ? ' · ошибок: ' + failed : '') + (unplacedCount ? ' · реплик в меню: ' + unplacedCount : ''), 3500);
  } else {
    notify('Готово: ' + counters.done + ' из ' + total + ' страниц за ' + jobSeconds + ' с' + (unplacedCount ? ' · реплик в меню: ' + unplacedCount : '') + '. Листайте дальше — новые страницы переведу сам.', 7000);
  }
  if (!auto && !options.single && !autoFollow) startFollowing();
  else if (auto && !autoFollow) startFollowing();
}

// ---------------------------------------------------------------------------
// Auto-follow: while the reader scrolls, lazy-loaded pages are translated
// automatically without another tap.

/** Chapter URL without page suffix/query, so flipping pages stays in one chapter. */
function chapterIdentity(href) {
  try {
    const u = new URL(href, location.href);
    let path = u.pathname
      .replace(/\/p\/\d+\/?$/i, '/')
      .replace(/\/page\/\d+\/?$/i, '/')
      .replace(/\/+$/, '');
    // Single-image-per-URL galleries: /g/<gallery>/<page>/ stays one chapter
    // when the reader flips to the next page (full page reload).
    if (/(?:^|\.)nhentai\.net$/i.test(u.hostname)) {
      path = path.replace(/^(\/g\/[^/]+)\/\d+\/?$/i, '$1/');
    }
    const keep = [...u.searchParams.entries()]
      .filter(([key]) => !/^(?:page|p|style|manga-paged|amppaged|nav)$/i.test(key))
      .sort((a, b) => a[0].localeCompare(b[0]));
    return u.hostname + path + (keep.length ? '?' + keep.map(([k, v]) => k + '=' + v).join('&') : '');
  } catch { return String(href || ''); }
}

const AUTO_CHAPTER_KEY = 'mt-auto-chapter-v2';
let followStarting = false;

function startFollowing() {
  autoFollow = true;
  lastChapterHref = chapterIdentity(location.href);
  try { sessionStorage.setItem(AUTO_CHAPTER_KEY, lastChapterHref); } catch { /* ignore */ }
  clearInterval(followTimer);
  followTimer = setInterval(followTick, 700);
  traceDiag('Авто-перевод включён');
}

function stopFollowing() {
  if (followTimer) clearInterval(followTimer);
  followTimer = 0;
  autoFollow = false;
  try { sessionStorage.removeItem(AUTO_CHAPTER_KEY); } catch { /* ignore */ }
}

function hasIncompleteCachedStates() {
  if (!pageStates.size) return false;
  const liveSources = new Set();
  for (const img of document.images) {
    if (!img.isConnected) continue;
    const source = pageSourceUrl(img);
    if (source) liveSources.add(source);
  }
  for (const state of pageStates.values()) {
    if (!state.done && liveSources.has(state.source)) return true;
  }
  return false;
}

function followTick() {
  if (!autoFollow) return;
  if (chapterIdentity(location.href) !== lastChapterHref) { stopFollowing(); return; }
  if (pageStates.size) queueOverlaySync(0);
  if (busy || followStarting || !menu || !menu.hidden) return;
  if (pageMode !== 'manga') {
    pageMode = detectPageMode();
    if (pageMode !== 'manga') return;
  }
  const freshlyLoaded = comicImages(false).some(img => {
    if (!img.isConnected || !img.naturalWidth) return false;
    const source = pageSourceUrl(img);
    if (!source) return false;
    const state = pageStates.get(source);
    return !state;
  });
  const retryReady = Boolean(autoRetryAfter && Date.now() >= autoRetryAfter && hasIncompleteCachedStates());
  if (!freshlyLoaded && !retryReady) return;
  followStarting = true;
  if (retryReady) autoRetryAfter = 0;
  startTranslation({ auto: true })
    .catch(error => traceDiag('Авто-перевод: ' + ((error && error.message) || error)))
    .finally(() => { followStarting = false; });
}

// ---------------------------------------------------------------------------
// Page translation: novel

function buildMarkedFragment(marked, blueprint) {
  const tokens = tokenizeMarkedText(marked);
  if (!hasFormattingTokens(tokens)) return null;
  const fragment = document.createDocumentFragment();
  const stack = [{ node: fragment, id: null }];
  const append = node => { stack[stack.length - 1].node.append(node); };
  for (const token of tokens) {
    if (token.type === 'text') {
      append(document.createTextNode(token.text));
      continue;
    }
    if (token.type === 'br') {
      append(document.createElement('br'));
      continue;
    }
    if (token.type === 'open') {
      const spec = blueprint && blueprint[token.id];
      if (!spec) continue;
      const tag = /^[a-z][a-z0-9-]*$/i.test(spec.tag || '') ? spec.tag : 'span';
      let el;
      try { el = document.createElement(tag); } catch { continue; }
      for (const [name, value] of spec.attrs || []) {
        if (/^on/i.test(name) || /^id$/i.test(name)) continue;
        try { el.setAttribute(name, value); } catch { /* ignore invalid attribute */ }
      }
      append(el);
      stack.push({ node: el, id: token.id });
      continue;
    }
    if (token.type === 'close') {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].id === token.id) { stack.length = i; break; }
      }
    }
  }
  return fragment.childNodes.length ? fragment : null;
}

function replaceParagraph(record, ru) {
  const markedFragment = record.hasMarkup ? buildMarkedFragment(ru, record.blueprint) : null;
  const content = markedFragment || document.createTextNode(stripMarkers(ru));
  if (record.original) {
    record.el.replaceChildren(content);
    return;
  }
  record.original = [...record.el.childNodes];
  record.el.replaceChildren(content);
  record.el.dataset.mtTranslated = 'true';
}

function restoreNovel() {
  for (const record of novelRecords) {
    if (!record.original) continue;
    try {
      record.el.replaceChildren(...record.original);
      delete record.el.dataset.mtTranslated;
    } catch { /* element gone */ }
  }
  novelRecords = [];
}

async function translateNovel(job) {
  restoreNovel();
  const paragraphs = prose();
  if (!paragraphs.length) throw new Error('Не найден текст главы.');
  const records = paragraphs.map((el, i) => {
    const marked = serializeMarkedParagraph(el);
    return {
      el, id: 'p' + i, text: marked.text, plainLength: stripMarkers(marked.text).length,
      blueprint: marked.blueprint, hasMarkup: marked.hasMarkup
    };
  }).filter(r => r.plainLength > 0);
  if (!records.length) throw new Error('Не найден текст главы.');
  novelRecords = records;
  const seriesKey = seriesKeyFor({ domain: DOMAIN, pathname: location.pathname, title: document.title, mode: 'novel' });
  const seriesTitle = comicSeriesTitle(document.title) || document.title || DOMAIN;
  const chapterTitle = String(document.title || '').trim().slice(0, 180);
  const total = records.length;
  const jobStarted = performance.now();
  let translated = 0;
  const chunks = [];
  let current = [], size = 0;
  for (const record of records) {
    if (current.length && (current.length >= 36 || size + record.plainLength > 2400)) {
      chunks.push(current); current = []; size = 0;
    }
    current.push(record);
    size += record.plainLength;
  }
  if (current.length) chunks.push(current);
  for (const chunk of chunks) {
    if (job.aborted) return;
    notify('Перевод новеллы · ' + translated + ' из ' + total + ' абзацев…', 0);
    let response;
    try {
      response = await requestTranslationJob({
        mode: 'novel', seriesKey, seriesTitle,
        chapterUrl: location.href, chapterTitle, sourceLanguage: settings.sourceLanguage,
        blocks: chunk.map(record => ({ id: record.id, text: record.text }))
      }, {
        onPending(seconds) {
          notify('Перевод новеллы · ' + translated + ' из ' + total + ' абзацев · жду ответ модели (' + Math.round(seconds) + ' с)…', 0);
        }
      });
    } catch (error) {
      notify(((error && error.message) || 'Ошибка перевода') + ' Готовые абзацы остались на месте.', 6500);
      return;
    }
    if (!response || !Array.isArray(response.items)) {
      notify('Сервис перевода вернул пустой ответ. Готовые абзацы остались на месте.', 6500);
      return;
    }
    const map = new Map(response.items.map(item => [item.id, item]));
    for (const record of chunk) {
      const t = map.get(record.id);
      if (!t || !t.ru || !t.ru.trim()) continue;
      replaceParagraph(record, t.ru.trim());
      translated++;
    }
    notify('Перевод новеллы · ' + translated + ' из ' + total + ' абзацев' + (response.route ? ' · ' + response.route : ''), 0);
  }
  if (job.aborted) return;
  const seconds = ((performance.now() - jobStarted) / 1000).toFixed(1);
  traceDiag('Перевод новеллы завершён: ' + translated + ' абзацев за ' + seconds + ' с');
  notify('Готово: ' + translated + ' из ' + total + ' абзацев за ' + seconds + ' с.', 5000);
}

// ---------------------------------------------------------------------------
// Actions

function showOriginal() {
  stopFollowing();
  if (currentAbort) currentAbort.aborted = true;
  clearAllOverlays();
  pageStates.clear();
  autoRetryAfter = 0;
  autoRetryStep = 0;
  restoreNovel();
  restoreSiteText();
  clearSiteAuto();
  unplacedItems = [];
  closeMenu();
  notify('Показан оригинал.', 2500);
}

async function startTranslation(options = {}) {
  if (busy) {
    const current = ui('mt-note');
    const status = current && !current.hidden ? String(current.textContent || '').trim() : '';
    notify((status ? status + ' · ' : 'Перевод уже идёт. ') + 'Подождите или остановите через долгое нажатие на кнопку.', 3500);
    return;
  }
  try {
    const response = await sendMessage({ type: 'mt-settings-get' }, 10_000);
    if (response && response.settings) settings = response.settings;
  } catch (error) {
    notify('Расширение недоступно: ' + ((error && error.message) || 'нет связи'), 5000);
    return;
  }
  pageMode = detectPageMode();
  const siteOnly = Boolean(options.site);
  const useSite = siteOnly || !pageMode;
  if (useSite && !siteTranslatable() && siteRecords.length === 0) {
    if (!options.auto) notify('Глава или текст для перевода не найдены. Откройте страницу главы или добавьте сайт в настройках расширения.', 4500);
    return;
  }
  const job = { aborted: false };
  currentAbort = job;
  busy = true;
  button.setAttribute('aria-busy', 'true');
  closeMenu();
  try {
    if (useSite) await startSiteTranslation(job, options);
    else if (pageMode === 'manga') await translateManga(job, options);
    else await translateNovel(job);
  } catch (error) {
    job.failed = true;
    // Do not hammer the model with the same failed site chunk every 80 ms;
    // wait before the next automatic attempt (manual retry stays immediate).
    if (useSite) siteAutoCooldownUntil = Date.now() + 15_000;
    notify((error && error.message) || 'Не удалось выполнить перевод.', 6000);
  } finally {
    busy = false;
    button.removeAttribute('aria-busy');
    clearTimeout(job.watchdog);
    currentAbort = null;
    if (job.aborted) notify('Перевод остановлен. Готовые страницы остались на месте.', 4000);
    if (useSite) setTimeout(scheduleAutoSiteCheck, 80);
    else if (!job.aborted && !job.failed && (pageMode === 'manga' || pageMode === 'novel') && autoRetryAfter <= Date.now()) {
      // Build the persistent series profile only after the translation job
      // finished; it is queued in the background and runs while the reader is
      // idle, so its model call never competes with the first pages or with an
      // automatic retry of rate-limited pages.
      setTimeout(() => requestSeriesProfile(), 300);
    }
  }
}

function stopTranslation() {
  stopFollowing();
  if (currentAbort) currentAbort.aborted = true;
  clearSiteAuto();
  notify('Останавливаю после текущего запроса…', 3000);
  closeMenu();
}

// ---------------------------------------------------------------------------
// Detection refresh

function refreshMode() {
  if (pageStates.size) queueOverlaySync(120);
  pageMode = detectPageMode();
  const russian = isRussianPage();
  const siteAuto = siteAutoForOrigin();
  const hasSiteText = !russian && (siteTranslatable() || siteRecords.length > 0 || siteAuto);
  const supported = (pageSupported() && !russian) || hasSiteText;
  if (!button) return;
  if (supported) {
    button.hidden = false;
    placeButton();
    // Paginated readers change <img src> / URL without scrolling: react to
    // DOM mutations immediately instead of waiting for the timer tick.
    if (autoFollow) followTick();
    // Website translation (non-Russian sites): newly injected or in-place
    // updated SPA/carousel text is translated automatically once enabled.
    if (siteAuto && !pageMode && !busy && !siteRunning && !siteAutoStarting && menu && menu.hidden) {
      scheduleAutoSiteCheck();
    }
  } else {
    button.hidden = true;
    if (menu && !menu.hidden) closeMenu();
  }
}

let detectTimerWait = Infinity;
function scheduleDetect(waitOverride) {
  const fastSite = siteAutoForOrigin() && pageMode !== 'manga' && pageMode !== 'novel';
  const wait = typeof waitOverride === 'number' ? waitOverride : (fastSite ? 60 : 250);
  if (detectTimer) {
    if (wait >= detectTimerWait) return;
    clearTimeout(detectTimer);
  }
  detectTimerWait = wait;
  detectTimer = setTimeout(() => {
    detectTimer = 0;
    detectTimerWait = Infinity;
    refreshMode();
  }, wait);
}

/** Self-test of the native pipeline: renders a small image with text and asks Vision to read it. */
async function testNativeOcr() {
  const status = ui('mt-menu-status');
  try {
    if (status) status.textContent = 'Проверяю OCR на устройстве…';
    const canvas = document.createElement('canvas');
    canvas.width = 360; canvas.height = 140;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 360, 140);
    ctx.fillStyle = '#000000'; ctx.font = 'bold 44px Arial';
    ctx.fillText('HELLO 123', 34, 90);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
    canvas.width = canvas.height = 1;
    const started = performance.now();
    const response = await sendMessage({ type: 'mt-ocr', image: dataUrl.split(',')[1], languages: [] }, 25_000);
    const ms = Math.round(performance.now() - started);
    const text = (response.lines || []).map(line => line.text).join(' ');
    const message = 'OCR: OK за ' + ms + ' мс · строк ' + (response.lines || []).length + ' · «' + text.slice(0, 40) + '»';
    traceDiag('Тест OCR: ' + message);
    if (status) status.textContent = message;
    notify(message, 4500);
  } catch (error) {
    const message = 'OCR: ошибка · ' + ((error && error.message) || error);
    traceDiag('Тест OCR: ' + message);
    if (status) status.textContent = message;
    notify(message, 6000);
  }
}

// ---------------------------------------------------------------------------
// Bootstrap

function buildUi() {
  const host = document.createElement('div');
  host.id = 'manga-translate-host';
  shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `<style>
    :host { all: initial; }
    [hidden] { display: none !important; }
    #mt-button { box-sizing: border-box; position: fixed; z-index: 2147483646; pointer-events: auto; width: 48px; height: 48px; padding: 0; display: grid; place-items: center;
      border-radius: 15px; border: 1px solid #d8fff055; background: rgba(18,32,41,.72); color: #fff;
      box-shadow: 0 3px 14px #0005; touch-action: none; -webkit-user-select: none; user-select: none; cursor: grab;
      -webkit-backdrop-filter: blur(9px); backdrop-filter: blur(9px); transition: top .17s ease-out, left .17s ease-out, background .14s ease; }
    #mt-button::after { content: ''; position: absolute; right: 7px; top: 50%; width: 2px; height: 2px; border-radius: 50%;
      background: #b9ecda; box-shadow: 0 -4px #b9ecda, 0 4px #b9ecda; opacity: .82; }
    #mt-button[data-side=left]::after { right: auto; left: 7px; }
    #mt-button .mt-icon { position: relative; width: 29px; height: 29px; pointer-events: none; }
    #mt-button .mt-icon span { position: absolute; border-radius: 5px; }
    #mt-button .mt-icon span::after { content: ''; position: absolute; width: 6px; height: 7px; background: inherit; bottom: -4px; }
    #mt-button .mt-back { width: 17px; height: 13px; right: 1px; bottom: 5px; background: #80cbb8; }
    #mt-button .mt-back::after { right: 3px; clip-path: polygon(0 0,100% 0,100% 100%); }
    #mt-button .mt-front { width: 19px; height: 14px; left: 1px; top: 3px; background: #effcf9; box-shadow: 0 1px 4px #112e36a0; }
    #mt-button .mt-front::after { left: 3px; clip-path: polygon(0 0,100% 0,0 100%); }
    #mt-button .mt-front::before { content: ''; position: absolute; top: 4px; left: 4px; width: 11px; height: 6px;
      background: linear-gradient(#34616a 0 2px,transparent 2px 4px,#34616a 4px 6px);
      clip-path: polygon(0 0,100% 0,100% 55%,70% 55%,70% 100%,0 100%); }
    #mt-button .mt-spark { position: absolute; right: 1px; top: 0; width: 7px; height: 7px; background: #b9f3de;
      clip-path: polygon(50% 0,64% 36%,100% 50%,64% 64%,50% 100%,36% 64%,0 50%,36% 36%); }
    #mt-button:active, #mt-button[data-dragging] { cursor: grabbing; background: rgba(18,32,41,.93); }
    #mt-button[data-dragging] { transition: none; }
    #mt-button[aria-busy=true] { opacity: .55; }
    @media (prefers-reduced-motion: reduce) { #mt-button { transition: none; } }
    #mt-note, #mt-menu { position: fixed; z-index: 2147483647; pointer-events: auto; right: 12px; max-width: min(330px, calc(100vw - 24px)); box-sizing: border-box;
      font: 14px/1.4 system-ui; color: #f0f3fa; background: #141d2cef; border: 1px solid #78849b55; border-radius: 14px; padding: 12px; box-shadow: 0 8px 35px #0006; }
    #mt-menu { bottom: max(74px, calc(env(safe-area-inset-bottom) + 60px)); max-height: calc(100% - 100px); overflow: auto; overscroll-behavior: contain; display: grid; gap: 8px; }
    #mt-note { bottom: max(16px, env(safe-area-inset-bottom)); pointer-events: none; }
    #mt-menu button { font: inherit; color: #f0f3fa; background: #293751; border: 0; border-radius: 8px; padding: 9px 10px; cursor: pointer; text-align: left; }
    #mt-menu output { color: #cbd7ec; }
    #mt-menu details > :not(summary) { margin-top: 8px; }
    #mt-unplaced-list { white-space: pre-wrap; overflow-wrap: anywhere; color: #cbd7ec; }
    #mt-menu small { color: #8ea0b8; font-weight: 400; }
    #mt-diag-text { white-space: pre-wrap; overflow-wrap: anywhere; font: 11px/1.4 ui-monospace, Menlo, monospace; color: #cbd7ec; max-height: 200px; overflow: auto; margin: 0; -webkit-user-select: text; user-select: text; }
    #mt-log-url { word-break: break-all; -webkit-user-select: text; user-select: text; color: #cbd7ec; font-size: 11px; }
    #mt-menu summary { cursor: pointer; }
  </style>
  <button id="mt-button" type="button" aria-label="Перевести страницу" aria-controls="mt-menu" aria-expanded="false" hidden>
    <span class="mt-icon" aria-hidden="true"><span class="mt-back"></span><span class="mt-front"></span><i class="mt-spark"></i></span>
  </button>
  <section id="mt-menu" hidden aria-label="Меню переводчика">
    <strong>Переводчик манги <small id="mt-version"></small></strong>
    <output id="mt-menu-status"></output>
    <details id="mt-unplaced" hidden><summary>Реплики без точной позиции</summary><div id="mt-unplaced-list"></div></details>
    <button id="mt-single" type="button" hidden>Перевести текущую страницу</button>
    <button id="mt-site" type="button" hidden>Перевести текст сайта</button>
    <button id="mt-stop" type="button" hidden>Остановить перевод</button>
    <button id="mt-test-ocr" type="button">Проверить OCR на устройстве</button>
    <details id="mt-diag"><summary>Диагностика</summary><button id="mt-send-log" type="button">Отправить лог</button><output id="mt-log-url"></output><pre id="mt-diag-text"></pre></details>
    <button id="mt-original" type="button">Показать оригинал</button>
    <button id="mt-close" type="button">Закрыть</button>
  </section>
  <output id="mt-note" role="status" hidden></output>`;
  document.documentElement.append(host);
  button = ui('mt-button');
  menu = ui('mt-menu');
  ui('mt-version').textContent = (browser.runtime.getManifest && browser.runtime.getManifest().version) || '';
  ui('mt-single').addEventListener('click', event => { if (event.isTrusted) startTranslation({ single: true }); });
  ui('mt-site').addEventListener('click', event => { if (event.isTrusted) startTranslation({ site: true }); });
  ui('mt-stop').addEventListener('click', event => { if (event.isTrusted) stopTranslation(); });
  ui('mt-original').addEventListener('click', event => { if (event.isTrusted) showOriginal(); });
  ui('mt-close').addEventListener('click', event => { if (event.isTrusted) closeMenu(); });
  ui('mt-test-ocr').addEventListener('click', event => { if (event.isTrusted) testNativeOcr(); });
  ui('mt-send-log').addEventListener('click', event => { if (event.isTrusted) sendLogFromMenu(); });
}

async function initContent() {
  buildUi();
  traceDiag('Страница ' + DOMAIN + ' · расширение ' + ((browser.runtime.getManifest && browser.runtime.getManifest().version) || '?'));
  const started = performance.now();
  try {
    const response = await sendMessage({ type: 'mt-settings-get' }, 10_000);
    if (response && response.settings) settings = response.settings;
    traceDiag('Настройки получены за ' + Math.round(performance.now() - started) + ' мс');
  } catch (error) { traceDiag('Настройки: ошибка · ' + ((error && error.message) || error)); }
  try {
    // Remote tunables (site selectors, extra domains, render limits) from GitHub.
    const configStarted = performance.now();
    const response = await sendMessage({ type: 'mt-config-get' }, 8000);
    if (response && response.config) applyContentConfig(response.config);
    traceDiag('Удалённый конфиг получен за ' + Math.round(performance.now() - configStarted) + ' мс');
  } catch (error) { traceDiag('Удалённый конфиг: ошибка · ' + ((error && error.message) || error)); }
  await loadPosition();
  refreshMode();
  try {
    const savedAuto = sessionStorage.getItem(AUTO_CHAPTER_KEY);
    if (savedAuto && pageMode === 'manga' && !autoFollow && savedAuto === chapterIdentity(location.href)) {
      // Paginated site with full page reloads: keep translating the next page
      // automatically when the reader turns the page inside the same chapter.
      startFollowing();
      traceDiag('Авто-перевод восстановлен после перелистывания');
    }
  } catch { /* ignore */ }
  if (siteAutoForOrigin() && !pageMode) traceDiag('Авто-перевод сайта включён для ' + location.origin);
  traceDiag('Режим страницы: ' + (pageMode || 'глава не найдена'));
  bindButton();
  addEventListener('resize', placeButton);
  window.visualViewport?.addEventListener('resize', placeButton);
  window.visualViewport?.addEventListener('scroll', placeButton);
  addEventListener('popstate', scheduleDetect);
  addEventListener('hashchange', scheduleDetect);
  addEventListener('pageshow', scheduleDetect);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleDetect(); });
  document.addEventListener('load', event => { if (event.target instanceof HTMLImageElement) scheduleDetect(); }, true);
  document.addEventListener('click', () => setTimeout(scheduleDetect, 120), true);
  document.addEventListener('touchend', () => setTimeout(scheduleDetect, 180), { capture: true, passive: true });
  // Some SPA readers change URL/page without mutating attributes we observe.
  let lastSeenHref = location.href;
  setInterval(() => {
    if (location.href !== lastSeenHref) { lastSeenHref = location.href; scheduleDetect(); }
  }, 500);
  // Safety net for lazy readers that rebuild/replace page nodes: keep cached
  // translations mounted on the current DOM without re-running OCR or models.
  setInterval(() => {
    if (pageStates.size) queueOverlaySync(0);
  }, 1200);
  addEventListener('scroll', () => {
    if (pageStates.size) queueOverlaySync(250);
  }, { passive: true });
  const target = document.body || document.documentElement;
  const VISIBILITY_ATTRS = new Set(['class', 'style', 'hidden', 'aria-hidden', 'aria-selected', 'aria-expanded', 'aria-current', 'open', 'data-state', 'data-active', 'data-selected']);
  const TEXT_ATTRS = new Set(['placeholder', 'title', 'aria-label', 'value']);
  new MutationObserver(mutations => {
    // Microtask fast path for carousels/tickers: apply already-known
    // translations before the browser paints the changed text node.
    const textChanged = mutations.some(m => m.type === 'characterData' || m.type === 'childList');
    const attrTextChanged = mutations.some(m => m.type === 'attributes' && TEXT_ATTRS.has(m.attributeName));
    // Carousels often show/hide pre-existing slides by toggling a class or
    // style/hidden/aria-hidden instead of changing text. Without observing
    // these, newly visible Chinese slides stayed untranslated forever.
    const visibilityChanged = mutations.some(m => m.type === 'attributes' && VISIBILITY_ATTRS.has(m.attributeName));
    if ((textChanged || attrTextChanged) && siteAutoForOrigin() && pageMode !== 'manga' && pageMode !== 'novel' && !busy && !siteRunning) {
      try {
        if (siteTranslationCache.size) applyCachedSiteUpdates();
      } catch { /* ignore */ }
    }
    // Attribute changes (animations, scroll effects) are checked on a short
    // debounce instead of scanning the DOM on every frame.
    if (textChanged || attrTextChanged) scheduleDetect();
    else if (visibilityChanged) scheduleDetect(120);
  }).observe(target, {
    childList: true, subtree: true, attributes: true, characterData: true,
    attributeFilter: ['src', 'srcset', 'data-src', 'data-srcset', 'data-original', 'data-original-src', 'data-lazy', 'data-lazy-src', 'data-lazy-srcset', 'data-url', 'data-image', 'data-full', 'data-page', 'class', 'style', 'hidden', 'aria-hidden', 'aria-selected', 'aria-expanded', 'aria-current', 'open', 'data-state', 'data-active', 'data-selected', 'placeholder', 'title', 'aria-label', 'value']
  });
}

if (window.top === window.self && !document.querySelector('#manga-translate-host')) {
  initContent().catch(error => { try { console.warn('[MT]', error); } catch { /* ignore */ } });
}
