// Background service worker: owns the native bridge (Vision OCR + Keychain),
// provider calls, series memory and settings. Content scripts and popup talk
// to it through runtime messages.

const NATIVE_APP = 'application.id';
const STORE_KEYS = 'mt-keys';
const STORE_SETTINGS = 'mt-settings';
const STORE_MEMORY_PREFIX = 'mt-memory:';
const DEFAULT_SETTINGS = { sourceLanguage: 'auto', sfx: false };

const keySecretCache = new Map();
const cooldowns = new Map();

// ---------------------------------------------------------------------------
// Native messaging (SafariWebExtensionHandler.swift)

/**
 * Safari on iOS sometimes fires the callback AND returns a promise that
 * resolves to undefined (or never fires the callback at all). Ignore empty
 * values, wait for the real reply and never hang longer than timeoutMs.
 */
function nativeMessage(payload, timeoutMs = 12_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = value => {
      if (settled || value === undefined || value === null) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    timer = setTimeout(() => fail(Object.assign(
      new Error('Нативный обработчик не ответил за ' + Math.round(timeoutMs / 1000) + ' с.'),
      { code: 'native-timeout' }
    )), timeoutMs);
    try {
      const maybe = browser.runtime.sendNativeMessage(NATIVE_APP, payload, response => {
        const err = browser.runtime.lastError;
        if (err) { fail(new Error(err.message || 'native-error')); return; }
        finish(response);
      });
      if (maybe && typeof maybe.then === 'function') {
        maybe.then(finish, error => {
          // If the promise rejects, give a late callback a short chance before failing.
          setTimeout(() => fail(error instanceof Error ? error : new Error(String(error))), 300);
        });
      }
    } catch (error) { fail(error); }
  });
}

async function nativeRequest(payload, options = {}) {
  const timeoutMs = options.timeoutMs || 12_000;
  const retries = options.retries === undefined ? 1 : options.retries;
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const result = await nativeMessage(payload, timeoutMs);
      if (!result || typeof result !== 'object') {
        throw Object.assign(new Error('Нативное расширение не ответило. Включено ли оно в настройках Safari?'), { code: 'native' });
      }
      if (result.error) {
        throw Object.assign(new Error('Ошибка нативного обработчика: ' + result.error + (result.status ? ' (' + result.status + ')' : '')), { code: 'native', native: result });
      }
      return result;
    } catch (error) {
      lastError = error;
      if (error.native) throw error; // the handler replied with an error; retrying will not help
    }
  }
  throw lastError;
}

async function nativePing() {
  const started = Date.now();
  const res = await nativeRequest({ type: 'ping' }, { timeoutMs: 6000, retries: 1 });
  return { ok: Boolean(res.ok), version: res.version || '', platform: res.platform || '', ms: Date.now() - started };
}

// ---------------------------------------------------------------------------
// Storage helpers

async function storageGetAll() {
  try {
    const all = await browser.storage.local.get(null);
    if (all && typeof all === 'object') return all;
  } catch { /* fall through */ }
  try {
    const all = await browser.storage.local.get();
    return all && typeof all === 'object' ? all : {};
  } catch { return {}; }
}

async function loadKeysMeta() {
  const data = await browser.storage.local.get(STORE_KEYS);
  return Array.isArray(data[STORE_KEYS]) ? data[STORE_KEYS] : [];
}
async function saveKeysMeta(list) {
  await browser.storage.local.set({ [STORE_KEYS]: list });
}
async function loadSettings() {
  const data = await browser.storage.local.get(STORE_SETTINGS);
  const saved = data[STORE_SETTINGS];
  return { ...DEFAULT_SETTINGS, ...(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}) };
}
async function saveSettings(next) {
  await browser.storage.local.set({ [STORE_SETTINGS]: next });
}

// ---------------------------------------------------------------------------
// Remote configuration (remote/config.json in the GitHub repository)

