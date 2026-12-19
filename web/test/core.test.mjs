import test from 'node:test';
import assert from 'node:assert/strict';

import { stableId, normKey, comicSeriesTitle, seriesKeyFor, extractJsonObject, truncate } from '../src/shared/util.mjs';
import { buildRequest, parseAnswer, callProvider, detectProvider, routeFor, PROVIDER_ORDER } from '../src/shared/providers.mjs';
import { emptyMemory, normalizeMemory, mergeMemory, memoryForPrompt, mergeEntries } from '../src/shared/memory.mjs';
import { buildTranslationPrompt, planChunks, splitChunk, parseTranslationResponse, buildSeriesProfilePrompt, sanitizeSeriesProfile, profileForPrompt, CHUNK_DEFAULTS } from '../src/shared/translation.mjs';
import { sanitizeRemoteConfig, DEFAULT_REMOTE_CONFIG } from '../src/shared/remote-config.mjs';

test('remote config is sanitized, clamped and merged onto defaults', () => {
  assert.deepEqual(sanitizeRemoteConfig(null), DEFAULT_REMOTE_CONFIG);
  const cfg = sanitizeRemoteConfig({
    chunk: { maxChars: 1, maxBlocks: 999 },
    prompt: { extraRules: '  пиши кратко  ' },
    memory: { promptChars: 999999, recentChaptersInPrompt: 7 },
    render: { minCssPx: 99, sansFont: 'Comic Sans MS', titleFont: 'Bad;Font' },
    sites: {
      extraMangaDomains: ['Example.ORG', 'bad domain', 'x', 'mangadex.org', 'example.org'],
      extraNovelDomains: ['royalroad.com'],
      readerSelectors: { 'example.org': 'main img.page', 'bad domain': 'x', 'ok.org': '' },
      mangaSelector: '.custom img',
      novelSelector: '  '
    },
    providers: {
      groq: { defaultModel: 'openai/gpt-oss-120b', models: ['a', 'b'] },
      cloudflare: { defaultModel: '' },
      'Bad Provider': { defaultModel: 'x' }
    }
  });
  assert.equal(cfg.chunk.maxChars, 600);
  assert.equal(cfg.chunk.maxBlocks, 120);
  assert.equal(cfg.prompt.extraRules, 'пиши кратко');
  assert.equal(cfg.memory.promptChars, 12000);
  assert.equal(cfg.memory.recentChaptersInPrompt, 7);
  assert.equal(cfg.render.minCssPx, 20);
  assert.equal(cfg.render.sansFont, 'Comic Sans MS');
  assert.equal(cfg.render.titleFont, 'Arial');
  assert.deepEqual(cfg.sites.extraMangaDomains, ['example.org', 'mangadex.org']);
  assert.deepEqual(cfg.sites.extraNovelDomains, ['royalroad.com']);
  assert.deepEqual(cfg.sites.readerSelectors, { 'example.org': 'main img.page' });
  assert.equal(cfg.sites.mangaSelector, '.custom img');
  assert.equal(cfg.sites.novelSelector, undefined);
  assert.deepEqual(cfg.providers.groq, { defaultModel: 'openai/gpt-oss-120b', models: ['a', 'b'] });
  assert.equal(cfg.providers.cloudflare, undefined);
  assert.equal(Object.hasOwn(cfg.providers, 'Bad Provider'), false);

  // Extra remote rules are appended to the prompt; limits affect memory prompt.
  const prompt = buildTranslationPrompt({ mode: 'manga', blocks: [{ id: '0:0', text: 'Hi' }], extraRules: 'ПИШИ КРАТКО' });
  assert.match(prompt.prompt, /ДОПОЛНИТЕЛЬНЫЕ ТРЕБОВАНИЯ[\s\S]*ПИШИ КРАТКО/);
});

