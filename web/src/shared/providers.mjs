// Text-only LLM providers. Keys never live here: they are read from the iOS
// Keychain through the native handler at request time.

export const PROVIDERS = {
  groq: {
    id: 'groq', name: 'Groq', prefix: 'GROQ',
    defaultModel: 'openai/gpt-oss-120b',
    models: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'],
    keyHint: 'gsk_…', detect: 'gsk_', needsAccount: false,
    keysUrl: 'https://console.groq.com/keys'
  },
  gemini: {
    id: 'gemini', name: 'Google Gemini', prefix: 'GEMINI',
    defaultModel: 'gemini-3.8-flash',
    models: ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-3.6-flash'],
    keyHint: 'AIza…', detect: 'AIza', needsAccount: false,
    keysUrl: 'https://aistudio.google.com/apikey'
  },
  cloudflare: {
    id: 'cloudflare', name: 'Cloudflare Workers AI', prefix: 'CLOUDFLARE',
    defaultModel: '@cf/google/gemma-4-26b-a4b-it',
    models: ['@cf/google/gemma-4-26b-a4b-it'],
    keyHint: 'токен Workers AI', detect: '', needsAccount: true,
    keysUrl: 'https://dash.cloudflare.com/profile/api-tokens'
  },
  openrouter: {
    id: 'openrouter', name: 'OpenRouter', prefix: 'OPENROUTER',
    defaultModel: 'google/gemma-4-31b-it:free',
    models: ['google/gemma-4-31b-it:free', 'google/gemma-4-26b-a4b-it:free', 'baidu/ernie-5.5-flash-preview:free'],
    keyHint: 'sk-or-v1-…', detect: 'sk-or-v1-', needsAccount: false,
    keysUrl: 'https://openrouter.ai/keys'
  },
  cohere: {
    id: 'cohere', name: 'Cohere', prefix: 'COHERE',
    defaultModel: 'command-a-translate-08-2025',
    models: ['command-a-translate-08-2025', 'command-a-vision-07-2025'],
    keyHint: 'ключ Cohere', detect: '', needsAccount: false,
    keysUrl: 'https://dashboard.cohere.com/api-keys'
  }
};

export const PROVIDER_ORDER = ['groq', 'gemini', 'cloudflare', 'openrouter', 'cohere'];

export function detectProvider(key) {
  const value = String(key ?? '').trim();
  if (value.startsWith('sk-or-v1-')) return 'openrouter';
  if (value.startsWith('gsk_')) return 'groq';
  if (value.startsWith('AIza')) return 'gemini';
  return '';
}

export function routeFor(providerId, key, account, model) {
  const meta = PROVIDERS[providerId];
  if (!meta) throw new Error('Неизвестный провайдер: ' + providerId);
  return { provider: providerId, model: model || meta.defaultModel, key, account: account || '' };
}

export function buildRequest(route, prompt, maxTokens) {
  const meta = PROVIDERS[route.provider];
  if (!meta) throw new Error('Неизвестный провайдер: ' + route.provider);
  const model = route.model || meta.defaultModel;
  if (route.provider === 'openrouter') {
    if (!model.endsWith(':free')) {
      throw Object.assign(new Error('OpenRouter: разрешены только бесплатные модели с суффиксом :free.'), { status: 400 });
    }
    return {
      url: 'https://openrouter.ai/api/v1/chat/completions',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + route.key },
      body: {
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature: 0.2,
        provider: { max_price: { prompt: 0, completion: 0, request: 0, image: 0 } }
      }
    };
  }
  if (route.provider === 'groq') {
    const body = {
      model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: maxTokens,
      temperature: 0.2
    };
    if (/gpt-oss/i.test(model)) body.reasoning_effort = 'low';
    return {
      url: 'https://api.groq.com/openai/v1/chat/completions',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + route.key },
      body
    };
  }
  if (route.provider === 'cloudflare') {
    if (!/^[a-f\d]{32}$/i.test(route.account || '')) {
      throw Object.assign(new Error('Cloudflare: нужен Account ID из 32 hex-символов.'), { status: 400 });
    }
    const body = {
      model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: maxTokens,
      temperature: 0.2
    };
    if (model === '@cf/google/gemma-4-26b-a4b-it') body.chat_template_kwargs = { enable_thinking: false };
    return {
      url: 'https://api.cloudflare.com/client/v4/accounts/' + route.account + '/ai/v1/chat/completions',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + route.key },
      body
    };
  }
  if (route.provider === 'gemini') {
    const generationConfig = { temperature: 0.2, maxOutputTokens: maxTokens, responseMimeType: 'application/json' };
    // Gemini 3 models think by default (MEDIUM/HIGH = slow). Translation and
    // terminology extraction do not need deep reasoning: LOW for Flash and
    // MINIMAL for Flash-Lite give Torii-like latency on the same API key.
    const modelName = String(model || '');
    if (/gemini-3/i.test(modelName)) {
      generationConfig.thinkingConfig = { thinkingLevel: /flash-lite/i.test(modelName) ? 'MINIMAL' : 'LOW' };
    } else if (/gemini-2\.5-flash/i.test(modelName)) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
    return {
      url: 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': route.key },
      body: {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig
      }
    };
  }
  if (route.provider === 'cohere') {
    return {
      url: 'https://api.cohere.com/v2/chat',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + route.key },
      body: {
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature: 0.2
      }
    };
  }
  throw new Error('Неизвестный провайдер: ' + route.provider);
}