const STORE_REMOTE_CONFIG = 'mt-remote-config';
let remoteConfig = null;
let remoteFetch = null;

function applyProviderOverrides(overrides) {
  if (!overrides || typeof overrides !== 'object') return;
  for (const [id, override] of Object.entries(overrides)) {
    const meta = PROVIDERS[id];
    if (!meta || !override) continue;
    if (typeof override.defaultModel === 'string' && override.defaultModel) meta.defaultModel = override.defaultModel;
    if (Array.isArray(override.models) && override.models.length) meta.models = override.models.slice();
  }
}

async function loadStoredRemoteConfig() {
  if (remoteConfig) return remoteConfig;
  try {
    const data = await browser.storage.local.get(STORE_REMOTE_CONFIG);
    const saved = data[STORE_REMOTE_CONFIG];
    remoteConfig = sanitizeRemoteConfig(saved && saved.config);
  } catch { remoteConfig = sanitizeRemoteConfig(null); }
  applyProviderOverrides(remoteConfig.providers);
  return remoteConfig;
}

/** Refresh from GitHub when the cached copy is older than TTL; falls back to the cache. */
async function refreshRemoteConfig(force = false) {
  if (remoteFetch) return remoteFetch;
  remoteFetch = (async () => {
    try {
      const data = await browser.storage.local.get(STORE_REMOTE_CONFIG);
      const saved = data[STORE_REMOTE_CONFIG];
      const fetchedAt = saved && Number(saved.fetchedAt) || 0;
      if (!force && fetchedAt && Date.now() - fetchedAt < REMOTE_CONFIG_TTL_MS) {
        remoteConfig = sanitizeRemoteConfig(saved && saved.config);
        applyProviderOverrides(remoteConfig.providers);
        return remoteConfig;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      let response;
      try {
        response = await fetch(REMOTE_CONFIG_URL + '?t=' + Date.now(), { cache: 'no-store', credentials: 'omit', signal: controller.signal });
      } finally { clearTimeout(timer); }
      if (!response.ok) throw new Error('config-http-' + response.status);
      const raw = await response.json();
      const next = sanitizeRemoteConfig(raw);
      remoteConfig = next;
      applyProviderOverrides(next.providers);
      await browser.storage.local.set({ [STORE_REMOTE_CONFIG]: { fetchedAt: Date.now(), config: next } });
    } catch {
      if (!remoteConfig) {
        try {
          const data = await browser.storage.local.get(STORE_REMOTE_CONFIG);
          remoteConfig = sanitizeRemoteConfig(data[STORE_REMOTE_CONFIG] && data[STORE_REMOTE_CONFIG].config);
        } catch { remoteConfig = sanitizeRemoteConfig(null); }
        applyProviderOverrides(remoteConfig.providers);
      }
    }
    return remoteConfig;
  })().finally(() => { remoteFetch = null; });
  return remoteFetch;
}

async function handleConfigGet() {
  await loadStoredRemoteConfig();
  // Return the cached config quickly; when it is stale try to refresh, but
  // never delay the page by more than ~2.5 seconds.
  await Promise.race([
    refreshRemoteConfig().catch(() => remoteConfig),
    sleep(2500).then(() => remoteConfig)
  ]);
  return { config: remoteConfig || sanitizeRemoteConfig(null), url: REMOTE_CONFIG_URL };
}

function keyAccount(id) { return 'key:' + id; }

async function getKeySecret(id, refresh = false) {
  if (!refresh && keySecretCache.has(id)) return keySecretCache.get(id);
  const res = await nativeRequest({ type: 'keychain.get', account: keyAccount(id) });
  const value = typeof res.value === 'string' && res.value ? res.value : null;
  if (value) keySecretCache.set(id, value);
  return value;
}

// ---------------------------------------------------------------------------
// Model calls

async function listKeyAccountIds() {
  try {
    const res = await nativeRequest({ type: 'keychain.list' });
    return new Set(Array.isArray(res.accounts) ? res.accounts : []);
  } catch { return new Set(); }
}

async function callModelWithFallback(prompt, maxTokens) {
  const metas = (await loadKeysMeta()).filter(meta => meta && meta.enabled !== false && PROVIDERS[meta.provider]);
  if (!metas.length) {
    throw Object.assign(new Error('Не добавлено ни одного API-ключа. Нажмите значок расширения рядом с адресной строкой Safari → «Ключи API».'), { code: 'no-keys' });
  }
  const errors = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = Date.now();
    let attempted = 0;
    let nextWake = Infinity;
    for (const meta of metas) {
      const providerName = PROVIDERS[meta.provider].name;
      const cool = cooldowns.get(meta.id) || 0;
      if (cool > now) { nextWake = Math.min(nextWake, cool); continue; }
      const key = await getKeySecret(meta.id).catch(() => null);
      if (!key) { errors.push(providerName + ': ключ не найден в связке ключей, добавьте его заново'); continue; }
      let route;
      try { route = routeFor(meta.provider, key, meta.account, meta.model); }
      catch (error) { errors.push(error.message); continue; }
      const label = providerName + ' · ' + route.model;
      attempted++;
      try {
        const result = await callProvider(route, prompt, maxTokens);
        return { ...result, routeLabel: label, provider: meta.provider, keyId: meta.id };
      } catch (error) {
        if (error.status === 429) {
          const wait = Math.min(120_000, Math.max(4000, error.retryAfter || 12_000));
          cooldowns.set(meta.id, Date.now() + wait);
          nextWake = Math.min(nextWake, Date.now() + wait);
        }
        errors.push(label + ': ' + (error.message || 'ошибка запроса'));
        if (error.status === 413 || error.code === 'truncated') {
          // The same oversized request will fail on other providers too.
          throw Object.assign(error, { code: 'truncated', details: errors });
        }
      }
    }
    if (attempted === 0 && nextWake !== Infinity && nextWake - Date.now() <= 25_000) {
      await sleep(Math.max(600, nextWake - Date.now() + 150));
      continue;
    }
    if (nextWake !== Infinity) {
      throw Object.assign(new Error('Все ключи сейчас на паузе из-за лимитов API. Повторите через ' + Math.ceil((nextWake - Date.now()) / 1000) + ' с.'), { code: 'cooldown', retryAt: nextWake, details: errors });
    }
    break;
  }
  const summary = errors.slice(0, 2).join(' ');
  throw Object.assign(new Error(summary ? 'Не удалось получить перевод. ' + summary : 'Нет доступных ключей для перевода.'), { code: 'all-failed', details: errors });
}

