// Mock Safari WebExtension `browser` API for the local browser harness.
// The real Extension/Resources/content.js is loaded unmodified; only native
// OCR, provider calls and extension storage are simulated here.
(function () {
  const mem = {};
  try {
    window.sessionStorage.setItem('__mt_probe', '1');
    window.sessionStorage.removeItem('__mt_probe');
  } catch {
    const s = {};
    Object.defineProperty(window, 'sessionStorage', {
      value: {
        getItem: key => Object.prototype.hasOwnProperty.call(s, key) ? s[key] : null,
        setItem: (key, value) => { s[key] = String(value); },
        removeItem: key => { delete s[key]; }
      }
    });
  }

  const siteDictionary = {
    '腾讯动漫': 'Тенсент Аниме',
    '首页': 'Главная',
    '日漫': 'Японская манга',
    '韩漫': 'Корейская манхва',
    '排行榜': 'Рейтинг',
    '搜索': 'Поиск',
    '请输入作品名称': 'Введите название',
    '限时免费 · 每日更新': 'Бесплатно ограниченное время · Обновления каждый день',
    '新番上线 · 限时免费': 'Новая глава · Бесплатно ограниченное время',
    '热门推荐': 'Популярное',
    '热门排行': 'Топ рейтинга',
    '国漫': 'Китайские комиксы',
    '斗破苍穹': 'Боевое небо',
    '更新至第12话': 'Обновлено до 12-й главы',
    '一人之下': 'Под одним человеком',
    '更新至第580话': 'Обновлено до 580-й главы',
    '狐妖小红娘': 'Лисья фея-сваха',
    '更新至第460话': 'Обновлено до 460-й главы',
    '第1话': 'Глава 1',
    '第2话': 'Глава 2',
    '第3话': 'Глава 3',
    '开始阅读': 'Начать чтение',
    '腾讯动漫 版权所有': 'Тенсент Аниме. Все права защищены.',
    '2026.12.14-2026.12.20 统计进行中...': '14.12.2026–20.12.2026 · идёт подсчёт…',
    '359612张': '359612 шт.',
    '作品分类': 'Категории произведений',
    '全部作品': 'Все произведения',
    '作者中心': 'Центр авторов',
    '手机版': 'Мобильная версия',
    '登录': 'Войти',
    '注册': 'Регистрация',
    '漫画': 'Комиксы',
    '最新更新': 'Последние обновления'
  };
  const mangaDictionary = {
    '이 기술은 네 몸을 깨운다': 'Эта техника пробуждает твоё тело.',
    '你必须成为炼金炉': 'Ты должен стать алхимической печью.',
    '修行を続けろ': 'Продолжай совершенствоваться.',
    '새로운 힘이 깨어난다': 'Пробуждается новая сила.',
    '真气在经脉中流动': 'Истинная ци течёт по меридианам.',
    '次の段階へ進め': 'Переходи к следующей ступени.'
  };
  const ocrPages = [
    [
      { text: '이 기술은 네 몸을 깨운다', confidence: 0.93, x: 0.20, y: 0.15, w: 0.56, h: 0.04 },
      { text: '你必须成为炼金炉', confidence: 0.93, x: 0.34, y: 0.43, w: 0.50, h: 0.04 },
      { text: '修行を続けろ', confidence: 0.93, x: 0.22, y: 0.70, w: 0.44, h: 0.04 }
    ],
    [
      { text: '새로운 힘이 깨어난다', confidence: 0.93, x: 0.20, y: 0.15, w: 0.56, h: 0.04 },
      { text: '真气在经脉中流动', confidence: 0.93, x: 0.34, y: 0.43, w: 0.50, h: 0.04 },
      { text: '次の段階へ進め', confidence: 0.93, x: 0.22, y: 0.70, w: 0.44, h: 0.04 }
    ]
  ];
  const harness = window.__mtHarness = {
    ocrCalls: 0,
    ocrLanguages: [],
    ocrImageSizes: [],
    siteRequests: 0,
    mangaRequests: 0,
    profileRequests: 0,
    ocrPages,
    siteDictionary,
    mangaDictionary,
    lookupSite: text => siteDictionary[text] || ('[?] ' + text)
  };

  function delay(ms, value) {
    return new Promise(resolve => setTimeout(() => resolve(value), ms));
  }

  const jobs = new Map();
  let jobSeq = 0;

  async function handle(message) {
    switch (message.type) {
      case 'mt-settings-get':
        return { settings: { sourceLanguage: harness.sourceLanguage || 'auto', sfx: false } };
      case 'mt-config-get':
        return {
          config: {
            schema: 1,
            chunk: { maxChars: 5000, maxBlocks: 80 },
            prompt: { extraRules: '' },
            memory: { promptChars: 7000, recentChaptersInPrompt: 14 },
            render: { minCssPx: 12, sansFont: 'Trebuchet MS', titleFont: 'Arial' },
            sites: { readerSelectors: {}, extraMangaDomains: [], extraNovelDomains: [] },
            providers: {}, logs: { ntfyTopic: 'mtlogs-7f3k9q2x4m' }
          },
          url: 'mock://config'
        };
      case 'mt-profile-ensure':
        harness.profileRequests++;
        return { profile: { version: 1, seriesTitle: message.seriesTitle || '', genres: ['мурим'], terminology: [] } };
      case 'mt-log-upload':
        return { url: 'https://example.test/log', channel: false };
      case 'mt-ocr': {
        const pages = Array.isArray(harness.ocrPages) && harness.ocrPages.length ? harness.ocrPages : ocrPages;
        const index = Math.min(harness.ocrCalls, pages.length - 1);
        harness.ocrCalls++;
        harness.ocrLanguages.push(Array.isArray(message.languages) ? message.languages.slice() : []);
        harness.ocrImageSizes.push(typeof message.image === 'string' ? message.image.length : 0);
        return delay(Number(harness.ocrDelayMs) >= 0 ? Number(harness.ocrDelayMs) : 35, { lines: pages[index].map(line => ({ ...line })), width: 800, height: 1400 });
      }
      case 'mt-translate-batch-start': {
        const id = 'job' + (++jobSeq);
        const job = { state: 'pending' };
        jobs.set(id, job);
        delay(Number(harness.batchDelayMs) || 120).then(() => handle({ ...message, type: 'mt-translate-batch' })).then(
          result => {
            if (result && result.error) { job.state = 'error'; job.error = result; }
            else { job.state = 'done'; job.result = result || { items: [], route: '' }; }
          },
          error => { job.state = 'error'; job.error = { error: String(error && error.message || error) }; }
        );
        return { jobId: id };
      }
      case 'mt-translate-batch-poll': {
        const job = jobs.get(message.jobId);
        if (!job) return { error: 'Задача перевода потерялась, повторяю запрос.', code: 'job-lost' };
        if (job.state === 'pending') return { pending: true };
        jobs.delete(message.jobId);
        return job.state === 'error' ? job.error : job.result;
      }
      case 'mt-translate-batch': {
        harness.mangaRequests++;
        if (harness.failNextManga) {
          harness.failNextManga = false;
          return delay(60, { error: 'Тестовый сбой перевода', code: 'test' });
        }
        if (harness.dropNextMangaItems) {
          harness.dropNextMangaItems = false;
          return delay(60, { items: [], route: 'Mock dropped response' });
        }
        if (harness.blankNextMangaResponse) {
          harness.blankNextMangaResponse = false;
          return delay(60, undefined);
        }
        const blocks = Array.isArray(message.blocks) ? message.blocks : [];
        const dictionary = harness.mangaDictionary || mangaDictionary;
        const items = blocks.map(block => ({
          id: block.id,
          ru: dictionary[block.text.trim()] || ('Перевод: ' + block.text),
          kind: 'speech'
        }));
        return delay(Number(harness.batchDelayMs) || 80, { items, route: 'Mock Gemini 3.8 Flash', memory: {}, chapterSummary: '' });
      }
      case 'mt-site-translate': {
        harness.siteRequests++;
        if (harness.dropNextSiteItems) {
          harness.dropNextSiteItems = false;
          return delay(80, { translations: [], route: 'Mock dropped response' });
        }
        const items = Array.isArray(message.items) ? message.items : [];
        const translations = items.map(item => ({
          id: item.id,
          ru: harness.lookupSite(item.text)
        }));
        return delay(120, { translations, route: 'Mock Gemini 3.8 Flash' });
      }
      case 'mt-profile-get':
        return { profile: null };
      default:
        return { ok: true };
    }
  }

  window.browser = {
    runtime: {
      lastError: null,
      getManifest: () => ({ version: '0.1.22-harness' }),
      sendMessage: (message, callback) => {
        Promise.resolve().then(() => handle(message)).then(
          result => setTimeout(() => { try { if (typeof callback === 'function') callback(result); } catch {} }, 0),
          error => setTimeout(() => { try { if (typeof callback === 'function') callback({ error: String(error && error.message || error) }); } catch {} }, 0)
        );
      }
    },
    storage: {
      local: {
        get: async key => {
          if (key == null) return JSON.parse(JSON.stringify(mem));
          const keys = Array.isArray(key) ? key : [key];
          const out = {};
          for (const k of keys) if (Object.prototype.hasOwnProperty.call(mem, k)) out[k] = JSON.parse(JSON.stringify(mem[k]));
          return out;
        },
        set: async values => { for (const [k, v] of Object.entries(values || {})) mem[k] = JSON.parse(JSON.stringify(v)); }
      }
    }
  };

  // Expose the closed shadow root for the harness (clicking/inspecting only).
  const originalAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    return originalAttachShadow.call(this, { ...(init || {}), mode: 'open' });
  };

  window.__mtClickButton = function () {
    const host = document.querySelector('#manga-translate-host');
    const button = host && host.shadowRoot && host.shadowRoot.getElementById('mt-button');
    if (!button) return 'no-button';
    const rect = button.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, button: 0, pointerId: 7, pointerType: 'mouse', clientX: rect.left + 10, clientY: rect.top + 10 };
    button.dispatchEvent(new PointerEvent('pointerdown', init));
    button.dispatchEvent(new PointerEvent('pointerup', init));
    return 'clicked';
  };
})();