export function parseAnswer(provider, data) {
  if (provider === 'gemini') {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) return parts.filter(part => part && !part.thought).map(part => part.text ?? '').join('');
    return '';
  }
  if (provider === 'cohere') {
    const content = data?.message?.content;
    if (Array.isArray(content)) return content.map(part => part?.text ?? '').join('');
    if (typeof content === 'string') return content;
    return '';
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('');
  return '';
}

export function providerErrorMessage(providerName, status) {
  if (status === 401 || status === 403) return providerName + ': ключ отклонён или нет доступа к модели (HTTP ' + status + ').';
  if (status === 402) return providerName + ': требуется баланс или оплата (HTTP 402).';
  if (status === 404) return providerName + ': модель не найдена (HTTP 404).';
  if (status === 429) return providerName + ': лимит запросов, попробуйте позже (HTTP 429).';
  if (status === 413) return providerName + ': запрос слишком большой (HTTP 413).';
  if (status >= 500) return providerName + ': сервис временно недоступен (HTTP ' + status + ').';
  return providerName + ': ошибка HTTP ' + status + '.';
}

export async function callProvider(route, prompt, maxTokens, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || 75_000;
  const meta = PROVIDERS[route.provider];
  if (!meta) throw Object.assign(new Error('Неизвестный провайдер: ' + route.provider), { status: 400 });
  if (!route.key) throw Object.assign(new Error(meta.name + ': ключ не задан.'), { status: 401 });
  const request = buildRequest(route, prompt, maxTokens);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  try {
    response = await fetchImpl(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: controller ? controller.signal : undefined,
      credentials: 'omit',
      redirect: 'error'
    });
  } catch (error) {
    const aborted = error?.name === 'AbortError';
    throw Object.assign(new Error(aborted ? meta.name + ': превышено время ожидания.' : meta.name + ': нет связи с сервисом.'), {
      status: 0, code: aborted ? 'timeout' : 'network'
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!response.ok) {
    let detail = '';
    try { detail = await response.text(); } catch { /* ignore */ }
    let retryAfter = 0;
    const header = response.headers?.get?.('retry-after');
    if (header) {
      const seconds = Number(header);
      if (Number.isFinite(seconds)) retryAfter = seconds * 1000;
      else {
        const at = Date.parse(header);
        if (Number.isFinite(at)) retryAfter = Math.max(0, at - Date.now());
      }
    }
    let status = response.status;
    let code = '';
    const limit = detail.match(/\blimit[:\s]+([\d,]+)/i);
    const requested = detail.match(/\brequested[:\s]+([\d,]+)/i);
    if (status === 429) {
      const delay = detail.match(/try again in\s+([\d.]+)\s*(ms|s|m)\b/i);
      if (!retryAfter && delay) retryAfter = Number(delay[1]) * ({ ms: 1, s: 1000, m: 60000 }[delay[2].toLowerCase()] || 1000);
      if (/request too large|reduce the (?:messages|length)/i.test(detail) ||
          (limit && requested && Number(requested[1].replaceAll(',', '')) > Number(limit[1].replaceAll(',', '')))) {
        status = 413;
      }
    }
    if (status === 413) code = 'truncated';
    throw Object.assign(new Error(providerErrorMessage(meta.name, status)), {
      status, retryAfter, code, detail: String(detail).slice(0, 400)
    });
  }
  let data;
  try { data = await response.json(); } catch {
    throw Object.assign(new Error(meta.name + ': ответ не является JSON.'), { status: 502, code: 'response-format' });
  }
  const finish = data?.candidates?.[0]?.finishReason ?? data?.choices?.[0]?.finish_reason;
  if (['MAX_TOKENS', 'length', 'max_tokens'].includes(finish)) {
    throw Object.assign(new Error(meta.name + ': ответ обрезан лимитом длины.'), { status: 413, code: 'truncated' });
  }
  const text = parseAnswer(route.provider, data);
  if (!text || !String(text).trim()) {
    throw Object.assign(new Error(meta.name + ': пустой ответ модели.'), { status: 502, code: 'response-format' });
  }
  return { text: String(text), model: request.body.model };
}