// ---------------------------------------------------------------------------
// Translation batch

async function handleTranslateBatch(msg) {
  const blocks = (Array.isArray(msg.blocks) ? msg.blocks : [])
    .filter(block => block && typeof block.id === 'string' && typeof block.text === 'string' && block.text.trim())
    .map(block => ({ id: block.id, text: block.text.trim() }));
  if (!blocks.length) return { items: [], memory: null };
  const mode = msg.mode === 'novel' ? 'novel' : 'manga';
  const seriesKey = typeof msg.seriesKey === 'string' ? msg.seriesKey : '';
  if (!seriesKey) throw Object.assign(new Error('Не указан ключ серии.'), { status: 400 });
  const settings = await loadSettings();
  const sourceLanguage = msg.sourceLanguage || settings.sourceLanguage || 'auto';
  const seriesTitle = typeof msg.seriesTitle === 'string' ? msg.seriesTitle : '';
  const chapter = { url: typeof msg.chapterUrl === 'string' ? msg.chapterUrl : '', title: typeof msg.chapterTitle === 'string' ? msg.chapterTitle : '' };
  const storageKey = STORE_MEMORY_PREFIX + seriesKey;
  const stored = await browser.storage.local.get(storageKey);
  let memory = normalizeMemory(stored[storageKey], seriesTitle);
  const collected = [];
  const finalUpdate = { chapterSummary: '', overallSummary: '', styleNotes: '' };
  let usedRoute = '';

  const remote = await loadStoredRemoteConfig();
  void refreshRemoteConfig().catch(() => {});

  async function runChunk(chunk, depth) {
    const memoryText = memoryForPrompt(memory, remote.memory.promptChars, remote.memory.recentChaptersInPrompt);
    const { prompt, maxTokens } = buildTranslationPrompt({
      mode,
      seriesTitle: seriesTitle || memory.seriesTitle,
      chapterTitle: chapter.title,
      chapterUrl: chapter.url,
      memoryText,
      blocks: chunk,
      sourceLanguage,
      extraRules: remote.prompt.extraRules
    });
    let response;
    try {
      response = await callModelWithFallback(prompt, maxTokens);
    } catch (error) {
      if ((error.code === 'truncated' || error.code === 'response-format') && depth < 3) {
        const halves = splitChunk(chunk);
        if (halves) { await runChunk(halves[0], depth + 1); await runChunk(halves[1], depth + 1); return; }
      }
      throw error;
    }
    usedRoute = response.routeLabel || usedRoute;
    let parsed;
    try {
      parsed = parseTranslationResponse(response.text, chunk);
    } catch (error) {
      if (depth < 3) {
        const halves = splitChunk(chunk);
        if (halves) { await runChunk(halves[0], depth + 1); await runChunk(halves[1], depth + 1); return; }
      }
      throw error;
    }
    if (parsed.update.styleNotes || parsed.update.chapterSummary || parsed.update.overallSummary) {
      memory = mergeMemory(memory, parsed.update, null);
    }
    if (parsed.update.chapterSummary) finalUpdate.chapterSummary = parsed.update.chapterSummary;
    if (parsed.update.overallSummary) finalUpdate.overallSummary = parsed.update.overallSummary;
    if (parsed.update.styleNotes) finalUpdate.styleNotes = parsed.update.styleNotes;
    collected.push(...parsed.items);
    for (const block of parsed.missing) {
      await runChunk([block], Math.min(3, depth + 1));
    }
  }

  for (const chunk of planChunks(blocks, remote.chunk)) {
    await runChunk(chunk, 0);
  }

  if (finalUpdate.chapterSummary || finalUpdate.overallSummary || finalUpdate.styleNotes) {
    memory = mergeMemory(memory, finalUpdate, chapter);
  } else {
    memory = mergeMemory(memory, {}, chapter);
  }
  await browser.storage.local.set({ [storageKey]: memory });
  return {
    items: collected,
    route: usedRoute,
    memory: memoryStats(memory),
    chapterSummary: finalUpdate.chapterSummary || ''
  };
}

