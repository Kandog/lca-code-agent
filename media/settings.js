(function () {
  const vscode = acquireVsCodeApi();
  const form = document.getElementById('form');
  const statusEl = document.getElementById('status');
  const saveBtn = document.getElementById('saveBtn');
  const revertBtn = document.getElementById('revertBtn');

  const CUSTOM = '__custom__';
  let fields = [];
  let values = {};
  let env = {};
  let models = [];
  let modelsState = 'idle'; // idle | loading | ok | error
  let modelsError = '';
  let dirty = false;
  // Per model field: its <select>, its custom <input>.
  const modelControls = {};

  function el(tag, attrs, text) {
    const e = document.createElement(tag);
    if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function setStatus(text, cls) {
    statusEl.textContent = text;
    statusEl.className = cls || '';
  }

  function markDirty() {
    dirty = true;
    setStatus('Unsaved changes', 'dirty');
  }

  function currentProvider() {
    const p = form.querySelector('[name="provider"]');
    return p ? p.value : values.provider;
  }

  // ---------- reading the form ----------

  function readValue(f) {
    if (f.type === 'model') {
      const c = modelControls[f.key];
      return c.select.value === CUSTOM ? c.input.value.trim() : c.select.value;
    }
    const input = form.querySelector('[name="' + f.key + '"]');
    if (!input) return values[f.key];
    if (f.type === 'bool') return input.checked;
    if (f.type === 'number') return input.value === '' ? NaN : Number(input.value);
    return input.value;
  }

  function readForm() {
    const out = {};
    for (const f of fields) out[f.key] = readValue(f);
    return out;
  }

  // ---------- model pickers ----------

  function fillModelSelect(f) {
    const c = modelControls[f.key];
    const current = c.select.value === CUSTOM ? c.input.value.trim() : c.select.value || c.initial;
    c.select.innerHTML = '';
    if (f.emptyLabel !== undefined || f.key === 'anthropicModel') {
      c.select.appendChild(el('option', { value: '' }, f.emptyLabel || (env.anthropicModel ? '(from ANTHROPIC_MODEL)' : '(none)')));
    }
    const list = models.slice();
    if (current && !list.includes(current)) list.unshift(current);
    for (const m of list) {
      const label = models.includes(m) || modelsState !== 'ok' ? m : m + '  (not on server)';
      c.select.appendChild(el('option', { value: m }, label));
    }
    c.select.appendChild(el('option', { value: CUSTOM }, 'Custom model name...'));
    c.select.value = current || (c.select.options[0] ? c.select.options[0].value : CUSTOM);
    if (c.select.value !== CUSTOM) c.input.value = '';
    c.input.classList.toggle('hidden', c.select.value !== CUSTOM);
  }

  function refreshModelUI() {
    for (const f of fields) if (f.type === 'model') fillModelSelect(f);
    document.querySelectorAll('.models-status').forEach((s) => {
      s.className = 'models-status ' + modelsState;
      s.textContent =
        modelsState === 'loading'
          ? 'Loading models from the server...'
          : modelsState === 'ok'
            ? models.length + ' model(s) available on the server.'
            : modelsState === 'error'
              ? 'Could not load models: ' + modelsError
              : '';
    });
  }

  function requestModels() {
    modelsState = 'loading';
    refreshModelUI();
    vscode.postMessage({ type: 'listModels', values: readForm() });
  }

  // ---------- drawing the form ----------

  function fieldRow(f) {
    const row = el('div', { class: 'row', 'data-key': f.key });
    if (f.provider) row.dataset.provider = f.provider;
    const id = 'f_' + f.key;
    const label = el('label', { for: id }, f.label);
    const control = el('div', { class: 'control' });
    const v = values[f.key];

    if (f.type === 'bool') {
      row.classList.add('bool');
      const input = el('input', { type: 'checkbox', id, name: f.key });
      input.checked = !!v;
      input.addEventListener('change', markDirty);
      control.appendChild(input);
      control.appendChild(label);
      row.appendChild(control);
    } else {
      row.appendChild(label);
      if (f.type === 'select') {
        const select = el('select', { id, name: f.key });
        for (const o of f.options) select.appendChild(el('option', { value: o }, o));
        select.value = v;
        select.addEventListener('change', () => {
          markDirty();
          if (f.key === 'provider') {
            applyProvider();
            models = [];
            requestModels();
          }
        });
        control.appendChild(select);
      } else if (f.type === 'json') {
        const ta = el('textarea', { id, name: f.key, rows: '5', spellcheck: 'false' });
        ta.value = v;
        ta.addEventListener('input', () => {
          markDirty();
          try {
            const p = ta.value.trim() ? JSON.parse(ta.value) : {};
            ta.classList.toggle('invalid', !p || typeof p !== 'object' || Array.isArray(p));
          } catch {
            ta.classList.add('invalid');
          }
        });
        control.appendChild(ta);
      } else if (f.type === 'model') {
        const line = el('div', { class: 'model-line' });
        const select = el('select', { id });
        const refresh = el('button', { type: 'button', class: 'secondary', title: 'Ask the server which models it has' }, 'Refresh');
        line.appendChild(select);
        line.appendChild(refresh);
        const input = el('input', { type: 'text', class: 'hidden custom-model', placeholder: 'Model name, e.g. qwen2.5-coder-32b' });
        modelControls[f.key] = { select, input, initial: v || '' };
        select.addEventListener('change', () => {
          markDirty();
          input.classList.toggle('hidden', select.value !== CUSTOM);
          if (select.value === CUSTOM) input.focus();
        });
        input.addEventListener('input', markDirty);
        refresh.addEventListener('click', requestModels);
        control.appendChild(line);
        control.appendChild(input);
        control.appendChild(el('div', { class: 'models-status' }));
      } else {
        const input = el('input', { id, name: f.key, type: f.type === 'password' ? 'password' : f.type === 'number' ? 'number' : 'text' });
        if (f.type === 'number') {
          if (f.min !== undefined) input.min = f.min;
          if (f.max !== undefined) input.max = f.max;
          if (f.step !== undefined) input.step = f.step;
        }
        input.value = v === undefined || v === null ? '' : v;
        if (env[f.key] && !input.value) input.placeholder = '(from environment variable)';
        input.addEventListener('input', markDirty);
        if (['baseUrl', 'apiKey', 'anthropicBaseUrl', 'anthropicApiKey', 'anthropicAuthToken'].includes(f.key)) {
          input.addEventListener('change', requestModels);
        }
        if (f.type === 'password') {
          const wrap = el('div', { class: 'model-line' });
          const show = el('button', { type: 'button', class: 'secondary' }, 'Show');
          show.addEventListener('click', () => {
            const hidden = input.type === 'password';
            input.type = hidden ? 'text' : 'password';
            show.textContent = hidden ? 'Hide' : 'Show';
          });
          wrap.appendChild(input);
          wrap.appendChild(show);
          control.appendChild(wrap);
        } else {
          control.appendChild(input);
        }
      }
      row.appendChild(control);
    }
    if (f.help) row.appendChild(el('div', { class: 'help' }, f.help));
    return row;
  }

  function applyProvider() {
    const p = currentProvider();
    form.querySelectorAll('.row[data-provider]').forEach((r) => r.classList.toggle('hidden', r.dataset.provider !== p));
  }

  function render() {
    form.innerHTML = '';
    for (const k in modelControls) delete modelControls[k];
    const sections = [];
    for (const f of fields) if (!sections.includes(f.section)) sections.push(f.section);
    for (const s of sections) {
      const fs = el('fieldset');
      fs.appendChild(el('legend', null, s));
      for (const f of fields.filter((x) => x.section === s)) fs.appendChild(fieldRow(f));
      form.appendChild(fs);
    }
    applyProvider();
    refreshModelUI();
    dirty = false;
    setStatus('');
  }

  // ---------- buttons ----------

  saveBtn.addEventListener('click', () => {
    setStatus('Saving...');
    vscode.postMessage({ type: 'save', values: readForm() });
  });
  revertBtn.addEventListener('click', () => vscode.postMessage({ type: 'reload' }));
  document.getElementById('openJson').addEventListener('click', (e) => {
    e.preventDefault();
    vscode.postMessage({ type: 'openJson' });
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault();
      saveBtn.click();
    }
  });

  // ---------- messages from the extension ----------

  window.addEventListener('message', (event) => {
    const msg = event.data;
    switch (msg.type) {
      case 'config':
        fields = msg.fields;
        values = msg.values;
        env = msg.env || {};
        document.getElementById('filePath').textContent = msg.filePath;
        render();
        requestModels();
        break;
      case 'models':
        models = msg.models || [];
        modelsState = msg.error ? 'error' : 'ok';
        modelsError = msg.error || '';
        refreshModelUI();
        break;
      case 'saved':
        dirty = false;
        values = readForm();
        setStatus('Saved.', 'ok');
        break;
      case 'saveError':
        setStatus(msg.message, 'error');
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
