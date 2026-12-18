// Popup (toolbar) UI. All privileged work happens in background.js;
// this page only renders state and sends mt-* messages.

let state = null;
let currentMemoryKey = '';

function rpc(message) {
  // Works with both promise-based and callback-based runtime.sendMessage.
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = response => {
      if (settled) return;
      settled = true;
      if (response && response.error) reject(new Error(response.error));
      else resolve(response);
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      reject(new Error((error && error.message) || 'Нет связи с расширением.'));
    };
    try {
      const maybe = browser.runtime.sendMessage(message, response => {
        const lastError = browser.runtime.lastError;
        if (lastError) fail(new Error(lastError.message || 'Нет связи с расширением.'));
        else finish(response);
      });
      if (maybe && typeof maybe.then === 'function') maybe.then(finish, fail);
    } catch (error) { fail(error); }
  });
}

function byId(id) { return document.getElementById(id); }

function node(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (name === 'class') element.className = value;
    else if (name.startsWith('on') && typeof value === 'function') element.addEventListener(name.slice(2), value);
    else element.setAttribute(name, String(value));
  }
  for (const child of children) {
    if (child == null) continue;
    element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}

function formatDate(timestamp) {
  try {
    return new Date(timestamp).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch { return ''; }
}

function providerMeta(providerId) {
  return (state.providers || []).find(item => item.id === providerId) || { id: providerId, name: providerId, defaultModel: '', models: [], keyHint: '', needsAccount: false };
}

function renderNativeStatus() {
  const status = byId('native-status');
  const native = state.native || {};
  status.classList.toggle('bad', !native.ok);
  if (native.ok) {
    status.textContent = 'OCR на устройстве готов · iOS · версия ' + (native.version || '?');
  } else {
    status.textContent = 'Нативный обработчик недоступен: ' + (native.error || 'включите расширение в настройках Safari');
  }
}

function renderProviders() {
  const select = byId('key-provider');
  const previous = select.value;
  select.replaceChildren(...(state.providers || []).map(provider => node('option', { value: provider.id }, provider.name)));
  if (previous && (state.providers || []).some(provider => provider.id === previous)) select.value = previous;
  syncProviderFields();
}

function syncProviderFields() {
  const provider = providerMeta(byId('key-provider').value);
  const model = byId('key-model');
  const list = byId('model-list');
  list.replaceChildren(...(provider.models || []).map(item => node('option', { value: item })));
  model.value = provider.defaultModel || '';
  model.placeholder = provider.defaultModel || '';
  byId('account-row').hidden = !provider.needsAccount;
  byId('key-value').placeholder = provider.keyHint || 'вставьте ключ';
}

function renderKeys() {
  const list = byId('key-list');
  const keys = state.keys || [];
  list.replaceChildren(...keys.map(key => {
    const output = node('output', {});
    const test = node('button', { class: 'small', type: 'button' }, 'Проверить');
    test.addEventListener('click', async () => {
      output.textContent = 'Проверяю ключ…';
      test.disabled = true;
      try {
        const result = await rpc({ type: 'mt-key-test', id: key.id });
        output.textContent = 'Ключ работает · ' + result.ms + ' мс · модель ' + result.model;
      } catch (error) {
        output.textContent = error.message;
      } finally { test.disabled = false; }
    });
    const remove = node('button', { class: 'small danger', type: 'button' }, 'Удалить');
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try { await rpc({ type: 'mt-key-remove', id: key.id }); await refresh(); }
      catch (error) { output.textContent = error.message; remove.disabled = false; }
    });
    const subtitle = key.model +
      (key.account ? ' · аккаунт ' + key.account.slice(0, 6) + '…' : '') +
      (key.hasKey ? '' : ' · ключ не найден в связке ключей — удалите и добавьте заново');
    return node('li', { class: 'item' },
      node('div', { class: 'item-title' }, key.providerName + (key.label ? ' · ' + key.label : '')),
      node('div', { class: 'item-sub' }, subtitle),
      node('div', { class: 'item-actions' }, test, remove, output)
    );
  }));
}

function renderSettings() {
  const select = byId('setting-language');
  const language = (state.settings && state.settings.sourceLanguage) || 'auto';
  if ([...select.options].some(option => option.value === language)) select.value = language;
  byId('setting-sfx').checked = Boolean(state.settings && state.settings.sfx);
}

function renderSites() {
  const list = byId('site-list');
  if (!list) return;
  const sites = state.customSites || [];
  if (!sites.length) {
    list.replaceChildren(node('li', { class: 'item' }, node('div', { class: 'item-sub' }, 'Своих сайтов пока нет.')));
    return;
  }
  list.replaceChildren(...sites.map(site => {
    const remove = node('button', { class: 'small danger', type: 'button' }, 'Удалить');
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        const result = await rpc({ type: 'mt-site-remove', domain: site.domain });
        if (state) state.customSites = result.sites || [];
        renderSites();
        byId('site-status').textContent = 'Сайт удалён. Обновите страницу сайта в Safari.';
      } catch (error) { remove.disabled = false; byId('site-status').textContent = error.message; }
    });
    const subtitle = (site.type === 'novel' ? 'новелла (текст)' : 'манга (картинки)') +
      (site.selector ? ' · селектор: ' + site.selector : ' · автоопределение');
    return node('li', { class: 'item' },
      node('div', { class: 'item-title' }, site.domain),
      node('div', { class: 'item-sub' }, subtitle),
      node('div', { class: 'item-actions' }, remove)
    );
  }));
}

