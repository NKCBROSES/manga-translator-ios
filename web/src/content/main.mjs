// Content script: floating button, in-page menu, chapter job orchestration.
// Talks to background.js through runtime messages.

let settings = { sourceLanguage: 'auto', sfx: false };
let shadow = null;
let button = null;
let menu = null;
let pageMode = null;
let busy = false;
let currentAbort = null;
let processed = new WeakMap();       // img -> { src, at, placed, unplaced, error? }
let unplacedItems = [];              // [{ ru, source, kind, page }]
let novelRecords = [];               // [{ el, original, id }]
let positionPrefs = { side: 'right', y: 0.62 };
let drag = null;
let pressTimer = 0;
let messageTimer = 0;
let noteTimer = 0;
let tapCount = 0;
let tapTimer = 0;
let detectTimer = 0;

function ui(id) {
  return shadow ? shadow.getElementById(id) : null;
}

function sendMessage(message) {
  // Works with both promise-based and callback-based runtime.sendMessage.
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = response => {
      if (settled) return;
      settled = true;
      if (response && response.error) {
        reject(Object.assign(new Error(response.error), {
          code: response.code, status: response.status, retryAt: response.retryAt
        }));
      } else resolve(response);
    };
    const fail = error => {
      if (settled) return;
      settled = true;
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
  if (pageMode === 'manga') return 'Найдена глава: манга / комикс.';
  if (pageMode === 'novel') return 'Найдена глава: новелла.';
  return 'Глава не найдена. Откройте страницу главы.';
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

function addUnplaced(item, pageNumber) {
  const ru = String(item.ru || '').trim();
  const source = String(item.text || '');
  if (!ru) return;
  if (unplacedItems.some(entry => entry.ru === ru && entry.source === source)) return;
  unplacedItems.push({ ru, source, kind: item.kind || 'speech', page: pageNumber });
}

async function translateManga(job, options = {}) {
  const all = comicImages(true);
  if (!all.length) throw new Error('На этой странице не найдены изображения манги.');
  let candidates;
  if (options.single) {
    const current = currentMangaImage();
    if (!current) throw new Error('На экране нет страницы манги.');
    candidates = [current];
  } else {
    const current = currentMangaImage();
    const start = current ? Math.max(0, all.indexOf(current)) : 0;
    candidates = current ? [...all.slice(start), ...all.slice(0, start)] : all;
  }
  const pending = candidates.filter(img => {
    if (!img.isConnected || !img.naturalWidth) return false;
    const src = img.currentSrc || img.src;
    return processed.get(img)?.src !== src;
  });
  if (!pending.length) {
    notify('Все загруженные страницы уже переведены. Пролистайте дальше, дождитесь загрузки и нажмите кнопку ещё раз.', 4500);
    return;
  }
  const total = pending.length;
  let done = 0, failed = 0;
  const seriesKey = seriesKeyFor({ domain: DOMAIN, pathname: location.pathname, title: document.title, mode: 'manga' });
  const seriesTitle = comicSeriesTitle(document.title) || document.title || DOMAIN;
  const chapterTitle = String(document.title || '').trim().slice(0, 180);
  const BATCH = 3;
  for (let cursor = 0; cursor < pending.length && !job.aborted; cursor += BATCH) {
    const group = pending.slice(cursor, cursor + BATCH);
    notify('Перевод главы · ' + done + ' из ' + total + ' · читаю страницы…', 0);
    const prepared = [];
    for (let gi = 0; gi < group.length; gi++) {
      if (job.aborted) break;
      const img = group[gi];
      const src = img.currentSrc || img.src;
      if (!img.isConnected || !img.naturalWidth) continue;
      if (processed.get(img)?.src === src) continue;
      try {
        const page = await prepareMangaPage(img, gi);
        page.blockPrefix = (cursor + gi) + ':';
        prepared.push(page);
      } catch (error) {
        failed++;
        processed.set(img, { src, at: Date.now(), placed: 0, unplaced: 0, error: error.message || String(error) });
        notify('Страница ' + (cursor + gi + 1) + ' пропущена: ' + ((error && error.message) || 'ошибка'), 3000);
      }
    }
    if (!prepared.length) continue;
    const blocks = [];
    for (const page of prepared) {
      page.blocks.forEach((block, bi) => {
        block.localId = page.blockPrefix + bi;
        blocks.push({ id: block.localId, text: block.text });
      });
    }
    const translations = new Map();
    let route = '';
    if (blocks.length) {
      notify('Перевод главы · ' + done + ' из ' + total + ' · перевожу текст (' + blocks.length + ' фрагм.)…', 0);
      try {
        const response = await sendMessage({
          type: 'mt-translate-batch', mode: 'manga', seriesKey, seriesTitle,
          chapterUrl: location.href, chapterTitle, blocks, sourceLanguage: settings.sourceLanguage
        });
        for (const item of response.items || []) translations.set(item.id, item);
        route = response.route || '';
      } catch (error) {
        notify(((error && error.message) || 'Ошибка перевода') + ' Страницы можно повторить нажатием кнопки.', 6500);
        continue;
      }
    }
    for (const page of prepared) {
      if (job.aborted) break;
      const items = [];
      for (const block of page.blocks) {
        const t = translations.get(block.localId);
        if (!t) continue;
        if (t.kind === 'sfx' && !settings.sfx) continue;
        if (!t.ru || !t.ru.trim()) continue;
        items.push({ ...block, ru: t.ru.trim(), kind: t.kind || 'speech' });
      }
      let result = { placed: 0, unplaced: [] };
      if (items.length) {
        try { result = renderPageOverlay(page, items, { sfx: settings.sfx }); }
        catch (error) { result = { placed: 0, unplaced: items }; }
      }
      for (const item of result.unplaced || []) addUnplaced(item, page.index + 1);
      processed.set(page.img, { src: page.source, at: Date.now(), placed: result.placed, unplaced: (result.unplaced || []).length });
      done++;
    }
    notify('Перевод главы · ' + done + ' из ' + total + (route ? ' · ' + route : ''), 0);
  }
  if (job.aborted) return;
  if (!done && failed) throw new Error('Не удалось перевести страницы. Проверьте настройки и попробуйте ещё раз.');
  const unplacedCount = unplacedItems.length;
  notify('Готово: ' + done + ' из ' + total + ' страниц' + (unplacedCount ? ' · реплик в меню: ' + unplacedCount : '') + '. Новые страницы при прокрутке — нажмите кнопку ещё раз.', 7000);
}

// ---------------------------------------------------------------------------
// Page translation: novel

function replaceParagraph(record, ru) {
  if (record.original) {
    record.el.replaceChildren(document.createTextNode(ru));
    return;
  }
  record.original = [...record.el.childNodes];
  record.el.replaceChildren(document.createTextNode(ru));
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
  const records = paragraphs.map((el, i) => ({ el, id: 'p' + i, text: el.textContent.trim() })).filter(r => r.text.length > 0);
  if (!records.length) throw new Error('Не найден текст главы.');
  novelRecords = records;
  const seriesKey = seriesKeyFor({ domain: DOMAIN, pathname: location.pathname, title: document.title, mode: 'novel' });
  const seriesTitle = comicSeriesTitle(document.title) || document.title || DOMAIN;
  const chapterTitle = String(document.title || '').trim().slice(0, 180);
  const total = records.length;
  let translated = 0;
  const chunks = [];
  let current = [], size = 0;
  for (const record of records) {
    if (current.length && (current.length >= 24 || size + record.text.length > 2200)) {
      chunks.push(current); current = []; size = 0;
    }
    current.push(record);
    size += record.text.length;
  }
  if (current.length) chunks.push(current);
  for (const chunk of chunks) {
    if (job.aborted) return;
    notify('Перевод новеллы · ' + translated + ' из ' + total + ' абзацев…', 0);
    let response;
    try {
      response = await sendMessage({
        type: 'mt-translate-batch', mode: 'novel', seriesKey, seriesTitle,
        chapterUrl: location.href, chapterTitle, sourceLanguage: settings.sourceLanguage,
        blocks: chunk.map(record => ({ id: record.id, text: record.text }))
      });
    } catch (error) {
      notify(((error && error.message) || 'Ошибка перевода') + ' Готовые абзацы остались на месте.', 6500);
      return;
    }
    const map = new Map((response.items || []).map(item => [item.id, item]));
    for (const record of chunk) {
      const t = map.get(record.id);
      if (!t || !t.ru || !t.ru.trim()) continue;
      replaceParagraph(record, t.ru.trim());
      translated++;
    }
    notify('Перевод новеллы · ' + translated + ' из ' + total + ' абзацев' + (response.route ? ' · ' + response.route : ''), 0);
  }
  if (job.aborted) return;
  notify('Готово: ' + translated + ' из ' + total + ' абзацев.', 5000);
}

// ---------------------------------------------------------------------------
// Actions

function showOriginal() {
  if (currentAbort) currentAbort.aborted = true;
  clearAllOverlays();
  restoreNovel();
  processed = new WeakMap();
  unplacedItems = [];
  closeMenu();
  notify('Показан оригинал.', 2500);
}

async function startTranslation(options = {}) {
  if (busy) return;
  try {
    const response = await sendMessage({ type: 'mt-settings-get' });
    if (response && response.settings) settings = response.settings;
  } catch (error) {
    notify('Расширение недоступно: ' + ((error && error.message) || 'нет связи'), 5000);
    return;
  }
  pageMode = detectPageMode();
  if (!pageMode) {
    notify('Глава не найдена. Откройте страницу главы манги или новеллы.', 4000);
    return;
  }
  const job = { aborted: false };
  currentAbort = job;
  busy = true;
  button.setAttribute('aria-busy', 'true');
  closeMenu();
  try {
    if (pageMode === 'manga') await translateManga(job, options);
    else await translateNovel(job);
  } catch (error) {
    notify((error && error.message) || 'Не удалось выполнить перевод.', 6000);
  } finally {
    busy = false;
    button.removeAttribute('aria-busy');
    currentAbort = null;
    if (job.aborted) notify('Перевод остановлен. Готовые страницы остались на месте.', 4000);
  }
}

function stopTranslation() {
  if (currentAbort) currentAbort.aborted = true;
  notify('Останавливаю после текущего запроса…', 3000);
  closeMenu();
}

// ---------------------------------------------------------------------------
// Detection refresh

function refreshMode() {
  pageMode = detectPageMode();
  const supported = pageSupported() && !isRussianPage();
  if (!button) return;
  if (supported) {
    button.hidden = false;
    placeButton();
  } else {
    button.hidden = true;
    if (menu && !menu.hidden) closeMenu();
  }
}

function scheduleDetect() {
  if (detectTimer) return;
  detectTimer = setTimeout(() => { detectTimer = 0; refreshMode(); }, 250);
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
  </style>
  <button id="mt-button" type="button" aria-label="Перевести страницу" aria-controls="mt-menu" aria-expanded="false" hidden>
    <span class="mt-icon" aria-hidden="true"><span class="mt-back"></span><span class="mt-front"></span><i class="mt-spark"></i></span>
  </button>
  <section id="mt-menu" hidden aria-label="Меню переводчика">
    <strong>Переводчик манги <small id="mt-version"></small></strong>
    <output id="mt-menu-status"></output>
    <details id="mt-unplaced" hidden><summary>Реплики без точной позиции</summary><div id="mt-unplaced-list"></div></details>
    <button id="mt-single" type="button" hidden>Перевести текущую страницу</button>
    <button id="mt-stop" type="button" hidden>Остановить перевод</button>
    <button id="mt-original" type="button">Показать оригинал</button>
    <button id="mt-close" type="button">Закрыть</button>
  </section>
  <output id="mt-note" role="status" hidden></output>`;
  document.documentElement.append(host);
  button = ui('mt-button');
  menu = ui('mt-menu');
  ui('mt-version').textContent = (browser.runtime.getManifest && browser.runtime.getManifest().version) || '';
  ui('mt-single').addEventListener('click', event => { if (event.isTrusted) startTranslation({ single: true }); });
  ui('mt-stop').addEventListener('click', event => { if (event.isTrusted) stopTranslation(); });
  ui('mt-original').addEventListener('click', event => { if (event.isTrusted) showOriginal(); });
  ui('mt-close').addEventListener('click', event => { if (event.isTrusted) closeMenu(); });
}

async function initContent() {
  buildUi();
  try {
    const response = await sendMessage({ type: 'mt-settings-get' });
    if (response && response.settings) settings = response.settings;
  } catch { /* background may still be waking up */ }
  try {
    // Remote tunables (site selectors, extra domains, render limits) from GitHub.
    const response = await sendMessage({ type: 'mt-config-get' });
    if (response && response.config) applyContentConfig(response.config);
  } catch { /* keep built-in defaults */ }
  await loadPosition();
  refreshMode();
  bindButton();
  addEventListener('resize', placeButton);
  window.visualViewport?.addEventListener('resize', placeButton);
  window.visualViewport?.addEventListener('scroll', placeButton);
  addEventListener('popstate', scheduleDetect);
  addEventListener('hashchange', scheduleDetect);
  document.addEventListener('load', event => { if (event.target instanceof HTMLImageElement) scheduleDetect(); }, true);
  const target = document.body || document.documentElement;
  new MutationObserver(scheduleDetect).observe(target, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['src', 'srcset', 'data-src', 'data-srcset', 'data-original', 'data-lazy-src', 'data-lazy-srcset', 'data-url']
  });
}

if (window.top === window.self && !document.querySelector('#manga-translate-host')) {
  initContent().catch(error => { try { console.warn('[MT]', error); } catch { /* ignore */ } });
}
