// Integration test for the generated background.js: runs the real bundle in a
// Node VM with a mock browser API, mock Keychain/OCR native handler and fake
// provider HTTP responses.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const backgroundPath = join(ROOT, '..', 'Extension', 'Resources', 'background.js');
const backgroundSource = readFileSync(backgroundPath, 'utf8');

test('background bundle is pure ASCII so Safari legacy encoding cannot corrupt prompts', () => {
  const bytes = readFileSync(backgroundPath);
  let nonAscii = 0;
  for (const byte of bytes) if (byte >= 128) nonAscii++;
  assert.equal(nonAscii, 0, 'background.js must contain only ASCII bytes (non-ASCII escaped as \\uXXXX)');
  assert.ok(backgroundSource.includes('\\u041d\\u0435'), 'Russian literals are escaped, not stored as raw UTF-8');
});

function createSandbox(options = {}) {
  const storage = new Map();
  const keychain = new Map();
  const uploads = [];
  const prompts = [];
  let listener = null;
  let fetchImpl = async () => new Response('{}', { status: 500 });

  const native = async payload => {
    switch (payload.type) {
      case 'ping': return { ok: true, version: '0.1.0-test', platform: 'ios' };
      case 'keychain.set': keychain.set(payload.account, payload.value); return { ok: true };
      case 'keychain.get': return { value: keychain.has(payload.account) ? keychain.get(payload.account) : null };
      case 'keychain.delete': keychain.delete(payload.account); return { ok: true };
      case 'keychain.list': return { accounts: [...keychain.keys()] };
      case 'uploadLog':
        if (!options.nativeUpload) return { error: 'unknown-message' };
        uploads.push({ topic: payload.topic, title: payload.title, body: payload.body });
        return { ok: true, status: 200 };
      case 'ocr': return { lines: [{ text: 'Hello', confidence: 0.9, x: 0.1, y: 0.1, w: 0.2, h: 0.05 }], width: 800, height: 1000 };
      default: return { error: 'unknown-message' };
    }
  };

  const browser = {
    storage: {
      local: {
        get: async keys => {
          if (keys == null) return Object.fromEntries([...storage].map(([k, v]) => [k, structuredClone(v)]));
          const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys);
          const out = {};
          for (const key of list) if (storage.has(key)) out[key] = structuredClone(storage.get(key));
          return out;
        },
        set: async values => { for (const [k, v] of Object.entries(values)) storage.set(k, structuredClone(v)); },
        remove: async key => { storage.delete(key); }
      }
    },
    runtime: {
      lastError: null,
      getManifest: () => ({ version: '0.1.0' }),
      onMessage: { addListener: fn => { listener = fn; } },
      sendNativeMessage: (app, payload, callback) => { void app; native(payload).then(result => { if (callback) callback(result); }); }
    }
  };

  const sandbox = {
    browser, console, setTimeout, clearTimeout, AbortController, crypto: globalThis.crypto,
    fetch: (url, options) => { prompts.push({ url, options }); return fetchImpl(url, options); }
  };
  vm.runInNewContext(backgroundSource, sandbox, { filename: 'background.js' });
  assert.ok(listener, 'background registered an onMessage listener');

  return {
    storage, keychain, prompts, uploads,
    setFetch(fn) { fetchImpl = fn; },
    send(message) {
      return new Promise((resolve, reject) => {
        listener(message, {}, response => resolve(response));
        setTimeout(() => reject(new Error('timeout waiting for background response to ' + message.type)), 4000);
      }).then(response => {
        // Values created inside the VM have foreign prototypes; clone to host realm.
        const plain = response && typeof response === 'object' ? JSON.parse(JSON.stringify(response)) : response;
        if (plain && plain.error) throw Object.assign(new Error(plain.error), { response: plain });
        return plain;
      });
    }
  };
}

