// Background service worker: owns the native bridge (Vision OCR + Keychain),
// provider calls, series memory and settings. Content scripts and popup talk
// to it through runtime messages.

const NATIVE_APP = 'application.id';
const STORE_KEYS = 'mt-keys';
const STORE_SETTINGS = 'mt-settings';
const STORE_MEMORY_PREFIX = 'mt-memory:';
const STORE_PROFILE_PREFIX = 'mt-profile:';
const STORE_CUSTOM_SITES = 'mt-custom-sites';
const STORE_SITE_CACHE = 'mt-site-cache';
const pendingProfiles = new Map();
// Tracks active/recent model translation work so optional series-profile
// generation waits for an idle moment and never competes for provider quota
// with the page the user is waiting for.
let activeTranslationJobs = 0;
let lastTranslationActivityAt = 0;
// Translation quality/speed priority: Gemini Flash with LOW thinking is fast
// and handles Russian literary style best; Groq is the fast fallback, etc.
const PROVIDER_PRIORITY = { gemini: 0, groq: 1, openrouter: 2, cloudflare: 3, cohere: 4 };
const DEFAULT_SETTINGS = { sourceLanguage: 'auto', sfx: false };

const keySecretCache = new Map();
const cooldowns = new Map();
const keyFailures = new Map();
// Remember the last key/provider that answered successfully and try it first
// next time (avoids paying for the same failing/oversized provider every batch).
let preferredKeyId = '';
const STORE_PROVIDER_HEALTH = 'mt-provider-health';
let providerHealthLoaded = false;

async function loadProviderHealth() {
  if (providerHealthLoaded) return;
  providerHealthLoaded = true;
  try {
    const data = await browser.storage.local.get(STORE_PROVIDER_HEALTH);
    const health = data && data[STORE_PROVIDER_HEALTH];
    if (!health || typeof health !== 'object') return;
    const savedAt = Number(health.savedAt) || 0;
    const age = Date.now() - savedAt;
    // Remember the working key across days/sessions: otherwise every new day
    // starts with the dead/slow provider again and wastes its timeout on every
    // first batch. Cooldowns are absolute timestamps and only apply while future.
    if (typeof health.preferredKeyId === 'string' && health.preferredKeyId && age < 7 * 24 * 60 * 60_000) {
      preferredKeyId = health.preferredKeyId;
    }
    const now = Date.now();
    if (health.cooldowns && typeof health.cooldowns === 'object') {
      for (const [id, until] of Object.entries(health.cooldowns)) {
        const value = Number(until);
        if (Number.isFinite(value) && value > now) cooldowns.set(id, Math.min(value, now + 10 * 60_000));
      }
    }
    if (age < 24 * 60 * 60_000 && health.failures && typeof health.failures === 'object') {
      for (const [id, count] of Object.entries(health.failures)) {
        const value = Number(count);
        if (Number.isFinite(value) && value > 0) keyFailures.set(id, Math.min(10, Math.round(value)));
      }
    }
  } catch { /* health persistence is optional */ }
}

function persistProviderHealth() {
  try {
    const now = Date.now();
    const cool = {};
    for (const [id, until] of cooldowns) if (Number(until) > now) cool[id] = Number(until);
    const failures = {};
    for (const [id, count] of keyFailures) if (count > 0) failures[id] = count;
    const saved = browser.storage.local.set({
      [STORE_PROVIDER_HEALTH]: { preferredKeyId, cooldowns: cool, failures, savedAt: now }
    });
    if (saved && typeof saved.catch === 'function') saved.catch(() => {});
  } catch { /* ignore storage errors */ }
}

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
      const currentVersion = browser.runtime.getManifest().version;
      if (!force && saved && saved.version === currentVersion && fetchedAt && Date.now() - fetchedAt < REMOTE_CONFIG_TTL_MS) {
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
      await browser.storage.local.set({ [STORE_REMOTE_CONFIG]: { fetchedAt: Date.now(), version: browser.runtime.getManifest().version, config: next } });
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

async function loadCustomSites() {
  try {
    const data = await browser.storage.local.get(STORE_CUSTOM_SITES);
    const list = data && data[STORE_CUSTOM_SITES];
    if (!Array.isArray(list)) return [];
    return list.filter(entry => entry && typeof entry.domain === 'string' && /^[a-z0-9][a-z0-9.-]{1,78}$/.test(entry.domain))
      .map(entry => ({
        domain: entry.domain,
        type: entry.type === 'novel' ? 'novel' : 'manga',
        selector: typeof entry.selector === 'string' ? entry.selector.slice(0, 300) : ''
      })).slice(0, 80);
  } catch { return []; }
}

async function saveCustomSites(list) {
  await browser.storage.local.set({ [STORE_CUSTOM_SITES]: list });
}

function normalizeCustomDomain(input) {
  let raw = String(input || '').trim();
  if (!raw) return '';
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = new URL(raw).hostname;
  } catch { return ''; }
  raw = raw.split('/')[0].split('?')[0].split('#')[0].split(':')[0].toLowerCase().replace(/\.$/, '');
  raw = raw.replace(/^www\./, '');
  return /^[a-z0-9][a-z0-9.-]{1,78}$/.test(raw) ? raw : '';
}

async function handleSiteAdd(msg) {
  const domain = normalizeCustomDomain(msg.domain);
  if (!domain) throw Object.assign(new Error('Введите корректный домен, например example.com.'), { status: 400 });
  const list = await loadCustomSites();
  const entry = {
    domain,
    type: (msg.siteType || msg.kind) === 'novel' ? 'novel' : 'manga',
    selector: typeof msg.selector === 'string' ? msg.selector.trim().slice(0, 300) : ''
  };
  const index = list.findIndex(item => item.domain === domain);
  if (index >= 0) list[index] = entry; else list.push(entry);
  if (list.length > 80) list.splice(0, list.length - 80);
  await saveCustomSites(list);
  return { sites: list };
}

async function handleSiteRemove(msg) {
  const domain = normalizeCustomDomain(msg.domain);
  const list = (await loadCustomSites()).filter(item => item.domain !== domain);
  await saveCustomSites(list);
  return { sites: list };
}