function renderMemories() {
  const list = byId('memory-list');
  const memories = state.memories || [];
  list.replaceChildren(...memories.map(memory => {
    const view = node('button', { class: 'small', type: 'button' }, 'Показать');
    view.addEventListener('click', async () => {
      try {
        const result = await rpc({ type: 'mt-memory-get', key: memory.key });
        currentMemoryKey = memory.key;
        byId('memory-title').textContent = 'Память: ' + (result.memory.seriesTitle || memory.key);
        byId('memory-text').textContent = result.prompt || 'Память пока пуста.';
        const box = byId('memory-view');
        box.hidden = false; box.open = true;
        box.scrollIntoView({ block: 'nearest' });
      } catch (error) { view.textContent = 'Ошибка: ' + error.message; }
    });
    const remove = node('button', { class: 'small danger', type: 'button' }, 'Удалить');
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        await rpc({ type: 'mt-memory-delete', key: memory.key });
        if (currentMemoryKey === memory.key) { currentMemoryKey = ''; byId('memory-view').hidden = true; }
        await refresh();
      } catch (error) { remove.disabled = false; }
    });
    const subtitle = memory.names + ' имён · ' + memory.terms + ' терминов · ' + memory.chapters + ' глав' +
      (memory.updatedAt ? ' · обновлено ' + formatDate(memory.updatedAt) : '');
    return node('li', { class: 'item' },
      node('div', { class: 'item-title' }, memory.seriesTitle || memory.key),
      node('div', { class: 'item-sub' }, subtitle),
      node('div', { class: 'item-actions' }, view, remove)
    );
  }));
}

function renderLastLog() {
  const box = byId('last-log');
  if (!box) return;
  if (state && state.lastLogUrl) {
    box.hidden = false;
    box.textContent = 'Последний отправленный лог: ' + state.lastLogUrl;
  } else {
    box.hidden = true;
    box.textContent = '';
  }
}

function render() {
  if (!state) return;
  byId('version').textContent = state.version ? 'v' + state.version : '';
  renderNativeStatus();
  renderProviders();
  renderKeys();
  renderSettings();
  renderSites();
  renderMemories();
  renderLastLog();
}

async function refresh() {
  try {
    state = await rpc({ type: 'mt-boot' });
    render();
  } catch (error) {
    const status = byId('native-status');
    status.classList.add('bad');
    status.textContent = 'Фоновая часть расширения не отвечает: ' + error.message;
  }
}

async function importKeyText(text) {
  const status = byId('import-status');
  status.textContent = 'Разбираю ключи…';
  try {
    const result = await rpc({ type: 'mt-keys-import', text });
    const parts = Object.entries(result.summary || {}).map(([name, count]) => name + ': ' + count);
    status.textContent = 'Добавлено ключей: ' + result.added + (parts.length ? ' (' + parts.join(', ') + ')' : '') +
      (result.skipped ? ' · пропущено: ' + result.skipped : '') +
      (result.added ? '. Нажмите «Проверить» у ключа.' : '. Новых ключей не найдено.');
    await refresh();
  } catch (error) {
    status.textContent = error.message;
  }
}

function bind() {
  byId('key-provider').addEventListener('change', syncProviderFields);

  byId('import-files').addEventListener('change', async event => {
    const input = event.currentTarget || byId('import-files');
    const files = [...(input.files || [])];
    if (!files.length) return;
    let text = '';
    for (const file of files) {
      try { if (file.size <= 200_000) text += '\n' + await file.text(); } catch { /* ignore unreadable file */ }
    }
    input.value = '';
    await importKeyText(text);
  });

  byId('import-text-btn').addEventListener('click', async () => {
    const area = byId('import-text');
    if (!area.value.trim()) { byId('import-status').textContent = 'Вставьте текст файла с ключами.'; return; }
    await importKeyText(area.value);
    area.value = '';
  });

  byId('key-add').addEventListener('click', async () => {
    const button = byId('key-add');
    const status = byId('key-status');
    const provider = byId('key-provider').value;
    const model = byId('key-model').value.trim();
    const account = byId('key-account').value.trim();
    const key = byId('key-value').value.trim();
    if (!key) { status.textContent = 'Вставьте ключ.'; return; }
    button.disabled = true;
    status.textContent = 'Сохраняю ключ в связке ключей…';
    try {
      await rpc({ type: 'mt-key-add', provider, model, account, key });
      byId('key-value').value = '';
      byId('key-account').value = '';
      status.textContent = 'Ключ добавлен. Нажмите «Проверить», чтобы убедиться, что он работает.';
      await refresh();
    } catch (error) {
      status.textContent = error.message;
    } finally { button.disabled = false; }
  });

  byId('site-add').addEventListener('click', async () => {
    const button = byId('site-add');
    const status = byId('site-status');
    const domain = byId('site-domain').value.trim();
    const type = byId('site-type').value;
    const selector = byId('site-selector').value.trim();
    if (!domain) { status.textContent = 'Введите домен, например example.com.'; return; }
    button.disabled = true;
    status.textContent = 'Сохраняю сайт…';
    try {
      const result = await rpc({ type: 'mt-site-add', domain, siteType: type, selector });
      if (state) state.customSites = result.sites || [];
      byId('site-domain').value = '';
      byId('site-selector').value = '';
      renderSites();
      status.textContent = 'Сайт добавлен. Обновите страницу сайта в Safari — кнопка перевода появится.';
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  });

  byId('settings-save').addEventListener('click', async () => {
    const status = byId('settings-status');
    const button = byId('settings-save');
    button.disabled = true;
    try {
      const result = await rpc({ type: 'mt-settings-save', patch: { sourceLanguage: byId('setting-language').value, sfx: byId('setting-sfx').checked } });
      if (state) state.settings = result.settings;
      status.textContent = 'Настройки сохранены.';
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  });
}

bind();
refresh();