const REMOTE_FIXTURE = {
  schema: 1,
  prompt: { extraRules: 'ПРАВИЛО-ИЗ-КОНФИГА: обращайся к персонажам на «вы», если они незнакомы.' },
  memory: { recentChaptersInPrompt: 2 },
  providers: { groq: { defaultModel: 'openai/gpt-oss-120b', models: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'] } }
};

function llmFetch(log) {
  return async (url, options) => {
    if (String(url).includes('remote/config.json')) {
      return new Response(JSON.stringify(REMOTE_FIXTURE), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const body = JSON.parse(options.body);
    const content = body.messages[0].content;
    log.push(content);
    const marker = 'БЛОКИ ДЛЯ ПЕРЕВОДА (JSON):\n';
    if (!content.includes(marker)) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    const start = content.indexOf(marker) + marker.length;
    const end = content.indexOf('\n\nФормат ответа', start);
    const payload = JSON.parse(content.slice(start, end));
    const response = {
      translations: payload.blocks.map(block => ({ id: block.id, ru: 'ПЕРЕВОД: ' + block.text, kind: 'speech' })),
      newNames: [{ source: 'Mira', ru: 'Мира', gender: 'f', note: 'героиня' }],
      newTerms: [{ source: 'Qi', ru: 'ци', note: 'энергия' }],
      styleNotes: 'Мира говорит на «ты».',
      chapterSummary: 'Глава: ' + payload.blocks.length + ' реплик.',
      overallSummary: 'Мира идёт вперёд.'
    };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) }, finish_reason: 'stop' }] }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  };
}

test('background: boot, key lifecycle (secret stays in Keychain), settings', async () => {
  const bg = createSandbox();
  const boot = await bg.send({ type: 'mt-boot' });
  assert.equal(boot.native.ok, true);
  assert.deepEqual(boot.keys, []);
  assert.equal(boot.providers.length, 5);

  const added = await bg.send({ type: 'mt-key-add', provider: 'groq', model: 'openai/gpt-oss-120b', key: 'gsk_super_secret_key_123456' });
  assert.match(added.id, /^groq-[a-f0-9]{8}$/);
  assert.equal(bg.keychain.get('key:' + added.id), 'gsk_super_secret_key_123456');
  // The secret must never be written into storage.local metadata.
  assert.ok(!JSON.stringify([...bg.storage]).includes('gsk_super_secret_key_123456'));
  assert.ok(!JSON.stringify([...bg.storage]).includes('super_secret'));

  const afterAdd = await bg.send({ type: 'mt-boot' });
  assert.equal(afterAdd.keys.length, 1);
  assert.equal(afterAdd.keys[0].hasKey, true);
  assert.equal(afterAdd.keys[0].providerName, 'Groq');

  await assert.rejects(bg.send({ type: 'mt-key-add', provider: 'gemini', key: 'gsk_wrong_prefix_123456' }), /Groq/);
  await assert.rejects(bg.send({ type: 'mt-key-add', provider: 'cloudflare', key: 'cf_key_without_account_1' }), /Account ID/);

  await bg.send({ type: 'mt-settings-save', patch: { sourceLanguage: '日本語', sfx: true } });
  const settings = await bg.send({ type: 'mt-settings-get' });
  assert.deepEqual(settings.settings, { sourceLanguage: '日本語', sfx: true });

  const removed = await bg.send({ type: 'mt-key-remove', id: added.id });
  assert.equal(removed.ok, true);
  assert.equal(bg.keychain.has('key:' + added.id), false);
  const afterRemove = await bg.send({ type: 'mt-boot' });
  assert.equal(afterRemove.keys.length, 0);
});

