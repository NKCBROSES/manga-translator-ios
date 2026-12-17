// Remote configuration: everything that can be tuned without reinstalling the
// app. Served from the repository (remote/config.json) and cached on device.
// Only data is remote — executable code stays in the signed app bundle.

export const REMOTE_CONFIG_URL = 'https://raw.githubusercontent.com/NKCBROSES/manga-translator-ios/main/remote/config.json';
export const REMOTE_CONFIG_TTL_MS = 5 * 60 * 1000;

export const DEFAULT_REMOTE_CONFIG = {
  schema: 1,
  chunk: { maxChars: 2200, maxBlocks: 40 },
  prompt: { extraRules: '' },
  memory: { promptChars: 7000, recentChaptersInPrompt: 14 },
  render: { minCssPx: 12, sansFont: 'Trebuchet MS', titleFont: 'Arial' },
  sites: { readerSelectors: {}, extraMangaDomains: [], extraNovelDomains: [] },
  providers: {},
  logs: { ntfyTopic: 'mtlogs-7f3k9q2x4m' }
};

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function integer(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function fontName(value, max = 40) {
  const name = text(value, max);
  return /^[A-Za-z0-9 \-]{1,40}$/.test(name) ? name : '';
}

function domainList(value, maxItems = 300) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const domain = text(item, 80).toLowerCase();
    if (/^[a-z0-9][a-z0-9.-]{1,78}$/.test(domain) && !out.includes(domain)) out.push(domain);
    if (out.length >= maxItems) break;
  }
  return out;
}

function stringList(value, maxItems, maxLength) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const entry = text(item, maxLength);
    if (entry && !out.includes(entry)) out.push(entry);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** Validates remote JSON, clamps numbers and merges onto the built-in defaults. */
export function sanitizeRemoteConfig(raw) {
  const base = DEFAULT_REMOTE_CONFIG;
  const config = {
    schema: base.schema,
    chunk: { ...base.chunk },
    prompt: { ...base.prompt },
    memory: { ...base.memory },
    render: { ...base.render },
    sites: { readerSelectors: {}, extraMangaDomains: [], extraNovelDomains: [] },
    providers: {},
    logs: { ...base.logs }
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return config;
  if (raw.logs && typeof raw.logs === 'object') {
    const topic = text(raw.logs.ntfyTopic, 64);
    if (/^[A-Za-z0-9_-]{8,64}$/.test(topic)) config.logs.ntfyTopic = topic;
  }

  if (raw.chunk && typeof raw.chunk === 'object') {
    config.chunk.maxChars = integer(raw.chunk.maxChars, 600, 6000, base.chunk.maxChars);
    config.chunk.maxBlocks = integer(raw.chunk.maxBlocks, 5, 120, base.chunk.maxBlocks);
  }
  if (raw.prompt && typeof raw.prompt === 'object') {
    config.prompt.extraRules = text(raw.prompt.extraRules, 4000);
  }
  if (raw.memory && typeof raw.memory === 'object') {
    config.memory.promptChars = integer(raw.memory.promptChars, 1500, 12000, base.memory.promptChars);
    config.memory.recentChaptersInPrompt = integer(raw.memory.recentChaptersInPrompt, 3, 40, base.memory.recentChaptersInPrompt);
  }
  if (raw.render && typeof raw.render === 'object') {
    config.render.minCssPx = integer(raw.render.minCssPx, 10, 20, base.render.minCssPx);
    config.render.sansFont = fontName(raw.render.sansFont) || base.render.sansFont;
    config.render.titleFont = fontName(raw.render.titleFont) || base.render.titleFont;
  }
  if (raw.sites && typeof raw.sites === 'object') {
    config.sites.extraMangaDomains = domainList(raw.sites.extraMangaDomains);
    config.sites.extraNovelDomains = domainList(raw.sites.extraNovelDomains);
    const selectors = raw.sites.readerSelectors;
    if (selectors && typeof selectors === 'object' && !Array.isArray(selectors)) {
      let count = 0;
      for (const [key, value] of Object.entries(selectors)) {
        const domain = text(key, 80).toLowerCase();
        const selector = text(value, 400);
        if (!/^[a-z0-9][a-z0-9.-]{1,78}$/.test(domain) || !selector) continue;
        config.sites.readerSelectors[domain] = selector;
        if (++count >= 100) break;
      }
    }
    for (const key of ['mangaSelector', 'novelSelector']) {
      const value = text(raw.sites[key], 400);
      if (value) config.sites[key] = value;
    }
  }
  if (raw.providers && typeof raw.providers === 'object' && !Array.isArray(raw.providers)) {
    for (const [id, value] of Object.entries(raw.providers)) {
      if (!/^[a-z0-9_-]{2,24}$/.test(id) || !value || typeof value !== 'object') continue;
      const override = {};
      const defaultModel = text(value.defaultModel, 100);
      if (defaultModel) override.defaultModel = defaultModel;
      const models = stringList(value.models, 12, 100);
      if (models.length) override.models = models;
      if (Object.keys(override).length) config.providers[id] = override;
    }
  }
  return config;
}

export function remoteConfigChanged(a, b) {
  return JSON.stringify(a) !== JSON.stringify(b);
}
