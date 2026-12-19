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
      reject(new Error((error && error.message) || '\u041d\u0435\u0442 \u0441\u0432\u044f\u0437\u0438 \u0441 \u0440\u0430\u0441\u0448\u0438\u0440\u0435\u043d\u0438\u0435\u043c.'));
    };
    try {
      const maybe = browser.runtime.sendMessage(message, response => {
        const lastError = browser.runtime.lastError;
        if (lastError) fail(new Error(lastError.message || '\u041d\u0435\u0442 \u0441\u0432\u044f\u0437\u0438 \u0441 \u0440\u0430\u0441\u0448\u0438\u0440\u0435\u043d\u0438\u0435\u043c.'));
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
    status.textContent = 'OCR \u043d\u0430 \u0443\u0441\u0442\u0440\u043e\u0439\u0441\u0442\u0432\u0435 \u0433\u043e\u0442\u043e\u0432 \u00b7 iOS \u00b7 \u0432\u0435\u0440\u0441\u0438\u044f ' + (native.version || '?');
  } else {
    status.textContent = '\u041d\u0430\u0442\u0438\u0432\u043d\u044b\u0439 \u043e\u0431\u0440\u0430\u0431\u043e\u0442\u0447\u0438\u043a \u043d\u0435\u0434\u043e\u0441\u0442\u0443\u043f\u0435\u043d: ' + (native.error || '\u0432\u043a\u043b\u044e\u0447\u0438\u0442\u0435 \u0440\u0430\u0441\u0448\u0438\u0440\u0435\u043d\u0438\u0435 \u0432 \u043d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0430\u0445 Safari');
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
  byId('key-value').placeholder = provider.keyHint || '\u0432\u0441\u0442\u0430\u0432\u044c\u0442\u0435 \u043a\u043b\u044e\u0447';
}

function renderKeys() {
  const list = byId('key-list');
  const keys = state.keys || [];
  list.replaceChildren(...keys.map(key => {
    const output = node('output', {});
    const test = node('button', { class: 'small', type: 'button' }, '\u041f\u0440\u043e\u0432\u0435\u0440\u0438\u0442\u044c');
    test.addEventListener('click', async () => {
      output.textContent = '\u041f\u0440\u043e\u0432\u0435\u0440\u044f\u044e \u043a\u043b\u044e\u0447\u2026';
      test.disabled = true;
      try {
        const result = await rpc({ type: 'mt-key-test', id: key.id });
        output.textContent = '\u041a\u043b\u044e\u0447 \u0440\u0430\u0431\u043e\u0442\u0430\u0435\u0442 \u00b7 ' + result.ms + ' \u043c\u0441 \u00b7 \u043c\u043e\u0434\u0435\u043b\u044c ' + result.model;
      } catch (error) {
        output.textContent = error.message;
      } finally { test.disabled = false; }
    });
    const remove = node('button', { class: 'small danger', type: 'button' }, '\u0423\u0434\u0430\u043b\u0438\u0442\u044c');
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try { await rpc({ type: 'mt-key-remove', id: key.id }); await refresh(); }
      catch (error) { output.textContent = error.message; remove.disabled = false; }
    });
    const subtitle = key.model +
      (key.account ? ' \u00b7 \u0430\u043a\u043a\u0430\u0443\u043d\u0442 ' + key.account.slice(0, 6) + '\u2026' : '') +
      (key.hasKey ? '' : ' \u00b7 \u043a\u043b\u044e\u0447 \u043d\u0435 \u043d\u0430\u0439\u0434\u0435\u043d \u0432 \u0441\u0432\u044f\u0437\u043a\u0435 \u043a\u043b\u044e\u0447\u0435\u0439 \u2014 \u0443\u0434\u0430\u043b\u0438\u0442\u0435 \u0438 \u0434\u043e\u0431\u0430\u0432\u044c\u0442\u0435 \u0437\u0430\u043d\u043e\u0432\u043e');
    return node('li', { class: 'item' },
      node('div', { class: 'item-title' }, key.providerName + (key.label ? ' \u00b7 ' + key.label : '')),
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
    list.replaceChildren(node('li', { class: 'item' }, node('div', { class: 'item-sub' }, '\u0421\u0432\u043e\u0438\u0445 \u0441\u0430\u0439\u0442\u043e\u0432 \u043f\u043e\u043a\u0430 \u043d\u0435\u0442.')));
    return;
  }
  list.replaceChildren(...sites.map(site => {
    const remove = node('button', { class: 'small danger', type: 'button' }, '\u0423\u0434\u0430\u043b\u0438\u0442\u044c');
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        const result = await rpc({ type: 'mt-site-remove', domain: site.domain });
        if (state) state.customSites = result.sites || [];
        renderSites();
        byId('site-status').textContent = '\u0421\u0430\u0439\u0442 \u0443\u0434\u0430\u043b\u0451\u043d. \u041e\u0431\u043d\u043e\u0432\u0438\u0442\u0435 \u0441\u0442\u0440\u0430\u043d\u0438\u0446\u0443 \u0441\u0430\u0439\u0442\u0430 \u0432 Safari.';
      } catch (error) { remove.disabled = false; byId('site-status').textContent = error.message; }
    });
    const subtitle = (site.type === 'novel' ? '\u043d\u043e\u0432\u0435\u043b\u043b\u0430 (\u0442\u0435\u043a\u0441\u0442)' : '\u043c\u0430\u043d\u0433\u0430 (\u043a\u0430\u0440\u0442\u0438\u043d\u043a\u0438)') +
      (site.selector ? ' \u00b7 \u0441\u0435\u043b\u0435\u043a\u0442\u043e\u0440: ' + site.selector : ' \u00b7 \u0430\u0432\u0442\u043e\u043e\u043f\u0440\u0435\u0434\u0435\u043b\u0435\u043d\u0438\u0435');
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
    const view = node('button', { class: 'small', type: 'button' }, '\u041f\u043e\u043a\u0430\u0437\u0430\u0442\u044c');
    view.addEventListener('click', async () => {
      try {
        const result = await rpc({ type: 'mt-memory-get', key: memory.key });
        currentMemoryKey = memory.key;
        byId('memory-title').textContent = '\u041f\u0430\u043c\u044f\u0442\u044c: ' + (result.memory.seriesTitle || memory.key);
        byId('memory-text').textContent = result.prompt || '\u041f\u0430\u043c\u044f\u0442\u044c \u043f\u043e\u043a\u0430 \u043f\u0443\u0441\u0442\u0430.';
        const box = byId('memory-view');
        box.hidden = false; box.open = true;
        box.scrollIntoView({ block: 'nearest' });
      } catch (error) { view.textContent = '\u041e\u0448\u0438\u0431\u043a\u0430: ' + error.message; }
    });
    const remove = node('button', { class: 'small danger', type: 'button' }, '\u0423\u0434\u0430\u043b\u0438\u0442\u044c');
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        await rpc({ type: 'mt-memory-delete', key: memory.key });
        if (currentMemoryKey === memory.key) { currentMemoryKey = ''; byId('memory-view').hidden = true; }
        await refresh();
      } catch (error) { remove.disabled = false; }
    });
    const subtitle = memory.names + ' \u0438\u043c\u0451\u043d \u00b7 ' + memory.terms + ' \u0442\u0435\u0440\u043c\u0438\u043d\u043e\u0432 \u00b7 ' + memory.chapters + ' \u0433\u043b\u0430\u0432' +
      (memory.updatedAt ? ' \u00b7 \u043e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u043e ' + formatDate(memory.updatedAt) : '');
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
    box.textContent = '\u041f\u043e\u0441\u043b\u0435\u0434\u043d\u0438\u0439 \u043e\u0442\u043f\u0440\u0430\u0432\u043b\u0435\u043d\u043d\u044b\u0439 \u043b\u043e\u0433: ' + state.lastLogUrl;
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
    status.textContent = '\u0424\u043e\u043d\u043e\u0432\u0430\u044f \u0447\u0430\u0441\u0442\u044c \u0440\u0430\u0441\u0448\u0438\u0440\u0435\u043d\u0438\u044f \u043d\u0435 \u043e\u0442\u0432\u0435\u0447\u0430\u0435\u0442: ' + error.message;
  }
}