test('background: translation batch fills series memory and reuses it in later chapters', async () => {
  const bg = createSandbox();
  const log = [];
  bg.setFetch(llmFetch(log));
  const added = await bg.send({ type: 'mt-key-add', provider: 'groq', key: 'gsk_fake_key_for_tests_123456' });

  // Remote config is fetched from GitHub raw, cached on device and applied without reinstalling.
  const refreshed = await bg.send({ type: 'mt-config-refresh' });
  assert.match(refreshed.config.prompt.extraRules, /ПРАВИЛО-ИЗ-КОНФИГА/);
  const cfgGet = await bg.send({ type: 'mt-config-get' });
  assert.match(cfgGet.config.prompt.extraRules, /ПРАВИЛО-ИЗ-КОНФИГА/);
  const bootWithCfg = await bg.send({ type: 'mt-boot' });
  const groq = bootWithCfg.providers.find(provider => provider.id === 'groq');
  assert.equal(groq.defaultModel, 'openai/gpt-oss-120b');
  assert.ok(groq.models.includes('qwen/qwen3.8-27b'));

  const seriesKey = 'manga:example.org:demo-series';
  const first = await bg.send({
    type: 'mt-translate-batch', mode: 'manga', seriesKey, seriesTitle: 'Demo Series',
    chapterUrl: 'https://example.org/manga/demo/chapter-1', chapterTitle: 'Chapter 1',
    blocks: [{ id: '0:0', text: 'Hello.' }, { id: '0:1', text: 'Wait for me!' }], sourceLanguage: 'English'
  });
  assert.deepEqual(first.items.map(item => item.id), ['0:0', '0:1']);
  assert.equal(first.items[0].ru, 'ПЕРЕВОД: Hello.');
  assert.match(first.route, /Groq/);
  assert.equal(first.memory.names, 1);
  assert.equal(first.memory.terms, 1);
  assert.equal(first.memory.chapters, 1);

  const stored = bg.storage.get('mt-memory:' + seriesKey);
  assert.equal(stored.names[0].ru, 'Мира');
  assert.equal(stored.chapters[0].title, 'Chapter 1');

  // Second chapter: prompt must include the saved glossary and the previous chapter summary.
  const second = await bg.send({
    type: 'mt-translate-batch', mode: 'manga', seriesKey, seriesTitle: 'Demo Series',
    chapterUrl: 'https://example.org/manga/demo/chapter-2', chapterTitle: 'Chapter 2',
    blocks: [{ id: '0:0', text: 'Mira, look out!' }], sourceLanguage: 'English'
  });
  assert.equal(second.items.length, 1);
  const secondPrompt = log.at(-1);
  assert.match(secondPrompt, /ПАМЯТЬ СЕРИИ «Demo Series»/);
  assert.match(secondPrompt, /Mira → Мира \[жен\.\]/);
  assert.match(secondPrompt, /Qi → ци/);
  assert.match(secondPrompt, /ПРЕДЫДУЩИЕ ГЛАВЫ/);
  assert.match(secondPrompt, /Глава: 2 реплик\./);
  assert.match(secondPrompt, /ОБЩИЙ ПЕРЕСКАЗ СЮЖЕТА/);
  assert.match(secondPrompt, /ПРАВИЛО-ИЗ-КОНФИГА/);
  const stored2 = bg.storage.get('mt-memory:' + seriesKey);
  assert.equal(stored2.chapters.length, 2);
  assert.equal(stored2.names.length, 1, 'same name is not duplicated');

  // Memory listing / viewing / deletion.
  const list = await bg.send({ type: 'mt-memory-list' });
  assert.equal(list.memories.length, 1);
  assert.equal(list.memories[0].seriesTitle, 'Demo Series');
  const got = await bg.send({ type: 'mt-memory-get', key: seriesKey });
  assert.match(got.prompt, /Mira → Мира/);
  await bg.send({ type: 'mt-memory-delete', key: seriesKey });
  const empty = await bg.send({ type: 'mt-memory-list' });
  assert.equal(empty.memories.length, 0);

  // Key test uses the stored Keychain key.
  const tested = await bg.send({ type: 'mt-key-test', id: added.id });
  assert.equal(tested.ok, true);
});