test('stableId and extractJsonObject are deterministic and tolerant', () => {
  assert.equal(stableId('abc'), stableId('abc'));
  assert.notEqual(stableId('abc'), stableId('abd'));
  assert.deepEqual(extractJsonObject('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJsonObject('Вот ответ: {"items":[],"context":"x"} — готово'), { items: [], context: 'x' });
  assert.throws(() => extractJsonObject('no json here'));
});

test('series title cleanup and stable series keys', () => {
  assert.equal(comicSeriesTitle('Solo Leveling Chapter 12 — Read Online | Site'), 'Solo Leveling');
  assert.equal(comicSeriesTitle('Пик боевых искусств Глава 15'), 'Пик боевых искусств');
  const a = seriesKeyFor({ domain: 'example.org', pathname: '/manga/solo/chapter-1', title: 'Solo Leveling Chapter 12 | Site', mode: 'manga' });
  const b = seriesKeyFor({ domain: 'example.org', pathname: '/manga/solo/chapter-13', title: 'Solo Leveling Chapter 13', mode: 'manga' });
  assert.equal(a, b);
  const other = seriesKeyFor({ domain: 'example.org', pathname: '/manga/x/chapter-1', title: 'Другая работа Глава 1', mode: 'manga' });
  assert.notEqual(a, other);
  assert.match(seriesKeyFor({ domain: 'example.org', pathname: '/novel/12/3', title: '', mode: 'novel' }), /^novel:example\.org:p-/);
});

test('provider detection and request shapes', () => {
  assert.equal(detectProvider('gsk_abc'), 'groq');
  assert.equal(detectProvider('AIzaXYZ'), 'gemini');
  assert.equal(detectProvider('sk-or-v1-123'), 'openrouter');
  assert.deepEqual(PROVIDER_ORDER, ['groq', 'gemini', 'cloudflare', 'openrouter', 'cohere']);

  const groq = buildRequest(routeFor('groq', 'k', '', 'openai/gpt-oss-120b'), 'PROMPT', 1000);
  assert.equal(groq.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(groq.body.model, 'openai/gpt-oss-120b');
  assert.equal(groq.body.reasoning_effort, 'low');
  assert.equal(groq.body.messages[0].content, 'PROMPT');
  assert.equal(groq.headers.Authorization, 'Bearer k');

  const gemini = buildRequest(routeFor('gemini', 'AIzaK'), 'PROMPT', 800);
  assert.match(gemini.url, /models\/gemini-3\.8-flash:generateContent$/);
  assert.equal(gemini.headers['x-goog-api-key'], 'AIzaK');
  assert.equal(gemini.body.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(gemini.body.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
  const geminiLite = buildRequest(routeFor('gemini', 'AIzaK', '', 'gemini-3.1-flash-lite'), 'PROMPT', 800);
  assert.deepEqual(geminiLite.body.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });

  assert.throws(() => buildRequest(routeFor('openrouter', 'k', '', 'vendor/paid-model'), 'P', 100), /:free/);
  const openrouter = buildRequest(routeFor('openrouter', 'k'), 'PROMPT', 500);
  assert.equal(openrouter.body.model, 'google/gemma-4-31b-it:free');
  assert.deepEqual(openrouter.body.provider.max_price, { prompt: 0, completion: 0, request: 0, image: 0 });

  assert.throws(() => buildRequest(routeFor('cloudflare', 'k', 'bad'), 'P', 100), /Account ID/);
  const cf = buildRequest(routeFor('cloudflare', 'k', 'a'.repeat(32)), 'PROMPT', 500);
  assert.match(cf.url, /accounts\/a{32}\/ai\/v1\/chat\/completions$/);
  assert.deepEqual(cf.body.chat_template_kwargs, { enable_thinking: false });

  const cohere = buildRequest(routeFor('cohere', 'k'), 'PROMPT', 500);
  assert.equal(cohere.url, 'https://api.cohere.com/v2/chat');
  assert.equal(cohere.body.model, 'command-a-translate-08-2025');
});

test('provider answer parsing', () => {
  assert.equal(parseAnswer('gemini', { candidates: [{ content: { parts: [{ thought: true, text: 'hmm' }, { text: '{"a":1}' }] } }] }), '{"a":1}');
  assert.equal(parseAnswer('cohere', { message: { content: [{ type: 'text', text: 'ok' }] } }), 'ok');
  assert.equal(parseAnswer('groq', { choices: [{ message: { content: 'hello' } }] }), 'hello');
  assert.equal(parseAnswer('groq', { choices: [{ message: { content: [{ text: 'a' }, { text: 'b' }] } }] }), 'ab');
});

function fakeResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => headers[String(name).toLowerCase()] ?? null },
    json: async () => typeof body === 'string' ? JSON.parse(body) : body,
    text: async () => typeof body === 'string' ? body : JSON.stringify(body)
  };
}

test('callProvider handles success, rate limits, truncation and auth errors', async () => {
  const route = routeFor('groq', 'gsk_test');
  const ok = await callProvider(route, 'hi', 50, {
    fetchImpl: async () => fakeResponse(200, { choices: [{ message: { content: '{"translations":[]}' }, finish_reason: 'stop' }] })
  });
  assert.equal(ok.text, '{"translations":[]}');

  await assert.rejects(callProvider(route, 'hi', 50, {
    fetchImpl: async () => fakeResponse(429, { error: { message: 'Rate limit reached, try again in 2.5s' } }, { 'retry-after': '7' })
  }), error => error.status === 429 && error.retryAfter === 7000);

  await assert.rejects(callProvider(route, 'hi', 50, {
    fetchImpl: async () => fakeResponse(429, { error: { message: 'Rate limit reached, try again in 2.5s' } })
  }), error => error.status === 429 && error.retryAfter === 2500);

  await assert.rejects(callProvider(route, 'hi', 50, {
    fetchImpl: async () => fakeResponse(429, { error: { message: 'Request too large: Limit 8000, Requested 12000 tokens per minute' } })
  }), error => error.status === 413 && error.code === 'truncated');

  await assert.rejects(callProvider(route, 'hi', 50, {
    fetchImpl: async () => fakeResponse(200, { choices: [{ message: { content: '{"cut":' }, finish_reason: 'length' }] })
  }), error => error.status === 413 && error.code === 'truncated');

  await assert.rejects(callProvider(route, 'hi', 50, {
    fetchImpl: async () => fakeResponse(401, { error: { message: 'bad key' } })
  }), error => error.status === 401 && /отклонён/.test(error.message));

  await assert.rejects(callProvider(route, 'hi', 50, {
    fetchImpl: async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }
  }), error => error.code === 'timeout');
});