// ---------------------------------------------------------------------------
// Settings, keys, memory

async function handleBoot() {
  await loadStoredRemoteConfig();
  void refreshRemoteConfig().catch(() => {});
  const settings = await loadSettings();
  const metas = await loadKeysMeta();
  const accounts = await listKeyAccountIds();
  const keys = metas.map(meta => ({
    id: meta.id,
    provider: meta.provider,
    providerName: PROVIDERS[meta.provider]?.name || meta.provider,
    model: meta.model || PROVIDERS[meta.provider]?.defaultModel || '',
    account: meta.account || '',
    label: meta.label || '',
    enabled: meta.enabled !== false,
    hasKey: accounts.has(keyAccount(meta.id))
  }));
  const all = await storageGetAll();
  const memories = [];
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(STORE_MEMORY_PREFIX)) continue;
    memories.push(memorySummaryListItem(key.slice(STORE_MEMORY_PREFIX.length), value));
  }
  memories.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  let native = { ok: false, error: 'нет ответа' };
  try { native = await nativePing(); } catch (error) { native = { ok: false, error: error.message || String(error) }; }
  // Secret values stay in the Keychain; the popup only receives metadata and hasKey flags.
  return {
    settings,
    keys,
    memories,
    native,
    version: browser.runtime.getManifest().version,
    providers: PROVIDER_ORDER.map(id => {
      const meta = PROVIDERS[id];
      return { id, name: meta.name, defaultModel: meta.defaultModel, models: meta.models, keyHint: meta.keyHint, needsAccount: meta.needsAccount, keysUrl: meta.keysUrl };
    })
  };
}