test('background: imports keys from old JSON/TXT files and uploads sanitized logs', async () => {
  const bg = createSandbox();
  const uploads = [];
  bg.setFetch(async (url, options) => {
    if (String(url).includes('dpaste.com')) {
      uploads.push(String(options.body || ''));
      return new Response('https://dpaste.com/ABC123', { status: 200 });
    }
    return new Response('{}', { status: 500 });
  });

  const json = JSON.stringify({
    GROQ_API_KEY: 'gsk_aaaaaaaaaaaaaaaaaaaaaaaa',
    GROQ_API_KEY_2: 'gsk_bbbbbbbbbbbbbbbbbbbbbbbb',
    GEMINI_API_KEY_2: 'AIzaCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
    CLOUDFLARE_API_KEY: 'cfkey_dddddddddddddddddddd',
    CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
    OPENROUTER_API_KEY: 'sk-or-v1-eeeeeeeeeeeeeeeeeeeeeeeeeeee',
    COHERE_API_KEY: 'short'
  });
  const imported = await bg.send({ type: 'mt-keys-import', text: json });
  assert.equal(imported.added, 5); // 2 Groq + Gemini + Cloudflare + OpenRouter; short Cohere skipped
  assert.equal(imported.skipped, 1);
  assert.equal(imported.summary.Groq, 2);
  const boot = await bg.send({ type: 'mt-boot' });
  assert.equal(boot.keys.length, 5);
  assert.deepEqual(boot.keys.map(key => key.provider), ['groq', 'groq', 'gemini', 'cloudflare', 'openrouter']);
  const cf = boot.keys.find(key => key.provider === 'cloudflare');
  assert.equal(cf.account, '0123456789abcdef0123456789abcdef');
  assert.ok(bg.keychain.has('key:' + cf.id));
  assert.ok(!JSON.stringify([...bg.storage]).includes('gsk_aaaaaaaaaaaaaaaaaaaaaaaa'));

  // Importing the same file again adds nothing.
  const again = await bg.send({ type: 'mt-keys-import', text: json });
  assert.equal(again.added, 0);
  assert.equal(again.skipped, 6);

  // TXT / ENV text with the Cloudflare account written as "Account ID: <32 hex>".
  const txt = [
    'GROQ_API_KEY: gsk_ffffffffffffffffffffffff',
    'CLOUDFLARE_API_KEY=cfkey_gggggggggggggggggggg',
    'Account ID: fedcba9876543210fedcba9876543210'
  ].join('\n');
  const fromText = await bg.send({ type: 'mt-keys-import', text: txt });
  assert.equal(fromText.added, 2);
  const boot2 = await bg.send({ type: 'mt-boot' });
  const cf2 = boot2.keys.filter(key => key.provider === 'cloudflare').find(key => key.account === 'fedcba9876543210fedcba9876543210');
  assert.ok(cf2, 'cloudflare account id picked from the TXT report');

  // Log upload: secrets are masked before leaving the device, the URL is remembered.
  const log = await bg.send({ type: 'mt-log-upload', text: 'строка журнала\nключ gsk_abcdefghijklmnop Authorization: Bearer sk-or-v1-zzzzzzzzzzzzzzzzzzzz', note: 'test' });
  assert.equal(log.url, 'https://dpaste.com/ABC123');
  assert.equal(uploads.length, 1);
  const sent = decodeURIComponent(uploads[0].replace(/\+/g, ' '));
  assert.ok(!sent.includes('gsk_abcdefghijklmnop'));
  assert.ok(!sent.includes('sk-or-v1-zzzzzzzzzzzzzzzzzzzz'));
  assert.match(sent, /gsk_\*\*\*/);
  assert.match(sent, /Authorization: \*\*\*/);
  assert.match(sent, /Manga Translator 0\.1\.0/);
  assert.equal((await bg.send({ type: 'mt-boot' })).lastLogUrl, 'https://dpaste.com/ABC123');
});