test('memory merges names, keeps existing canon and does not drift', () => {
  const first = mergeMemory(emptyMemory('Solo Leveling'), {
    newNames: [{ source: '성진우', ru: 'Сон Джин-у', gender: 'm', note: 'охотник' }, { source: 'Cha Hae-In', ru: 'Хэ Ин', gender: 'f' }],
    newTerms: [{ source: '각성', ru: 'пробуждение', note: 'процесс' }, { source: '그림자 군주', ru: 'Владыка теней' }],
    styleNotes: 'Обращение на «ты» между равными.',
    chapterSummary: 'Джин-у получает систему.',
    overallSummary: 'Сон Джин-у стал охотником и получил систему.'
  }, { url: 'https://example.org/ch/1', title: 'Глава 1' }, 1000);
  assert.equal(first.names.length, 2);
  assert.equal(first.terms.length, 2);
  assert.equal(first.chapters.length, 1);

  const second = mergeMemory(first, {
    newNames: [{ source: '성진우', ru: 'Сонг Джин Ву', gender: 'f' }, { source: 'Yoo Jinho', ru: 'Ю Джин-хо', gender: 'm' }],
    newTerms: [{ source: '그림자 군주', ru: 'Повелитель теней' }],
    chapterSummary: 'Появляется Ю Джин-хо.'
  }, { url: 'https://example.org/ch/2', title: 'Глава 2' }, 2000);
  assert.equal(second.names.find(n => n.source === '성진우').ru, 'Сон Джин-у');
  assert.equal(second.names.find(n => n.source === '성진우').gender, 'm');
  assert.equal(second.names.find(n => n.source === 'Yoo Jinho').ru, 'Ю Джин-хо');
  assert.equal(second.terms.find(t => t.source === '그림자 군주').ru, 'Владыка теней');
  assert.equal(second.chapters.length, 2);
  assert.equal(second.overallSummary, first.overallSummary);
  // Re-translating the same chapter replaces its summary instead of duplicating it.
  const third = mergeMemory(second, { chapterSummary: 'Исправленный пересказ главы 2.', overallSummary: 'Новый общий пересказ.' }, { url: 'https://example.org/ch/2', title: 'Глава 2' }, 3000);
  assert.equal(third.chapters.length, 2);
  assert.equal(third.chapters[1].summary, 'Исправленный пересказ главы 2.');
  assert.equal(third.overallSummary, 'Новый общий пересказ.');

  const prompt = memoryForPrompt(third);
  assert.match(prompt, /Сон Джин-у \[муж\.\]/);
  assert.match(prompt, /Владыка теней/);
  assert.match(prompt, /ОБЩИЙ ПЕРЕСКАЗ/);
  assert.match(prompt, /ПРЕДЫДУЩИЕ ГЛАВЫ/);
  assert.ok(memoryForPrompt(third, 80).length <= 80);
  assert.equal(third.canonLog.length, 0);

  // Plot twist / reveal: explicit canonUpdates overwrite the stored canon and are logged.
  const revealed = mergeMemory(third, {
    canonUpdates: [
      { kind: 'name', source: 'Yoo Jinho', ru: 'Ю Джин-Хо', gender: 'm', note: 'друг Джин-у', reason: 'уточнение транслитерации' },
      { kind: 'term', source: '각성', ru: 'пробуждение силы', note: 'пробуждение', reason: 'уточнение термина' }
    ]
  }, null, 4000);
  assert.equal(revealed.names.find(n => n.source === 'Yoo Jinho').ru, 'Ю Джин-Хо');
  assert.equal(revealed.terms.find(t => t.source === '각성').ru, 'пробуждение силы');
  assert.equal(revealed.canonLog.length, 2);
  assert.deepEqual(
    revealed.canonLog.map(entry => [entry.source, entry.from, entry.to]),
    [['Yoo Jinho', 'Ю Джин-хо', 'Ю Джин-Хо'], ['각성', 'пробуждение', 'пробуждение силы']]
  );
  assert.match(memoryForPrompt(revealed), /Yoo Jinho → Ю Джин-Хо \[муж\.\] — друг Джин-у/);
  // Canon log survives normalization and unchanged canonUpdates are no-ops.
  const again = mergeMemory(normalizeMemory(revealed), {
    canonUpdates: [{ kind: 'name', source: 'Yoo Jinho', ru: 'Ю Джин-Хо' }]
  }, null, 5000);
  assert.equal(again.canonLog.length, 2);
  assert.equal(again.names.find(n => n.source === 'Yoo Jinho').ru, 'Ю Джин-Хо');
  // A reveal may add a canon entry directly.
  const extra = mergeMemory(again, { canonUpdates: [{ kind: 'term', source: 'Monarch', ru: 'Монарх', note: 'титул' }] }, null, 6000);
  assert.equal(extra.terms.find(t => t.source === 'Monarch').ru, 'Монарх');
  assert.equal(extra.canonLog.length, 3);

  assert.equal(mergeEntries([{ source: 'A B', ru: 'А Б' }], [{ source: 'a-b', ru: 'Другое' }], 10).length, 1);
  const cleaned = normalizeMemory({ names: [{ source: '', ru: 'x' }, { source: 'x', ru: 'y' }], chapters: 'oops' });
  assert.equal(cleaned.names.length, 1);
  assert.equal(normalizeMemory(null).version, 1);
});