async function handleConfigGet() {
  await loadStoredRemoteConfig();
  // Return the cached config quickly; when it is stale try to refresh, but
  // never delay the page by more than ~2.5 seconds.
  await Promise.race([
    refreshRemoteConfig().catch(() => remoteConfig),
    sleep(2500).then(() => remoteConfig)
  ]);
  const base = remoteConfig || sanitizeRemoteConfig(null);
  const custom = await loadCustomSites();
  const sites = {
    ...base.sites,
    extraMangaDomains: [...(base.sites.extraMangaDomains || [])],
    extraNovelDomains: [...(base.sites.extraNovelDomains || [])],
    readerSelectors: { ...(base.sites.readerSelectors || {}) },
    novelSelectors: { ...(base.sites.novelSelectors || {}) }
  };
  for (const entry of custom) {
    const list = entry.type === 'novel' ? sites.extraNovelDomains : sites.extraMangaDomains;
    if (!list.includes(entry.domain)) list.push(entry.domain);
    if (entry.selector) {
      if (entry.type === 'novel') sites.novelSelectors[entry.domain] = entry.selector;
      else sites.readerSelectors[entry.domain] = entry.selector;
    }
  }
  return { config: { ...base, sites }, url: REMOTE_CONFIG_URL };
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

async function callModelWithFallback(prompt, maxTokens, options = {}) {
  const perCallTimeoutMs = Math.max(6000, Number(options.perCallTimeoutMs) || 20_000);
  const totalTimeoutMs = Math.max(perCallTimeoutMs, Number(options.totalTimeoutMs) || 45_000);
  const startedAt = Date.now();
  let budgetExhausted = false;
  await loadProviderHealth();
  const available = (await loadKeysMeta()).filter(meta => meta && meta.enabled !== false && PROVIDERS[meta.provider]);
  // A key that just answered successfully must stay first regardless of the
  // provider's nominal quality rank: trying a dead/slow provider first on every
  // batch burned 24 s of the timeout before reaching the working key. Keys of
  // the same working provider (e.g. the second Groq key) also go before other
  // providers, and keys that repeatedly timed out are penalised so a blocked
  // provider is not retried before the working one just because of its rank.
  let preferredMeta = available.find(meta => meta.id === preferredKeyId) || null;
  if (preferredMeta && (PROVIDER_PRIORITY[preferredMeta.provider] ?? 9) > 2) {
    // Do not stick to a slow weak fallback (Cloudflare/Cohere) when better
    // providers are configured; their cooldowns decide availability.
    preferredMeta = null;
    preferredKeyId = '';
  }
  const preferredProvider = preferredMeta ? preferredMeta.provider : '';
  const keyScore = meta => {
    let score = (PROVIDER_PRIORITY[meta.provider] ?? 9) * 10;
    if (meta.id === preferredKeyId) score -= 100;
    else if (preferredProvider && meta.provider === preferredProvider) score -= 50;
    score += Math.min(40, (keyFailures.get(meta.id) || 0) * 12);
    return score;
  };
  const ranked = available.map((meta, index) => ({ meta, index })).sort((a, b) => {
    const diff = keyScore(a.meta) - keyScore(b.meta);
    if (diff) return diff;
    return a.index - b.index;
  });
  const metas = ranked.map(entry => entry.meta);
  if (!metas.length) {
    throw Object.assign(new Error('Не добавлено ни одного API-ключа. Нажмите значок расширения рядом с адресной строкой Safari → «Ключи API».'), { code: 'no-keys' });
  }
  const errors = [];
  const truncatedKeys = [];
  let truncated = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (budgetExhausted) break;
    const now = Date.now();
    let attempted = 0;
    let nextWake = Infinity;
    for (const meta of metas) {
      const providerName = PROVIDERS[meta.provider].name;
      const cool = cooldowns.get(meta.id) || 0;
      if (cool > now) { nextWake = Math.min(nextWake, cool); continue; }
      const remaining = totalTimeoutMs - (Date.now() - startedAt);
      if (remaining < 1500) { budgetExhausted = true; break; }
      const key = await getKeySecret(meta.id).catch(() => null);
      if (!key) { errors.push(providerName + ': ключ не найден в связке ключей, добавьте его заново'); continue; }
      let route;
      try { route = routeFor(meta.provider, key, meta.account, meta.model); }
      catch (error) { errors.push(error.message); continue; }
      const label = providerName + ' · ' + route.model;
      attempted++;
      try {
        const result = await callProvider(route, prompt, maxTokens, { timeoutMs: Math.min(perCallTimeoutMs, remaining) });
        // Keys that rejected this request as too large are skipped for the
        // next batches (they stay eligible if this was the only working route).
        for (const keyId of truncatedKeys) cooldowns.set(keyId, Date.now() + 90_000);
        keyFailures.delete(meta.id);
        if (!options.lockPreferred && (PROVIDER_PRIORITY[meta.provider] ?? 9) <= 2) preferredKeyId = meta.id;
        persistProviderHealth();
        return { ...result, routeLabel: label, provider: meta.provider, keyId: meta.id };
      } catch (error) {
        if (error.status === 429) {
          const wait = Math.min(120_000, Math.max(4000, error.retryAfter || 12_000));
          cooldowns.set(meta.id, Date.now() + wait);
          nextWake = Math.min(nextWake, Date.now() + wait);
        }
        if (error.status === 413 || error.code === 'truncated') {
          // This model/key cannot take a request of this size (for example Groq's
          // free tokens-per-minute cap). Keep trying other providers; only apply
          // a cooldown if a different provider succeeds (so the chunk-splitting
          // fallback can still retry this key when every provider was too small).
          truncated = true;
          truncatedKeys.push(meta.id);
          errors.push(label + ': запрос слишком большой для этой модели/тарифа');
          continue;
        }
        if (error.status === 401 || error.status === 402 || error.status === 403 || error.status === 404) {
          cooldowns.set(meta.id, Date.now() + 10 * 60_000);
        } else if (error.status >= 500 || error.code === 'timeout') {
          const failures = (keyFailures.get(meta.id) || 0) + 1;
          keyFailures.set(meta.id, failures);
          const wait = Math.min(120_000, 15_000 * Math.pow(2, failures - 1));
          cooldowns.set(meta.id, Date.now() + wait);
          nextWake = Math.min(nextWake, Date.now() + wait);
        }
        errors.push(label + ': ' + (error.message || 'ошибка запроса'));
      }
    }
    if (budgetExhausted) break;
    if (attempted === 0 && nextWake !== Infinity && nextWake - Date.now() <= 25_000) {
      const wait = Math.max(600, nextWake - Date.now() + 150);
      if (Date.now() + wait - startedAt > totalTimeoutMs) { budgetExhausted = true; break; }
      await sleep(wait);
      continue;
    }
    if (attempted === 0 && nextWake !== Infinity) {
      persistProviderHealth();
      throw Object.assign(new Error('Все ключи сейчас на паузе из-за лимитов API. Повторите через ' + Math.ceil((nextWake - Date.now()) / 1000) + ' с.'), { code: 'cooldown', retryAt: nextWake, details: errors });
    }
    break;
  }
  persistProviderHealth();
  if (truncated) {
    throw Object.assign(
      new Error('Запрос оказался слишком большим для доступных моделей и тарифов. ' + errors.slice(0, 3).join(' ')),
      { code: 'truncated', status: 413, details: errors }
    );
  }
  const summary = errors.slice(0, 3).join(' ');
  throw Object.assign(new Error(summary ? 'Не удалось получить перевод. ' + summary : 'Нет доступных ключей для перевода.'), { code: 'all-failed', details: errors });
}