async function handleKeyAdd(msg) {
  const providerId = String(msg.provider || '');
  const meta = PROVIDERS[providerId];
  if (!meta) throw new Error('Выберите провайдера.');
  const key = String(msg.key || '').trim();
  if (key.length < 8 || /\s/.test(key)) throw new Error('Ключ выглядит некорректно.');
  const detected = detectProvider(key);
  if (detected && detected !== providerId) throw new Error('Префикс ключа соответствует провайдеру ' + PROVIDERS[detected].name + '.');
  const account = meta.needsAccount ? String(msg.account || '').trim() : '';
  if (meta.needsAccount && !/^[a-f\d]{32}$/i.test(account)) throw new Error('Для Cloudflare нужен Account ID из 32 hex-символов.');
  const model = String(msg.model || '').trim() || meta.defaultModel;
  if (providerId === 'openrouter' && !model.endsWith(':free')) throw new Error('Для OpenRouter укажите бесплатную модель с суффиксом :free.');
  const list = await loadKeysMeta();
  if (list.some(item => item.provider === providerId && item.account === account && item.model === model)) {
    // Different key for the same provider+model is allowed; it becomes a fallback route.
  }
  const random = Array.from(crypto.getRandomValues(new Uint8Array(4)), b => b.toString(16).padStart(2, '0')).join('');
  const id = providerId + '-' + random;
  await nativeRequest({ type: 'keychain.set', account: keyAccount(id), value: key });
  keySecretCache.set(id, key);
  list.push({ id, provider: providerId, model, account, label: String(msg.label || '').slice(0, 60), enabled: true, addedAt: Date.now() });
  await saveKeysMeta(list);
  return { id };
}

async function handleKeyRemove(msg) {
  const id = String(msg.id || '');
  const list = await loadKeysMeta();
  const next = list.filter(item => item.id !== id);
  if (next.length !== list.length) await saveKeysMeta(next);
  keySecretCache.delete(id);
  try { await nativeRequest({ type: 'keychain.delete', account: keyAccount(id) }); } catch { /* meta already removed */ }
  return { ok: true };
}

async function handleKeyTest(msg) {
  const id = String(msg.id || '');
  const meta = (await loadKeysMeta()).find(item => item.id === id);
  if (!meta) throw new Error('Ключ не найден в списке.');
  const key = await getKeySecret(id, true);
  if (!key) throw new Error('Ключ не найден в связке ключей. Удалите запись и добавьте ключ заново.');
  const route = routeFor(meta.provider, key, meta.account, meta.model);
  const started = Date.now();
  const result = await callProvider(route, 'Reply with one word: ok', 16, { timeoutMs: 30_000 });
  const ms = Date.now() - started;
  return { ok: true, ms, model: result.model, sample: result.text.trim().slice(0, 40) };
}

async function handleSettingsSave(msg) {
  const current = await loadSettings();
  const patch = msg.patch && typeof msg.patch === 'object' ? msg.patch : {};
  const next = { ...current };
  if (typeof patch.sourceLanguage === 'string') next.sourceLanguage = patch.sourceLanguage.slice(0, 40) || 'auto';
  if (typeof patch.sfx === 'boolean') next.sfx = patch.sfx;
  await saveSettings(next);
  return { settings: next };
}

async function handleMemoryList() {
  const all = await storageGetAll();
  const memories = [];
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(STORE_MEMORY_PREFIX)) continue;
    memories.push(memorySummaryListItem(key.slice(STORE_MEMORY_PREFIX.length), value));
  }
  memories.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { memories };
}