test('prompt construction, chunking and response validation', () => {
  const blocks = [
    { id: '0:0', text: 'I thought you had already gone.' },
    { id: '0:1', text: 'Keep the light behind me.' }
  ];
  const memory = mergeMemory(emptyMemory('Demo'), { newNames: [{ source: 'Mira', ru: 'Мира', gender: 'f' }] });
  const { prompt, maxTokens } = buildTranslationPrompt({ mode: 'manga', seriesTitle: 'Demo', chapterTitle: 'Ch 1', memoryText: memoryForPrompt(memory), blocks, sourceLanguage: 'English' });
  assert.match(prompt, /ПАМЯТЬ СЕРИИ/);
  assert.match(prompt, /Мира \[жен\.\]/);
  assert.match(prompt, /I thought you had already gone\./);
  assert.match(prompt, /"id":"0:1"/);
  assert.match(prompt, /canonUpdates/);
  assert.ok(maxTokens >= 700 && maxTokens <= 4096);
  // Fixed prompt overhead is sent with every batch; keeping it compact leaves
  // room for real text on free-tier tokens-per-minute quotas (Groq 8k TPM).
  assert.ok(prompt.length < 6500, 'base translation prompt stays compact: ' + prompt.length);
  assert.ok(CHUNK_DEFAULTS.maxChars <= 2500 && CHUNK_DEFAULTS.maxBlocks <= 40, 'default chunk fits free-tier per-request token limits');

  const many = Array.from({ length: 9 }, (_, i) => ({ id: String(i), text: 'x'.repeat(300) }));
  const chunks = planChunks(many, { maxChars: 1000, maxBlocks: 40 });
  assert.deepEqual(chunks.map(c => c.length), [3, 3, 3]);
  assert.deepEqual(splitChunk([1, 2, 3, 4]).map(c => c.length), [2, 2]);
  assert.equal(splitChunk([1]), null);

  const raw = '```json\n' + JSON.stringify({
    translations: [
      { id: '0:0', ru: 'Я думал, ты уже ушла.', kind: 'speech' },
      { id: '0:1', ru: 'Держи свет позади меня.', kind: 'weird' },
      { id: 'unknown', ru: 'лишнее', kind: 'speech' }
    ],
    newNames: [{ source: 'Ivan', ru: 'Иван', gender: 'm' }],
    newTerms: [],
    canonUpdates: [{ kind: 'name', source: 'Ivan', ru: 'Иван Петрович', gender: 'm', reason: 'назвал полное имя' }],
    styleNotes: 'Мира — на «ты».',
    chapterSummary: 'Мира и Иван в комнате.',
    overallSummary: 'Мира ищет свет.'
  }) + '\n```';
  const parsed = parseTranslationResponse(raw, blocks);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].ru, 'Я думал, ты уже ушла.');
  assert.equal(parsed.items[1].kind, 'speech');
  assert.equal(parsed.missing.length, 0);
  assert.equal(parsed.update.newNames[0].ru, 'Иван');
  assert.equal(parsed.update.canonUpdates.length, 1);
  assert.equal(parsed.update.canonUpdates[0].ru, 'Иван Петрович');
  assert.equal(parsed.update.chapterSummary, 'Мира и Иван в комнате.');

  const partial = parseTranslationResponse(JSON.stringify({ translations: [{ id: '0:0', ru: 'Один.', kind: 'speech' }] }), blocks);
  assert.equal(partial.items.length, 1);
  assert.equal(partial.missing[0].id, '0:1');
  assert.throws(() => parseTranslationResponse('{"translations":[]}', blocks), /нет переводов/);
  assert.throws(() => parseTranslationResponse('not json', blocks));
});