// ---------------------------------------------------------------------------
// Translation batch

// Drafts containing these markers are sent through one extra literary editor
// pass (systemic anti-machine-translation gate, not a single-phrase fix).
const MACHINE_STYLE_RE = /функционир|осуществля|эссенци|производящ|сбор(?:а|у|ом)?\s+(?:огня|энергии|ци|сил)|перестают\s+функционир|перестаёт\s+функционир|перестал[аи]?\s+функционир|являет(?:ся|ются)\s+(?:человек|существо|он|она|они|это)|(?:^|[^а-яё])данн(?:ый|ая|ое|ые)(?:[^а-яё]|$)/i;

function buildLiteraryEditPrompt(items, chunk, profileText) {
  const sourceById = new Map(chunk.map(block => [block.id, block.text]));
  const drafts = items.map(item => ({
    id: item.id,
    original: sourceById.get(item.id) || '',
    draft: item.ru,
    kind: item.kind || 'speech'
  }));
  const parts = [
    [
      'Ты — старший литературный редактор русского издания манги, манхвы, маньхуа и веб-новелл. Перед тобой черновые переводы реплик. Перепиши их так, чтобы они звучали как живой литературный русский в профессиональном издании, а не как машинный перевод.',
      'Главное: переводи по смыслу и контексту сцены, а не пословно. Убирай кальки с английского, канцеляризмы, отглагольные существительные, лишние местоимения и связки. Если черновик звучит машинно — перепиши всю фразу естественно, сохранив смысл, эмоции, тон, имена и термины.',
      'Запрещённые машинные обороты: «функционировать» о человеке, теле, энергии, душе, организме (по смыслу — «работать», «действовать», «жить», «угасать», «терять силу»), «осуществлять», «производить», «является» вместо «это/—», «данный», «в рамках», «с целью», «эссенция» вместо «сущность», «сбор огня/энергии/ци» вместо «собирать/накапливать огонь/энергию/ци», «искра» там, где по смыслу не искра. Это примеры принципа: любая неестественная калька заменяется живой русской формулировкой.',
      'Сохраняй краткость для облачков: реплика должна легко помещаться в то же облачко. Не добавляй пояснений от себя, не пересказывай, не меняй факты. Сохрани id и kind.',
      'Верни только валидный JSON без markdown: {"translations":[{"id":"...","ru":"...","kind":"..."}]}'
    ].join('\n')
  ];
  if (profileText) parts.push(profileText);
  parts.push('ЧЕРНОВИКИ ДЛЯ РЕДАКТУРЫ (JSON):\n' + JSON.stringify({ replicas: drafts }));
  return parts.join('\n\n');
}

async function editLiteraryChunk(items, chunk, profileText) {
  const prompt = buildLiteraryEditPrompt(items, chunk, profileText);
  const chars = items.reduce((sum, item) => sum + String(item.ru || '').length, 0);
  const maxTokens = Math.min(4096, Math.max(700, Math.ceil(chars * 0.75 + items.length * 22 + 260)));
  const response = await callModelWithFallback(prompt, maxTokens);
  const parsed = parseTranslationResponse(response.text, items.map(item => ({ id: item.id, text: '' })));
  const edited = new Map(parsed.items.map(item => [item.id, item]));
  return items.map(item => {
    const next = edited.get(item.id);
    return next && next.ru ? { ...item, ru: next.ru, kind: next.kind || item.kind } : item;
  });
}

async function handleTranslateBatch(msg) {
  activeTranslationJobs++;
  lastTranslationActivityAt = Date.now();
  try {
    return await handleTranslateBatchInner(msg);
  } finally {
    lastTranslationActivityAt = Date.now();
    activeTranslationJobs = Math.max(0, activeTranslationJobs - 1);
  }
}

// Safari on iOS drops a runtime.sendMessage response that stays open for more
// than ~30 seconds (observed as "Фоновая часть расширения не вернула ответ"),
// even when the work is still running and would succeed a few seconds later.
// Long model calls therefore run as a short-polled background job: start
// returns a job id immediately, and the content script polls `pending` until
// the result/error is ready. Frequent polls also keep the non-persistent
// background page alive during the request.
const translateJobs = new Map();
let translateJobSeq = 0;