test('background: log upload posts to ntfy through native handler first (avoids browser Origin 403)', async () => {
  const bg = createSandbox({ nativeUpload: true });
  let browserNtfyCalls = 0;
  bg.setFetch(async (url, options) => {
    if (String(url).includes('ntfy.sh')) { browserNtfyCalls++; return new Response('{}', { status: 403 }); }
    if (String(url).includes('dpaste.com')) return new Response('https://dpaste.com/NATIVE1', { status: 200 });
    return new Response('{}', { status: 500 });
  });
  const log = await bg.send({
    type: 'mt-log-upload',
    text: 'журнал\nключ gsk_secret_value_123456 Authorization: Bearer sk-or-v1-secretsecretsecret',
    note: 'native-test'
  });
  assert.equal(log.channel, true);
  assert.equal(log.url, 'https://dpaste.com/NATIVE1');
  assert.equal(browserNtfyCalls, 0, 'browser fetch to ntfy is not attempted when native upload succeeded');
  assert.equal(bg.uploads.length, 1);
  assert.match(bg.uploads[0].topic, /^[A-Za-z0-9_-]{8,64}$/);
  assert.equal(bg.uploads[0].title, 'MangaTranslator log');
  assert.ok(!bg.uploads[0].body.includes('gsk_secret_value_123456'));
  assert.ok(!bg.uploads[0].body.includes('sk-or-v1-secretsecretsecret'));
  assert.match(bg.uploads[0].body, /gsk_\*\*\*/);
});

test('background: creates a wiki-grounded series profile once and injects it into translation', async () => {
  const bg = createSandbox();
  const calls = [];
  bg.setFetch(async (url, options) => {
    calls.push(String(url));
    if (String(url).includes('en.wikipedia.org/w/api.php')) {
      return new Response(JSON.stringify({ query: { search: [{ title: 'Murim', snippet: 'A martial arts world.' }] } }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    if (String(url).includes('en.wikipedia.org/api/rest_v1/page/summary/')) {
      return new Response(JSON.stringify({ extract: 'Murim is a Korean martial arts genre.' }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    if (String(url).includes('api.groq.com')) {
      const body = JSON.parse(options.body);
      const prompt = body.messages[0].content;
      if (prompt.includes('Составь постоянный профиль серии')) {
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
          seriesTitle: 'Thrown Into Murim', russianTitle: 'В мурим', sourceLanguage: 'ko',
          genres: ['мурим'], styleGuide: 'Краткие живые реплики.',
          terminology: [{ source: 'sword aura', ru: 'аура меча' }],
          characters: [{ source: 'Yeon Sowol', ru: 'Ён Соволь', gender: 'm' }]
        }) }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      assert.match(prompt, /ПРОФИЛЬ СЕРИИ[\s\S]*аура меча/);
      const marker = 'БЛОКИ ДЛЯ ПЕРЕВОДА (JSON):\n';
      const start = prompt.indexOf(marker) + marker.length;
      const end = prompt.indexOf('\n\nФормат ответа', start);
      const payload = JSON.parse(prompt.slice(start, end));
      const translations = payload.blocks.map(block => ({ id: block.id, ru: 'ПЕРЕВОД: ' + block.text, kind: 'speech' }));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ translations, newNames: [], newTerms: [], chapterSummary: 'ok', overallSummary: '' }) }, finish_reason: 'stop' }] }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('{}', { status: 500 });
  });
  await bg.send({ type: 'mt-key-add', provider: 'groq', key: 'gsk_fake_key_for_profile_test_123' });
  const first = await bg.send({
    type: 'mt-profile-ensure', seriesKey: 'manga:example.org:murim', seriesTitle: 'Thrown Into Murim',
    description: 'A Korean murim manhwa about Yeon Sowol, where cultivation and qi exist.', domain: 'example.org'
  });
  assert.equal(first.profile.version, 1);
  assert.equal(first.profile.russianTitle, 'В мурим');
  assert.ok(first.profile.terminology.some(term => term.source === 'sword aura' && term.ru === 'аура меча'));
  assert.ok(first.profile.terminology.some(term => term.source === 'qi' && term.ru === 'ци'));
  assert.equal(first.profile.researchSources[0].title, 'Murim');
  assert.ok(calls.some(url => url.includes('en.wikipedia.org')), 'wiki was queried');
  const providerCallsAfterProfile = calls.filter(url => url.includes('api.groq.com')).length;
  const second = await bg.send({ type: 'mt-profile-ensure', seriesKey: 'manga:example.org:murim', seriesTitle: 'Thrown Into Murim' });
  assert.equal(second.profile.russianTitle, 'В мурим');
  assert.equal(calls.filter(url => url.includes('api.groq.com')).length, providerCallsAfterProfile, 'stored profile is reused without a new model call');

  const translated = await bg.send({
    type: 'mt-translate-batch', mode: 'manga', seriesKey: 'manga:example.org:murim', seriesTitle: 'Thrown Into Murim',
    blocks: [{ id: '0:0', text: 'Use your sword aura.' }]
  });
  assert.equal(translated.items[0].ru, 'ПЕРЕВОД: Use your sword aura.');
  const got = await bg.send({ type: 'mt-profile-get', seriesKey: 'manga:example.org:murim' });
  assert.equal(got.profile.generatedBy, 'ai');
});