test('series profile: genre glossary, wiki grounding and prompt injection', () => {
  const info = {
    seriesTitle: 'Thrown Into Murim With an Instant-Kill Skill',
    description: 'Yeon Sowol, a Korean high school senior, is thrown into a murim world where cultivation and qi exist.',
    heading: 'Chapter 6', domain: 'mangaread.org'
  };
  const profilePrompt = buildSeriesProfilePrompt(info, 'Korean murim manhwa about Yeon Sowol.');
  assert.match(profilePrompt, /Профиль серии|постоянный профиль/);
  assert.match(profilePrompt, /мурим|культивац/);
  assert.match(profilePrompt, /Википед/);

  const profile = sanitizeSeriesProfile({
    seriesTitle: info.seriesTitle, russianTitle: 'В мурим с навыком мгновенного убийства',
    sourceLanguage: 'ko', genres: ['мурим', 'боевое фэнтези'], setting: 'Мир боевых искусств',
    synopsis: 'Школьник попадает в мир мурим.', styleGuide: 'Краткие живые реплики.',
    terminology: [{ source: 'sword aura', ru: 'аура меча', note: 'энергия клинка' }],
    characters: [{ source: 'Yeon Sowol', ru: 'Ён Соволь', gender: 'm', note: 'главный герой' }]
  }, info, { text: 'Korean murim manhwa.', sources: [{ title: 'Murim', url: 'https://en.wikipedia.org/wiki/Murim' }] });
  assert.equal(profile.generatedBy, 'ai');
  assert.ok(profile.terminology.some(term => term.source === 'sword aura' && term.ru === 'аура меча'));
  assert.ok(profile.terminology.some(term => term.source === 'cultivation' && term.ru === 'культивация'));
  assert.ok(profile.terminology.some(term => term.source === 'qi' && term.ru === 'ци'));
  assert.equal(profile.researchSources[0].url, 'https://en.wikipedia.org/wiki/Murim');
  assert.equal(profile.characters[0].ru, 'Ён Соволь');
  const promptText = profileForPrompt(profile);
  assert.match(promptText, /ПРОФИЛЬ СЕРИИ/);
  assert.match(promptText, /аура меча/);
  assert.match(promptText, /Ён Соволь \[муж\.\]/);
  const translation = buildTranslationPrompt({
    mode: 'manga', seriesTitle: info.seriesTitle, blocks: [{ id: '0:0', text: 'Use your sword aura.' }],
    profileText: promptText
  });
  assert.match(translation.prompt, /ПРОФИЛЬ СЕРИИ[\s\S]*аура меча[\s\S]*БЛОКИ ДЛЯ ПЕРЕВОДА/);
  assert.match(translation.prompt, /gather fire.*собирать|«сбор огня»/);

  // Without an AI answer a deterministic basic profile still seeds the genre
  // glossary so the very first chapter gets cultivation/murim terms.
  const basic = sanitizeSeriesProfile(null, info, { text: '' });
  assert.equal(basic.generatedBy, 'basic');
  assert.ok(basic.terminology.some(term => term.source === 'qi' && term.ru === 'ци'));
  assert.equal(basic.synopsis, info.description);
});