function startTranslateJob(msg) {
  const id = 'tj' + (++translateJobSeq).toString(36) + '-' + Date.now().toString(36);
  const job = { id, state: 'pending', startedAt: Date.now() };
  translateJobs.set(id, job);
  handleTranslateBatch(msg).then(
    result => {
      job.state = 'done';
      job.result = result;
      job.finishedAt = Date.now();
      const cleanup = setTimeout(() => { if (translateJobs.get(id) === job) translateJobs.delete(id); }, 120_000);
      if (cleanup && typeof cleanup.unref === 'function') cleanup.unref();
    },
    error => {
      job.state = 'error';
      job.error = error || new Error('Ошибка перевода.');
      job.finishedAt = Date.now();
      const cleanup = setTimeout(() => { if (translateJobs.get(id) === job) translateJobs.delete(id); }, 120_000);
      if (cleanup && typeof cleanup.unref === 'function') cleanup.unref();
    }
  );
  return { jobId: id };
}

function pollTranslateJob(msg) {
  const id = typeof msg.jobId === 'string' ? msg.jobId : '';
  const job = translateJobs.get(id);
  if (!job) {
    throw Object.assign(new Error('Задача перевода потерялась, повторяю запрос.'), { code: 'job-lost' });
  }
  if (job.state === 'pending') return { pending: true };
  translateJobs.delete(id);
  if (job.state === 'error') {
    const error = job.error || {};
    throw Object.assign(new Error(error.message || 'Ошибка перевода.'), {
      code: error.code, status: error.status, retryAt: error.retryAt, details: error.details
    });
  }
  return job.result || { items: [], route: '' };
}

async function handleTranslateBatchInner(msg) {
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
  if (msg.resetChapterSummary && chapter.url) {
    // A new translation run clears only this chapter's previous running summary.
    memory.chapters = memory.chapters.filter(item => item.url !== chapter.url);
  }
  const collected = [];
  const finalUpdate = { chapterSummary: '', overallSummary: '', styleNotes: '' };
  let usedRoute = '';
  const chunkErrors = [];

  // Persistent series profile (genre, setting, canonical terms/characters). It
  // is built once on the first encounter and reused for every later chapter.
  let profile = null;
  try {
    const profileKey = STORE_PROFILE_PREFIX + seriesKey;
    const profileData = await browser.storage.local.get(profileKey);
    profile = profileData[profileKey] || null;
  } catch { /* translation still works without a profile */ }
  const profileText = profile ? profileForPrompt(profile) : '';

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
      profileText,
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
    let chunkItems = parsed.items;
    const flagged = chunkItems.filter(item => MACHINE_STYLE_RE.test(item.ru || ''));
    if (flagged.length) {
      try {
        // Edit only the machine-sounding fragments, not the whole batch.
        const editedFlagged = await editLiteraryChunk(flagged, chunk, profileText);
        const editedById = new Map(editedFlagged.map(item => [item.id, item]));
        chunkItems = chunkItems.map(item => {
          const next = editedById.get(item.id);
          return next && next.ru ? { ...item, ru: next.ru, kind: next.kind || item.kind } : item;
        });
      } catch { /* keep the draft if the editor pass fails */ }
    }
    collected.push(...chunkItems);
    if (parsed.missing.length && depth < 3) {
      // Retry all omitted blocks in one request instead of one request per block.
      try {
        await runChunk(parsed.missing, depth + 1);
      } catch (error) {
        if (parsed.missing.length > 1) {
          for (const block of parsed.missing) {
            try { await runChunk([block], depth + 1); } catch { /* leave for another attempt */ }
          }
        }
      }
    }
  }

  for (const chunk of planChunks(blocks, remote.chunk)) {
    try {
      await runChunk(chunk, 0);
    } catch (error) {
      chunkErrors.push(error);
      // If some earlier chunks of this request already produced translations,
      // keep them and let the content script retry only the missing blocks.
      if (!collected.length) throw error;
    }
  }

  // Accumulate the chapter summary across the sequential batches of one
  // chapter instead of overwriting it with only the last 20-30 fragments.
  const existingChapter = chapter.url ? memory.chapters.find(item => item.url === chapter.url) : null;
  if (existingChapter && existingChapter.summary && finalUpdate.chapterSummary) {
    const prev = String(existingChapter.summary).trim();
    const next = String(finalUpdate.chapterSummary).trim();
    if (!prev.includes(next)) finalUpdate.chapterSummary = (prev + ' ' + next).slice(0, 1500);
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
    chapterSummary: finalUpdate.chapterSummary || '',
    partialError: chunkErrors.length ? String(chunkErrors[0] && chunkErrors[0].message || chunkErrors[0]) : ''
  };
}

// ---------------------------------------------------------------------------
// Series profile (created once per series, includes Wikipedia research)

function cleanProfileSeriesKey(value) {
  return typeof value === 'string' ? value.trim().slice(0, 200) : '';
}

async function fetchWithTimeout(url, timeoutMs, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { credentials: 'omit', signal: controller.signal, ...options });
  } finally { clearTimeout(timer); }
}