async function handleMemoryGet(msg) {
  const key = String(msg.key || '');
  const storageKey = STORE_MEMORY_PREFIX + key;
  const all = await browser.storage.local.get(storageKey);
  return { key, memory: normalizeMemory(all[storageKey], ''), prompt: memoryForPrompt(all[storageKey] || {}) };
}

async function handleMemoryDelete(msg) {
  const key = String(msg.key || '');
  if (key) await browser.storage.local.remove(STORE_MEMORY_PREFIX + key);
  return { ok: true };
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Download a page image in the background (no page CORS/taint restrictions). */
async function handleFetchImage(msg) {
  const raw = String(msg.url || '');
  let url;
  try { url = new URL(raw); } catch { throw new Error('Некорректный адрес картинки.'); }
  if (url.protocol !== 'https:' || !url.hostname.includes('.') || /^(?:\d+\.|localhost$)|\.(?:local|internal)$/i.test(url.hostname) || url.username || url.password) {
    throw new Error('Адрес картинки не поддерживается.');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  let response;
  try {
    response = await fetch(url.href, { credentials: 'omit', redirect: 'follow', signal: controller.signal });
  } catch (error) {
    throw new Error(error && error.name === 'AbortError' ? 'Картинка не загрузилась вовремя.' : 'Не удалось скачать картинку.');
  } finally { clearTimeout(timer); }
  if (!response.ok) throw new Error('Сервер вернул HTTP ' + response.status + ' для картинки.');
  const type = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!/^image\/(?:jpeg|jpg|png|webp|avif|gif|bmp|heic|heif)$/.test(type)) throw new Error('Ответ сервера не является изображением.');
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > 25_000_000) throw new Error('Картинка слишком большая (больше 25 МБ).');
  const mime = type === 'image/jpg' ? 'image/jpeg' : type;
  return { dataUrl: 'data:' + mime + ';base64,' + arrayBufferToBase64(buffer) };
}

async function handleOcr(msg) {
  const image = String(msg.image || '');
  if (!image) throw new Error('Пустое изображение.');
  const languages = Array.isArray(msg.languages) ? msg.languages.filter(item => typeof item === 'string') : [];
  const result = await nativeRequest({ type: 'ocr', image, languages }, { timeoutMs: 20_000, retries: 1 });
  return { lines: Array.isArray(result.lines) ? result.lines : [], width: result.width || 0, height: result.height || 0 };
}

// ---------------------------------------------------------------------------
// Message router

async function handleMessage(message) {
  switch (message.type) {
    case 'mt-ping': return { native: await nativePing() };
    case 'mt-boot': return handleBoot();
    case 'mt-config-get': return handleConfigGet();
    case 'mt-config-refresh': return { config: await refreshRemoteConfig(true), url: REMOTE_CONFIG_URL };
    case 'mt-settings-get': return { settings: await loadSettings() };
    case 'mt-settings-save': return handleSettingsSave(message);
    case 'mt-key-add': return handleKeyAdd(message);
    case 'mt-key-remove': return handleKeyRemove(message);
    case 'mt-key-test': return handleKeyTest(message);
    case 'mt-memory-list': return handleMemoryList();
    case 'mt-memory-get': return handleMemoryGet(message);
    case 'mt-memory-delete': return handleMemoryDelete(message);
    case 'mt-ocr': return handleOcr(message);
    case 'mt-fetch-image': return handleFetchImage(message);
    case 'mt-translate-batch': return handleTranslateBatch(message);
    default: throw new Error('Неизвестный запрос: ' + message.type);
  }
}

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string' || !message.type.startsWith('mt-')) return false;
  handleMessage(message).then(
    result => sendResponse(result === undefined ? { ok: true } : result),
    error => sendResponse({
      error: error && error.message ? error.message : String(error),
      code: error && error.code, status: error && error.status, retryAt: error && error.retryAt
    })
  );
  return true;
});