test('end-to-end text round trip through a fake provider transport', async () => {
  const blocks = [{ id: '7:0', text: 'WAIT FOR ME!' }, { id: '7:1', text: 'Hurry up.' }];
  const memory = emptyMemory('Demo');
  const { prompt, maxTokens } = buildTranslationPrompt({ mode: 'manga', seriesTitle: 'Demo', memoryText: memoryForPrompt(memory), blocks, sourceLanguage: 'auto' });
  const fetchImpl = async (url, options) => {
    assert.match(url, /api\.groq\.com/);
    const body = JSON.parse(options.body);
    const content = body.messages[0].content;
    const marker = 'БЛОКИ ДЛЯ ПЕРЕВОДА (JSON):\n';
    const start = content.indexOf(marker) + marker.length;
    const end = content.indexOf('\n\nФормат ответа', start);
    const payload = JSON.parse(content.slice(start, end));
    const translations = payload.blocks.map(block => ({ id: block.id, ru: 'ПЕРЕВОД: ' + block.text, kind: 'speech' }));
    return fakeResponse(200, { choices: [{ message: { content: '```json\n' + JSON.stringify({ translations, newNames: [], newTerms: [], chapterSummary: 'Сцена.', overallSummary: 'Начало.' }) + '\n```' }, finish_reason: 'stop' }] });
  };
  const result = await callProvider(routeFor('groq', 'gsk_fake'), prompt, maxTokens, { fetchImpl });
  const parsed = parseTranslationResponse(result.text, blocks);
  assert.deepEqual(parsed.items.map(item => item.id), ['7:0', '7:1']);
  assert.equal(parsed.items[0].ru, 'ПЕРЕВОД: WAIT FOR ME!');
  const merged = mergeMemory(memory, parsed.update, { url: 'https://example.org/ch/7', title: 'Глава 7' });
  assert.equal(merged.chapters.length, 1);
  assert.equal(merged.overallSummary, 'Начало.');
});