async function wikiResearch(seriesTitle) {
  const query = String(seriesTitle || '').replace(/\s*[-–—:|].*$/, '').replace(/\b(chapter|ch\.?|episode|vol\.?)\b.*$/i, '').trim().slice(0, 120);
  if (!query) return { text: '', sources: [] };
  try {
    const searchUrl = 'https://en.wikipedia.org/w/api.php?action=query&list=search&srlimit=2&format=json&srsearch=' + encodeURIComponent(query);
    const res = await fetchWithTimeout(searchUrl, 4500, { headers: { Accept: 'application/json' } });
    if (!res.ok) return { text: '', sources: [] };
    const data = await res.json();
    const hits = Array.isArray(data && data.query && data.query.search) ? data.query.search : [];
    if (!hits.length) return { text: '', sources: [] };
    const title = String(hits[0].title || '').slice(0, 160);
    if (!title) return { text: '', sources: [] };
    const summaryUrl = 'https://en.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(title.replace(/ /g, '_'));
    let extract = '';
    try {
      const summaryRes = await fetchWithTimeout(summaryUrl, 4500, { headers: { Accept: 'application/json' } });
      if (summaryRes.ok) {
        const summary = await summaryRes.json();
        extract = typeof summary.extract === 'string' ? summary.extract : '';
      }
    } catch { /* search snippet is still useful */ }
    if (!extract) {
      const snippet = hits.map(hit => String(hit.snippet || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).join(' ');
      extract = snippet;
    }
    return {
      text: [title, extract].filter(Boolean).join(': ').slice(0, 3000),
      sources: [{ title, url: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(title.replace(/ /g, '_')) }]
    };
  } catch { return { text: '', sources: [] }; }
}

function ensureSeriesProfile(seriesKey, info) {
  const key = cleanProfileSeriesKey(seriesKey);
  if (!key) return Promise.reject(Object.assign(new Error('Не указан ключ серии для профиля.'), { status: 400 }));
  if (pendingProfiles.has(key)) return pendingProfiles.get(key);
  const storageKey = STORE_PROFILE_PREFIX + key;
  const job = (async () => {
    const stored = await browser.storage.local.get(storageKey).catch(() => ({}));
    if (stored && stored[storageKey] && stored[storageKey].version === 1) return stored[storageKey];
    // Optional profile building yields to active/recent page translation.
    const idleStarted = Date.now();
    while (activeTranslationJobs > 0 || Date.now() - lastTranslationActivityAt < 8000) {
      if (Date.now() - idleStarted > 180_000) break;
      await sleep(1000);
    }
    const seriesTitle = typeof info.seriesTitle === 'string' ? info.seriesTitle.trim().slice(0, 180) : '';
    const profileInfo = {
      seriesKey: key,
      seriesTitle,
      description: typeof info.description === 'string' ? info.description.trim().slice(0, 1600) : '',
      heading: typeof info.heading === 'string' ? info.heading.trim().slice(0, 300) : '',
      ogTitle: typeof info.ogTitle === 'string' ? info.ogTitle.trim().slice(0, 180) : '',
      domain: typeof info.domain === 'string' ? info.domain.trim().slice(0, 120) : '',
      url: typeof info.url === 'string' ? info.url.trim().slice(0, 400) : ''
    };
    let research = { text: '', sources: [] };
    try { research = await wikiResearch(seriesTitle || profileInfo.ogTitle); } catch { /* ignore */ }
    let rawProfile = null;
    try {
      const prompt = buildSeriesProfilePrompt(profileInfo, research.text);
      const response = await callModelWithFallback(prompt, 3000, { perCallTimeoutMs: 12_000, totalTimeoutMs: 14_000, lockPreferred: true });
      rawProfile = extractJsonObject(response.text);
    } catch { /* deterministic genre profile below */ }
    const profile = sanitizeSeriesProfile(rawProfile, profileInfo, research);
    await browser.storage.local.set({ [storageKey]: profile }).catch(() => {});
    return profile;
  })();
  const tracked = job.finally(() => pendingProfiles.delete(key));
  pendingProfiles.set(key, tracked);
  return tracked;
}

async function handleProfileEnsure(msg) {
  const key = cleanProfileSeriesKey(msg.seriesKey);
  if (!key) throw Object.assign(new Error('Не указан ключ серии для профиля.'), { status: 400 });
  const storageKey = STORE_PROFILE_PREFIX + key;
  const stored = await browser.storage.local.get(storageKey).catch(() => ({}));
  if (stored && stored[storageKey] && stored[storageKey].version === 1) {
    return { profile: stored[storageKey] };
  }
  // Start the job and answer within a few seconds. On a slow network the
  // profile keeps building in the background and is saved for next time;
  // the page translation must never wait on optional Wikipedia/LLM research.
  const job = ensureSeriesProfile(key, msg);
  return Promise.race([
    job.then(profile => ({ profile })).catch(() => ({ queued: true })),
    sleep(6000).then(() => ({ queued: true }))
  ]);
}

async function handleProfileGet(msg) {
  const key = cleanProfileSeriesKey(msg.seriesKey);
  if (!key) return { profile: null };
  const data = await browser.storage.local.get(STORE_PROFILE_PREFIX + key).catch(() => ({}));
  return { profile: data[STORE_PROFILE_PREFIX + key] || null };
}

// ---------------------------------------------------------------------------
// Whole-page website text translation (menus, buttons, descriptions, chapter
// lists) — independent from manga/novel pipelines and memory.

async function loadSiteCache() {
  try {
    const data = await browser.storage.local.get(STORE_SITE_CACHE);
    const cache = data && data[STORE_SITE_CACHE];
    return cache && typeof cache === 'object' && !Array.isArray(cache) ? cache : {};
  } catch { return {}; }
}

function buildSiteTranslatePrompt(batch) {
  return [
    'Ты — профессиональный локализатор веб-сайтов и читалок комиксов/манги. Переведи на русский язык тексты интерфейса страницы (меню, кнопки, заголовки, описания, названия глав, подписи, подсказки).',
    'Если исходный текст на китайском, корейском или японском — переводи целые фразы по смыслу, а не посимвольно; используй естественные русские названия жанров и кнопок («Читать», «Подписаться», «Глава 12», «Маньхуа», «Манхва», «Манга»). Переводи по смыслу, кратко и естественно, как в локализованном русском интерфейсе.',
    'Сохраняй имена собственные, названия произведений и бренды. Не добавляй пояснений, не пересказывай, не меняй смысл. Если строка — только число, символ, URL или уже русский текст, верни её без изменений. Каждую строку переводи отдельно, с учётом её роли в интерфейсе.',
    'Верни только валидный JSON без markdown: {"translations":[{"id":"...","ru":"..."}]}'
  ].join('\n') + '\n\nСТРОКИ (JSON):\n' + JSON.stringify({ items: batch });
}

async function translateSiteBatch(batch, depth = 0) {
  const chars = batch.reduce((sum, item) => sum + item.text.length, 0);
  const maxTokens = Math.min(4096, Math.max(600, Math.ceil(chars * 0.8 + batch.length * 14 + 220)));
  let response;
  try {
    response = await callModelWithFallback(buildSiteTranslatePrompt(batch), maxTokens);
  } catch (error) {
    if ((error.code === 'truncated' || error.code === 'response-format') && batch.length > 1 && depth < 3) {
      const half = Math.ceil(batch.length / 2);
      const a = await translateSiteBatch(batch.slice(0, half), depth + 1);
      const b = await translateSiteBatch(batch.slice(half), depth + 1);
      return { items: [...a.items, ...b.items], route: a.route || b.route };
    }
    throw error;
  }
  let data;
  try {
    data = extractJsonObject(response.text);
  } catch {
    if (batch.length > 1 && depth < 3) {
      const half = Math.ceil(batch.length / 2);
      const a = await translateSiteBatch(batch.slice(0, half), depth + 1);
      const b = await translateSiteBatch(batch.slice(half), depth + 1);
      return { items: [...a.items, ...b.items], route: a.route || b.route };
    }
    throw Object.assign(new Error('Сервис вернул не JSON при переводе сайта.'), { code: 'response-format' });
  }
  const wanted = new Set(batch.map(item => item.id));
  const found = new Map();
  if (data && Array.isArray(data.translations)) {
    for (const item of data.translations) {
      if (!item || typeof item.id !== 'string' || !wanted.has(item.id)) continue;
      const ru = typeof item.ru === 'string' ? item.ru.trim() : '';
      if (!ru || found.has(item.id)) continue;
      found.set(item.id, ru);
    }
  }
  let remaining = batch.filter(item => !found.has(item.id));
  if (remaining.length && depth < 2) {
    // Retry only the omitted strings (split in half for larger gaps).
    const mid = Math.ceil(remaining.length / 2);
    const parts = remaining.length > 12 ? [remaining.slice(0, mid), remaining.slice(mid)] : [remaining];
    for (const part of parts) {
      if (!part.length) continue;
      try {
        const sub = await translateSiteBatch(part, depth + 1);
        for (const item of sub.items) if (item && item.id && item.ru) found.set(item.id, item.ru);
      } catch { /* try the other part */ }
    }
    remaining = batch.filter(item => !found.has(item.id));
  }
  if (remaining.length && found.size === 0) {
    throw Object.assign(new Error('Сервис не перевёл строки сайта.'), { code: 'response-format' });
  }
  const items = batch.filter(item => found.has(item.id)).map(item => ({ id: item.id, ru: found.get(item.id) }));
  return { items, route: response.routeLabel || '' };
}

async function handleSiteTranslate(msg) {
  const rawItems = Array.isArray(msg.items) ? msg.items : [];
  const items = [];
  const seen = new Set();
  for (const entry of rawItems.slice(0, 120)) {
    if (!entry || typeof entry.id !== 'string' || typeof entry.text !== 'string') continue;
    const text = entry.text.replace(/\s+/g, ' ').trim().slice(0, 1800);
    if (!text || seen.has(entry.id)) continue;
    seen.add(entry.id);
    items.push({ id: entry.id.slice(0, 40), text });
  }
  if (!items.length) return { translations: [], route: '' };
  const cache = await loadSiteCache();
  const results = new Map();
  const missing = [];
  for (const item of items) {
    const cached = cache[item.text];
    if (typeof cached === 'string' && cached) results.set(item.id, cached);
    else missing.push(item);
  }
  let route = '';
  // Split missing strings into compact batches (<= 80 strings / 4000 chars),
  // matching the content script so one page chunk is one model round-trip.
  const batches = [];
  let current = [], size = 0;
  for (const item of missing) {
    if (current.length && (current.length >= 80 || size + item.text.length > 4000)) {
      batches.push(current); current = []; size = 0;
    }
    current.push(item); size += item.text.length;
  }
  if (current.length) batches.push(current);
  for (const batch of batches) {
    const translated = await translateSiteBatch(batch, 0);
    route = translated.route || route;
    const textById = new Map(batch.map(entry => [entry.id, entry.text]));
    for (const item of translated.items) {
      results.set(item.id, item.ru);
      const sourceText = textById.get(item.id);
      if (sourceText && item.ru && item.ru !== sourceText && item.ru.length <= 1800) cache[sourceText] = item.ru;
    }
  }
  // Persist a bounded cache to speed up menus and repeated pages.
  const keys = Object.keys(cache);
  if (keys.length > 1500) for (const key of keys.slice(0, keys.length - 1500)) delete cache[key];
  await browser.storage.local.set({ [STORE_SITE_CACHE]: cache }).catch(() => {});
  return {
    // Missing items are omitted (not replaced with source) so the content
    // script can report the failure and retry instead of leaving Chinese text
    // marked as translated.
    translations: items.filter(item => results.has(item.id)).map(item => ({ id: item.id, ru: results.get(item.id) })),
    route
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
  const logData = await browser.storage.local.get(STORE_LAST_LOG).catch(() => ({}));
  const lastLog = logData && logData[STORE_LAST_LOG] ? logData[STORE_LAST_LOG] : null;
  // Secret values stay in the Keychain; the popup only receives metadata and hasKey flags.
  return {
    settings,
    keys,
    memories,
    customSites: await loadCustomSites(),
    native,
    lastLogUrl: lastLog && typeof lastLog.url === 'string' ? lastLog.url : '',
    lastLogAt: lastLog && Number(lastLog.at) || 0,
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
  const fingerprint = stableId(providerId + '|' + key);
  const id = providerId + '-' + randomHex(4);
  await nativeRequest({ type: 'keychain.set', account: keyAccount(id), value: key });
  keySecretCache.set(id, key);
  list.push({ id, provider: providerId, model, account, label: String(msg.label || '').slice(0, 60), enabled: true, addedAt: Date.now(), fp: fingerprint });
  await saveKeysMeta(list);
  return { id };
}

function randomHex(bytes = 4) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// Import keys from the old userscript's files (manga-translator-keys.json,
// API-KEYS.txt, .env). Accepts flat JSON objects and NAME=value / NAME: value lines.

function collectLegacyKeyValues(source) {
  const text = String(source || '').slice(0, 200_000);
  const values = {};
  try {
    const parsed = JSON.parse(text.trim());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [name, value] of Object.entries(parsed)) {
        if (typeof value === 'string' && value.trim()) values[name.trim()] = value.trim();
      }
    }
  } catch { /* not JSON; parse as text below */ }
  const namePattern = /\b([A-Z][A-Z0-9_]*(?:_API_KEY(?:_\d+)?|_ACCOUNT_ID(?:_\d+)?))\b/g;
  const rows = text.split(/\r?\n/);
  for (const [index, line] of rows.entries()) {
    namePattern.lastIndex = 0;
    let match;
    while ((match = namePattern.exec(line))) {
      const name = match[1];
      if (values[name]) continue;
      const after = line.slice(match.index + name.length);
      let value = '';
      const inline = after.match(/^\s*[:=]\s*[`"']?([A-Za-z0-9_.+/=-]{8,512})[`"']?/);
      if (inline) value = inline[1];
      else if (/^\s*$/.test(after)) {
        const below = (rows[index + 1] || '').match(/^\s*[^:]{1,24}:\s*[`"']?([A-Za-z0-9_.+/=-]{8,512})[`"']?\s*$/);
        if (below) value = below[1];
      }
      if (/^[\w.+/=-]{8,512}$/.test(value)) values[name] = value;
    }
  }
  // Old TXT reports often mention the Cloudflare account as "Account ID: <32 hex>"
  // instead of CLOUDFLARE_ACCOUNT_ID. Pick such hex tokens in order of appearance.
  const accountNames = Object.keys(values).filter(name => /^CLOUDFLARE_ACCOUNT_ID(_\d+)?$/.test(name));
  if (!accountNames.length) {
    const hexes = [];
    for (const match of text.matchAll(/\b[a-f\d]{32}\b/gi)) {
      const value = match[0].toLowerCase();
      if (!hexes.includes(value)) hexes.push(value);
    }
    const keyNames = Object.keys(values)
      .filter(name => /^CLOUDFLARE_API_KEY(_\d+)?$/.test(name))
      .sort((a, b) => keySlotNumber(a, 'CLOUDFLARE') - keySlotNumber(b, 'CLOUDFLARE'));
    keyNames.forEach((name, index) => {
      if (hexes[index]) values[name.replace('API_KEY', 'ACCOUNT_ID')] = hexes[index];
    });
  }
  return values;
}

function keySlotNumber(name, prefix) {
  const suffix = name.replace(prefix + '_API_KEY', '');
  return suffix ? Number(suffix.slice(1)) : 1;
}

async function handleKeysImport(msg) {
  const values = collectLegacyKeyValues(msg.text);
  const list = await loadKeysMeta();
  const fingerprints = new Set(list.map(item => item.fp).filter(Boolean));
  const summary = {};
  let added = 0, skipped = 0;
  for (const prefix of ['GROQ', 'GEMINI', 'CLOUDFLARE', 'OPENROUTER', 'COHERE']) {
    const providerId = prefix.toLowerCase();
    const meta = PROVIDERS[providerId];
    const names = Object.keys(values)
      .filter(name => new RegExp('^' + prefix + '_API_KEY(_\\d+)?$').test(name))
      .sort((a, b) => keySlotNumber(a, prefix) - keySlotNumber(b, prefix));
    for (const name of names) {
      const key = values[name];
      const suffix = name.replace(prefix + '_API_KEY', ''); // '' or '_2'
      const account = providerId === 'cloudflare' ? (values[prefix + '_ACCOUNT_ID' + suffix] || '') : '';
      if (!/^[\w.+/=-]{16,512}$/.test(key) || /\s/.test(key)) { skipped++; continue; }
      const detected = detectProvider(key);
      if (detected && detected !== providerId) { skipped++; continue; }
      if (meta.needsAccount && !/^[a-f\d]{32}$/i.test(account)) { skipped++; continue; }
      const fingerprint = stableId(providerId + '|' + key);
      if (fingerprints.has(fingerprint)) { skipped++; continue; }
      const id = providerId + '-' + randomHex(4);
      try {
        await nativeRequest({ type: 'keychain.set', account: keyAccount(id), value: key });
      } catch { skipped++; continue; }
      keySecretCache.set(id, key);
      const slot = suffix ? suffix.replace('_', '') : '';
      list.push({
        id, provider: providerId, model: meta.defaultModel, account,
        label: slot ? 'ключ ' + slot : '', enabled: true, addedAt: Date.now(), fp: fingerprint
      });
      fingerprints.add(fingerprint);
      added++;
      summary[meta.name] = (summary[meta.name] || 0) + 1;
    }
  }
  if (added) await saveKeysMeta(list);
  return { added, skipped, summary };
}

// ---------------------------------------------------------------------------
// Diagnostic log upload (paste service) — no secrets, only stage/timing/error lines.

const STORE_LAST_LOG = 'mt-last-log';

function sanitizeLogText(value) {
  return String(value || '').slice(0, 60_000)
    .replace(/(gsk_|sk-or-v1-|AIza)[A-Za-z0-9_\-./+=]{6,}/g, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9_\-./+=]+/gi, '$1***')
    .replace(/((?:api[_-]?key|token|password|authorization|secret)\s*[:=]\s*)[^\s"']+/gi, '$1***');
}

async function handleLogUpload(msg) {
  const metas = await loadKeysMeta();
  const remoteData = await browser.storage.local.get(STORE_REMOTE_CONFIG).catch(() => ({}));
  const remoteSaved = remoteData && remoteData[STORE_REMOTE_CONFIG];
  const header = [
    'Manga Translator ' + browser.runtime.getManifest().version,
    'time: ' + new Date().toISOString(),
    'note: ' + sanitizeLogText(msg.note || '').slice(0, 200),
    'keys: ' + metas.length + ' [' + [...new Set(metas.map(item => item.provider))].join(', ') + ']',
    'remoteConfigFetchedAt: ' + (remoteSaved && remoteSaved.fetchedAt ? new Date(remoteSaved.fetchedAt).toISOString() : 'never'),
    ''
  ].join('\n');
  const body = header + sanitizeLogText(msg.text);
  const topic = (remoteConfig && remoteConfig.logs && remoteConfig.logs.ntfyTopic) || DEFAULT_REMOTE_CONFIG.logs.ntfyTopic;
  const errors = [];
  let channelSent = false;
  // 1) Private-ish ntfy topic the maintainer can poll without asking for a link.
  // Safari extension fetch requests carry Origin: safari-web-extension://…,
  // and ntfy.sh rejects such browser origins with HTTP 403. Post through the
  // native Swift handler first (URLSession sends no Origin), then fall back to
  // browser fetch for older native builds.
  try {
    const native = await nativeRequest({
      type: 'uploadLog',
      topic,
      title: 'MangaTranslator log',
      body
    }, { timeoutMs: 22_000, retries: 0 });
    if (native && native.ok) channelSent = true;
    else throw new Error('native upload failed');
  } catch (nativeError) {
    errors.push('native: ' + String(nativeError && nativeError.message || nativeError));
    try {
      const res = await fetch('https://ntfy.sh/' + encodeURIComponent(topic), {
        method: 'POST',
        headers: { Title: 'MangaTranslator log', Tags: 'memo', 'Content-Type': 'text/plain; charset=utf-8' },
        body
      });
      if (!res.ok) throw new Error('ntfy ' + res.status);
      channelSent = true;
    } catch (error) { errors.push(String(error && error.message || error)); }
  }
  // 2) Public paste link shown to the user (short URL).
  let link = '';
  const pasteAttempts = [
    async () => {
      const res = await fetch('https://dpaste.com/api/v2/', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'content=' + encodeURIComponent(body) + '&syntax=text&expiry_days=14'
      });
      if (!res.ok) throw new Error('dpaste ' + res.status);
      const url = (await res.text()).trim();
      if (!/^https:\/\/\S+$/.test(url)) throw new Error('dpaste: неожиданный ответ');
      return url;
    },
    async () => {
      const res = await fetch('https://paste.rs/', { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body });
      if (!res.ok) throw new Error('paste.rs ' + res.status);
      const url = (await res.text()).trim();
      if (!/^https:\/\/\S+$/.test(url)) throw new Error('paste.rs: неожиданный ответ');
      return url;
    }
  ];
  for (const attempt of pasteAttempts) {
    try { link = await attempt(); break; }
    catch (error) { errors.push(String(error && error.message || error)); }
  }
  if (!channelSent && !link) throw new Error('Не удалось отправить лог: ' + errors.join('; '));
  const shown = link || ('https://ntfy.sh/' + topic);
  await browser.storage.local.set({ [STORE_LAST_LOG]: { url: shown, at: Date.now() } });
  return { url: shown, channel: channelSent };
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

function sniffImageMime(bytes) {
  const at = (offset, signature) => signature.every((byte, i) => bytes[offset + i] === byte);
  if (at(0, [0xFF, 0xD8, 0xFF])) return 'image/jpeg';
  if (at(0, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) return 'image/png';
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp';
  if (at(0, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (at(4, [0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])) return 'image/avif';
  if (at(0, [0x42, 0x4D])) return 'image/bmp';
  return '';
}

/** Download a page image in the background (no page CORS/taint restrictions). */
async function handleFetchImage(msg) {
  const raw = String(msg.url || '');
  let url;
  try { url = new URL(raw); } catch { throw new Error('Некорректный адрес картинки.'); }
  if (url.protocol !== 'https:' || !url.hostname.includes('.') || /^(?:\d+\.|localhost$)|\.(?:local|internal)$/i.test(url.hostname) || url.username || url.password) {
    throw new Error('Адрес картинки не поддерживается.');
  }
  const referrer = typeof msg.referrer === 'string' && /^https:\/\//i.test(msg.referrer) ? msg.referrer : '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9_000);
  let response;
  try {
    const baseOptions = {
      credentials: 'omit', redirect: 'follow', signal: controller.signal,
      headers: { Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' }
    };
    // Some CDNs check the Referer; try with the page URL first, then without it.
    if (referrer) {
      try { response = await fetch(url.href, { ...baseOptions, referrer }); }
      catch { response = await fetch(url.href, baseOptions); }
    } else {
      response = await fetch(url.href, baseOptions);
    }
  } catch (error) {
    throw new Error(error && error.name === 'AbortError' ? 'Картинка не загрузилась вовремя.' : 'Не удалось скачать картинку.');
  } finally { clearTimeout(timer); }
  if (!response.ok) throw new Error('Сервер вернул HTTP ' + response.status + ' для картинки.');
  const type = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const buffer = await response.arrayBuffer();
  if (!buffer.byteLength) throw new Error('Сервер вернул пустой файл картинки.');
  if (buffer.byteLength > 25_000_000) throw new Error('Картинка слишком большая (больше 25 МБ).');
  let mime = type === 'image/jpg' ? 'image/jpeg' : type;
  // Many CDNs answer with application/octet-stream: trust the magic bytes instead.
  if (!/^image\/(?:jpeg|png|webp|avif|gif|bmp|heic|heif)$/.test(mime)) mime = sniffImageMime(new Uint8Array(buffer, 0, Math.min(32, buffer.byteLength)));
  if (!mime) throw new Error('Ответ сервера не является изображением (' + (type || 'без content-type') + ').');
  return { dataUrl: 'data:' + mime + ';base64,' + arrayBufferToBase64(buffer), mime, bytes: buffer.byteLength };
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
    case 'mt-keys-import': return handleKeysImport(message);
    case 'mt-log-upload': return handleLogUpload(message);
    case 'mt-profile-ensure': return handleProfileEnsure(message);
    case 'mt-profile-get': return handleProfileGet(message);
    case 'mt-site-add': return handleSiteAdd(message);
    case 'mt-site-remove': return handleSiteRemove(message);
    case 'mt-site-list': return { sites: await loadCustomSites() };
    case 'mt-site-translate': return handleSiteTranslate(message);
    case 'mt-translate-batch-start': return startTranslateJob(message);
    case 'mt-translate-batch-poll': return pollTranslateJob(message);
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
      code: error && error.code, status: error && error.status, retryAt: error && error.retryAt,
      details: error && error.details
    })
  );
  return true;
});