test('background: HTTP 413 from one provider falls back to the next provider', async () => {
  const bg = createSandbox();
  const calls = [];
  bg.setFetch(async (url, options) => {
    calls.push(String(url));
    if (String(url).includes('remote/config.json')) return new Response('{}', { status: 500 });
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({ error: { message: 'Request too large: Limit 8000, Requested 12000 tokens per minute' } }), {
        status: 429, headers: { 'content-type': 'application/json' }
      });
    }
    // Groq answer built from the blocks in the prompt.
    const body = JSON.parse(options.body);
    const prompt = body.messages[0].content;
    const marker = 'БЛОКИ ДЛЯ ПЕРЕВОДА (JSON):\n';
    const start = prompt.indexOf(marker) + marker.length;
    const end = prompt.indexOf('\n\nФормат ответа', start);
    const payload = JSON.parse(prompt.slice(start, end));
    const translations = payload.blocks.map(block => ({ id: block.id, ru: 'ГРОК: ' + block.text, kind: 'speech' }));
    const answer = JSON.stringify({ translations, newNames: [], newTerms: [], chapterSummary: 'ok', overallSummary: '' });
    return new Response(JSON.stringify({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  });
  await bg.send({ type: 'mt-key-add', provider: 'groq', key: 'gsk_fake_key_for_tests_123456' });
  await bg.send({ type: 'mt-key-add', provider: 'gemini', key: 'AIzaFAKEKEYFORBACKGROUNDTEST123' });
  const result = await bg.send({
    type: 'mt-translate-batch', mode: 'manga', seriesKey: 'manga:example.org:fallback', seriesTitle: 'FB',
    blocks: [{ id: '0:0', text: 'Hello' }], sourceLanguage: 'English'
  });
  assert.equal(result.items[0].ru, 'ГРОК: Hello');
  assert.match(result.route, /Groq/);
  assert.ok(calls.some(url => url.includes('generativelanguage.googleapis.com')), 'Gemini was tried first');
  assert.ok(calls.some(url => url.includes('api.groq.com')), 'Groq was tried after Gemini 413');

  // The key/provider that just succeeded must be tried FIRST on the next batch,
  // even though Gemini has a higher nominal quality rank: otherwise every
  // batch pays the dead provider's timeout before reaching the working one.
  const geminiCallsBefore = calls.filter(url => url.includes('generativelanguage.googleapis.com')).length;
  const second = await bg.send({
    type: 'mt-translate-batch', mode: 'manga', seriesKey: 'manga:example.org:fallback', seriesTitle: 'FB',
    blocks: [{ id: '0:0', text: 'Again' }], sourceLanguage: 'English'
  });
  assert.equal(second.items[0].ru, 'ГРОК: Again');
  assert.equal(calls.filter(url => url.includes('generativelanguage.googleapis.com')).length, geminiCallsBefore,
    'preferred Groq key is used directly without retrying Gemini first');
});

test('background: long translation runs as short-polled job and accumulates chapter context', async () => {
  const bg = createSandbox();
  const log = [];
  bg.setFetch(llmFetch(log));
  await bg.send({ type: 'mt-key-add', provider: 'groq', key: 'gsk_fake_key_for_job_poll_test_12345' });
  const message = {
    type: 'mt-translate-batch-start', mode: 'manga', seriesKey: 'manga:example.org:job', seriesTitle: 'Job Demo',
    chapterUrl: 'https://example.org/manga/job/chapter-1', chapterTitle: 'Chapter 1',
    blocks: [{ id: '0:0', text: 'Hello.' }], sourceLanguage: 'English', resetChapterSummary: true
  };
  const started = await bg.send(message);
  assert.match(started.jobId, /^tj/);
  let polled = null;
  for (let i = 0; i < 100; i++) {
    polled = await bg.send({ type: 'mt-translate-batch-poll', jobId: started.jobId });
    if (!polled.pending) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(polled.pending, undefined);
  assert.equal(polled.items[0].ru, 'ПЕРЕВОД: Hello.');
  assert.match(polled.route, /Groq/);
  // Second batch of the same chapter without reset keeps the previous summary.
  const second = await bg.send({ ...message, type: 'mt-translate-batch-poll', jobId: 'none' }).catch(error => error);
  assert.ok(second instanceof Error, 'unknown job is reported as job-lost');
  assert.equal(second.response.code, 'job-lost');
  const started2 = await bg.send({
    ...message, type: 'mt-translate-batch-start', resetChapterSummary: false,
    blocks: [{ id: '0:0', text: 'Hello.' }, { id: '0:1', text: 'Again.' }]
  });
  let polled2 = null;
  for (let i = 0; i < 100; i++) {
    polled2 = await bg.send({ type: 'mt-translate-batch-poll', jobId: started2.jobId });
    if (!polled2.pending) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(polled2.items.length, 2);
  const stored = bg.storage.get('mt-memory:manga:example.org:job');
  assert.equal(stored.chapters[0].summary, 'Глава: 1 реплик. Глава: 2 реплик.');
});

test('background: custom sites are stored/merged into config and site translation is cached', async () => {
  const bg = createSandbox();
  let providerCalls = 0;
  bg.setFetch(async (url, options) => {
    if (String(url).includes('remote/config.json')) return new Response('{}', { status: 500 });
    if (String(url).includes('api.groq.com')) {
      providerCalls++;
      const body = JSON.parse(options.body);
      const prompt = body.messages[0].content;
      const marker = 'СТРОКИ (JSON):\n';
      const start = prompt.indexOf(marker) + marker.length;
      const items = JSON.parse(prompt.slice(start)).items;
      const translations = items.map(item => ({ id: item.id, ru: 'RU: ' + item.text }));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ translations }) }, finish_reason: 'stop' }] }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('{}', { status: 500 });
  });
  const added = await bg.send({ type: 'mt-site-add', domain: 'www.Example.org', siteType: 'manga', selector: '.reader img' });
  assert.equal(added.sites[0].domain, 'example.org');
  await bg.send({ type: 'mt-site-add', domain: 'novels.example.org', siteType: 'novel' });
  const boot = await bg.send({ type: 'mt-boot' });
  assert.equal(boot.customSites.length, 2);
  const cfg = await bg.send({ type: 'mt-config-get' });
  assert.ok(cfg.config.sites.extraMangaDomains.includes('example.org'));
  assert.ok(cfg.config.sites.extraNovelDomains.includes('novels.example.org'));
  assert.equal(cfg.config.sites.readerSelectors['example.org'], '.reader img');
  await bg.send({ type: 'mt-key-add', provider: 'groq', key: 'gsk_fake_key_for_site_test_12345' });
  const first = await bg.send({
    type: 'mt-site-translate', items: [{ id: 'a', text: 'Глава 1' }, { id: 'b', text: 'Read now' }]
  });
  assert.equal(first.translations.find(item => item.id === 'a').ru, 'RU: Глава 1');
  assert.equal(first.translations.find(item => item.id === 'b').ru, 'RU: Read now');
  const callsAfterFirst = providerCalls;
  const second = await bg.send({
    type: 'mt-site-translate', items: [{ id: 'a', text: 'Глава 1' }, { id: 'b', text: 'Read now' }]
  });
  assert.equal(second.translations.length, 2);
  assert.equal(providerCalls, callsAfterFirst, 'cached site strings are reused without a new model call');
  const removed = await bg.send({ type: 'mt-site-remove', domain: 'example.org' });
  assert.equal(removed.sites.some(site => site.domain === 'example.org'), false);
});