async function importKeyText(text) {
  const status = byId('import-status');
  status.textContent = '\u0420\u0430\u0437\u0431\u0438\u0440\u0430\u044e \u043a\u043b\u044e\u0447\u0438\u2026';
  try {
    const result = await rpc({ type: 'mt-keys-import', text });
    const parts = Object.entries(result.summary || {}).map(([name, count]) => name + ': ' + count);
    status.textContent = '\u0414\u043e\u0431\u0430\u0432\u043b\u0435\u043d\u043e \u043a\u043b\u044e\u0447\u0435\u0439: ' + result.added + (parts.length ? ' (' + parts.join(', ') + ')' : '') +
      (result.skipped ? ' \u00b7 \u043f\u0440\u043e\u043f\u0443\u0449\u0435\u043d\u043e: ' + result.skipped : '') +
      (result.added ? '. \u041d\u0430\u0436\u043c\u0438\u0442\u0435 \u00ab\u041f\u0440\u043e\u0432\u0435\u0440\u0438\u0442\u044c\u00bb \u0443 \u043a\u043b\u044e\u0447\u0430.' : '. \u041d\u043e\u0432\u044b\u0445 \u043a\u043b\u044e\u0447\u0435\u0439 \u043d\u0435 \u043d\u0430\u0439\u0434\u0435\u043d\u043e.');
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
    if (!area.value.trim()) { byId('import-status').textContent = '\u0412\u0441\u0442\u0430\u0432\u044c\u0442\u0435 \u0442\u0435\u043a\u0441\u0442 \u0444\u0430\u0439\u043b\u0430 \u0441 \u043a\u043b\u044e\u0447\u0430\u043c\u0438.'; return; }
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
    if (!key) { status.textContent = '\u0412\u0441\u0442\u0430\u0432\u044c\u0442\u0435 \u043a\u043b\u044e\u0447.'; return; }
    button.disabled = true;
    status.textContent = '\u0421\u043e\u0445\u0440\u0430\u043d\u044f\u044e \u043a\u043b\u044e\u0447 \u0432 \u0441\u0432\u044f\u0437\u043a\u0435 \u043a\u043b\u044e\u0447\u0435\u0439\u2026';
    try {
      await rpc({ type: 'mt-key-add', provider, model, account, key });
      byId('key-value').value = '';
      byId('key-account').value = '';
      status.textContent = '\u041a\u043b\u044e\u0447 \u0434\u043e\u0431\u0430\u0432\u043b\u0435\u043d. \u041d\u0430\u0436\u043c\u0438\u0442\u0435 \u00ab\u041f\u0440\u043e\u0432\u0435\u0440\u0438\u0442\u044c\u00bb, \u0447\u0442\u043e\u0431\u044b \u0443\u0431\u0435\u0434\u0438\u0442\u044c\u0441\u044f, \u0447\u0442\u043e \u043e\u043d \u0440\u0430\u0431\u043e\u0442\u0430\u0435\u0442.';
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
    if (!domain) { status.textContent = '\u0412\u0432\u0435\u0434\u0438\u0442\u0435 \u0434\u043e\u043c\u0435\u043d, \u043d\u0430\u043f\u0440\u0438\u043c\u0435\u0440 example.com.'; return; }
    button.disabled = true;
    status.textContent = '\u0421\u043e\u0445\u0440\u0430\u043d\u044f\u044e \u0441\u0430\u0439\u0442\u2026';
    try {
      const result = await rpc({ type: 'mt-site-add', domain, siteType: type, selector });
      if (state) state.customSites = result.sites || [];
      byId('site-domain').value = '';
      byId('site-selector').value = '';
      renderSites();
      status.textContent = '\u0421\u0430\u0439\u0442 \u0434\u043e\u0431\u0430\u0432\u043b\u0435\u043d. \u041e\u0431\u043d\u043e\u0432\u0438\u0442\u0435 \u0441\u0442\u0440\u0430\u043d\u0438\u0446\u0443 \u0441\u0430\u0439\u0442\u0430 \u0432 Safari \u2014 \u043a\u043d\u043e\u043f\u043a\u0430 \u043f\u0435\u0440\u0435\u0432\u043e\u0434\u0430 \u043f\u043e\u044f\u0432\u0438\u0442\u0441\u044f.';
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
      status.textContent = '\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438 \u0441\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u044b.';
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  });
}

bind();
refresh();