test('background: omitted site strings are reported missing, not silently returned as source', async () => {
  const bg = createSandbox();
  bg.setFetch(async (url, options) => {
    if (String(url).includes('remote/config.json')) return new Response('{}', { status: 500 });
    if (String(url).includes('api.groq.com')) {
      const body = JSON.parse(options.body);
      const prompt = body.messages[0].content;
      const marker = 'СТРОКИ (JSON):\n';
      const start = prompt.indexOf(marker) + marker.length;
      const items = JSON.parse(prompt.slice(start)).items;
      // The model drops the second fragment completely.
      const translations = items.filter(item => item.text !== 'ОПУЩЕНО').map(item => ({ id: item.id, ru: 'RU: ' + item.text }));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ translations }) }, finish_reason: 'stop' }] }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('{}', { status: 500 });
  });
  await bg.send({ type: 'mt-key-add', provider: 'groq', key: 'gsk_fake_key_site_missing_12345' });
  const result = await bg.send({
    type: 'mt-site-translate', items: [{ id: 'ok', text: 'Читать' }, { id: 'lost', text: 'ОПУЩЕНО' }]
  });
  assert.equal(result.translations.find(item => item.id === 'ok')?.ru, 'RU: Читать');
  assert.equal(result.translations.some(item => item.id === 'lost'), false, 'omitted text is not marked as translated');
});

test('background: errors are reported clearly (no keys, auth failure, native OCR)', async () => {
  const bg = createSandbox();
  await assert.rejects(bg.send({
    type: 'mt-translate-batch', mode: 'manga', seriesKey: 'manga:example.org:x', blocks: [{ id: '0:0', text: 'Hi' }]
  }), /API-ключ/);

  await bg.send({ type: 'mt-key-add', provider: 'groq', key: 'gsk_fake_key_for_tests_123456' });
  bg.setFetch(async () => new Response(JSON.stringify({ error: { message: 'Invalid API Key' } }), { status: 401 }));
  await assert.rejects(bg.send({
    type: 'mt-translate-batch', mode: 'manga', seriesKey: 'manga:example.org:x', blocks: [{ id: '0:0', text: 'Hi' }]
  }), /отклонён/);

  const ocr = await bg.send({ type: 'mt-ocr', image: 'aGVsbG8=', languages: [] });
  assert.equal(ocr.lines.length, 1);
  assert.equal(ocr.lines[0].text, 'Hello');
  await assert.rejects(bg.send({ type: 'mt-ocr', image: '', languages: [] }), /Пустое изображение/);
  await assert.rejects(bg.send({ type: 'mt-unknown' }), /Неизвестный запрос/);
});
