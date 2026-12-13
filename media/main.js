(function () {
  const vscode = acquireVsCodeApi();

  const messagesEl = document.getElementById('messages');
  const sessionsPanelEl = document.getElementById('sessions-panel');
  const skillMenuEl = document.getElementById('skill-menu');
  const inputEl = document.getElementById('input');
  const sendBtn = document.getElementById('sendBtn');
  const newChatBtn = document.getElementById('newChatBtn');
  const saveBtn = document.getElementById('saveBtn');
  const sessionsBtn = document.getElementById('sessionsBtn');
  const logBtn = document.getElementById('logBtn');
  const planModeBtn = document.getElementById('planModeBtn');
  const actModeBtn = document.getElementById('actModeBtn');
  const modelSelect = document.getElementById('modelSelect');
  const settingsBtn = document.getElementById('settingsBtn');

  let allSkills = [];
  let sessionsPanelOpen = false;
  let thinkingEl = null;
  let currentMode = 'act';

  // ---------- small helpers ----------

  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // ---------- plain chat bubbles (user text, plain errors/warnings) ----------

  function appendMessage(label, text, cls) {
    const div = el('div', 'msg ' + (cls || ''));
    div.appendChild(el('div', 'msg-label', label));
    const body = el('div', 'msg-body');
    body.textContent = text;
    div.appendChild(body);
    messagesEl.appendChild(div);
    scrollToBottom();
    return div;
  }

  // ---------- lightweight markdown: headings, lists, bold/inline-code, fenced code blocks ----------

  function renderInline(parent, text) {
    const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
    let lastIndex = 0;
    let match;
    while ((match = tokenRegex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }
      const token = match[0];
      if (token.startsWith('**')) {
        parent.appendChild(el('strong', undefined, token.slice(2, -2)));
      } else {
        parent.appendChild(el('code', 'inline-code', token.slice(1, -1)));
      }
      lastIndex = tokenRegex.lastIndex;
    }
    if (lastIndex < text.length) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
  }

  function renderMarkdownBlock(container, text) {
    const lines = text.split('\n');
    let i = 0;
    let listEl = null;
    let listType = null;
    let paraBuffer = [];

    function flushPara() {
      if (paraBuffer.length) {
        const p = el('div', 'md-para');
        renderInline(p, paraBuffer.join(' '));
        container.appendChild(p);
        paraBuffer = [];
      }
    }

    function closeList() {
      if (listEl) {
        container.appendChild(listEl);
        listEl = null;
        listType = null;
      }
    }

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (trimmed === '') {
        flushPara();
        closeList();
        i++;
        continue;
      }

      const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
      if (headingMatch) {
        flushPara();
        closeList();
        const level = Math.min(headingMatch[1].length, 6);
        const h = el('div', 'md-heading md-h' + level);
        renderInline(h, headingMatch[2]);
        container.appendChild(h);
        i++;
        continue;
      }

      const numberedMatch = trimmed.match(/^\d+\.\s+(.*)$/);
      const bulletMatch = trimmed.match(/^[-*]\s+(.*)$/);

      if (numberedMatch || bulletMatch) {
        flushPara();
        const wantType = numberedMatch ? 'ol' : 'ul';
        if (!listEl || listType !== wantType) {
          closeList();
          listEl = document.createElement(wantType);
          listEl.className = 'md-list';
          listType = wantType;
        }
        const li = document.createElement('li');
        renderInline(li, (numberedMatch || bulletMatch)[1]);
        listEl.appendChild(li);
        i++;
        continue;
      }

      closeList();
      paraBuffer.push(trimmed);
      i++;
    }

    flushPara();
    closeList();
  }

  function renderRichText(container, text) {
    const segments = text.split('```');
    segments.forEach((segment, idx) => {
      if (idx % 2 === 1) {
        const lines = segment.split('\n');
        if (lines[0] && /^[\w+-]{0,20}$/.test(lines[0].trim())) {
          lines.shift();
        }
        const code = lines.join('\n').replace(/\n$/, '');
        const pre = el('pre', 'code-block');
        pre.appendChild(el('code', undefined, code));
        container.appendChild(pre);
      } else if (segment.trim()) {
        const wrap = el('div', 'prose');
        renderMarkdownBlock(wrap, segment.replace(/^\n+|\n+$/g, ''));
        container.appendChild(wrap);
      }
    });
  }

  function appendAssistantText(text) {
    const div = el('div', 'msg assistant');
    div.appendChild(el('div', 'msg-label', 'Assistant'));
    const body = el('div', 'msg-body rich');
    renderRichText(body, text);
    div.appendChild(body);
    messagesEl.appendChild(div);
    scrollToBottom();
  }

  // ---------- Claude-Code-style tool call lines ----------

  function primaryArg(toolName, args) {
    args = args || {};
    switch (toolName) {
      case 'list_files':
        return args.path || '.';
      case 'search_files':
        return (args.pattern || '') + (args.glob ? ', ' + args.glob : '') + (args.path ? ' in ' + args.path : '');
      case 'read_file':
        return (args.path || '') + (args.offset ? ':' + args.offset : '');
      case 'write_file':
      case 'replace_in_file':
      case 'delete_file':
        return args.path || '';
      case 'execute_command': {
        const c = args.command || '';
        return c.length > 70 ? c.slice(0, 67) + '...' : c;
      }
      default:
        try {
          return JSON.stringify(args);
        } catch {
          return '';
        }
    }
  }

  function toolVerb(toolName) {
    const verbs = {
      list_files: 'List',
      read_file: 'Read',
      search_files: 'Search',
      write_file: 'Write',
      replace_in_file: 'Edit',
      delete_file: 'Delete',
      execute_command: 'Run',
    };
    return verbs[toolName] || toolName;
  }

  function prettyToolName(name) {
    if (name && name.indexOf('mcp__') === 0) {
      const parts = name.split('__');
      if (parts.length >= 3) return parts[1] + ': ' + parts.slice(2).join('__');
    }
    return name;
  }

  function appendToolStart(toolName, args) {
    if (toolName === 'update_plan') return; // the plan card below already shows this
    const div = el('div', 'tool-line');
    div.appendChild(el('span', 'tool-bullet', '●'));
    const label = toolName && toolName.indexOf('mcp__') === 0 ? prettyToolName(toolName) : toolVerb(toolName);
    div.appendChild(el('span', 'tool-text', ' ' + label + '(' + primaryArg(toolName, args) + ')'));
    messagesEl.appendChild(div);
    scrollToBottom();
  }

  // Edit refusals the agent is expected to recover from by itself (it gets
  // the full message and retries). Shown as a quiet note, not a red error,
  // since there's nothing for the user to do. Anything else stays an error.
  const RECOVERABLE_EDIT_ERRORS = [
    [/"search" text was not found/, "Edit not applied yet: the text to replace didn't match the file. The agent has the details and will adjust."],
    [/"search" text matches \d+ places/, 'Edit not applied yet: the text matched more than one place. The agent will make it more specific.'],
    [/have not read .* in this conversation/, 'Edit held until the agent reads the file first.'],
    [/has changed on disk since you last read/, 'Edit held: the file changed since the agent read it, so it will re-read it first.'],
    [/"search" and "replace" are identical/, 'Edit skipped: it would not change anything.'],
  ];

  function recoverableEditSummary(toolName, output) {
    if (toolName !== 'replace_in_file' && toolName !== 'write_file') return null;
    for (const [pattern, summary] of RECOVERABLE_EDIT_ERRORS) {
      if (pattern.test(output)) return summary;
    }
    return null;
  }

  function appendToolResult(ok, toolName, output) {
    if (toolName === 'update_plan') return; // the plan card already shows this
    output = output || '';
    const softSummary = ok ? null : recoverableEditSummary(toolName, output);
    const div = el('div', 'tool-result-line ' + (ok ? 'ok' : softSummary ? 'soft' : 'err'));
    div.appendChild(el('span', 'tool-result-prefix', '⎿'));

    const lines = output.split('\n');
    const isLong = !!softSummary || lines.length > 6 || output.length > 500;
    const preview = softSummary || (isLong ? lines.slice(0, 6).join('\n') + '\n…' : output);

    const textSpan = el('span', 'tool-result-text', preview);
    div.appendChild(textSpan);

    if (isLong) {
      let expanded = false;
      const moreLabel = softSummary ? 'Details' : 'Show more';
      const toggle = el('button', 'tool-result-toggle', moreLabel);
      toggle.addEventListener('click', () => {
        expanded = !expanded;
        textSpan.textContent = expanded ? output : preview;
        toggle.textContent = expanded ? 'Hide' : moreLabel;
      });
      div.appendChild(toggle);
    }

    messagesEl.appendChild(div);
    scrollToBottom();
  }

  function appendToolDenied(toolName, reason) {
    const div = el('div', 'tool-line denied');
    div.appendChild(el('span', 'tool-bullet', '✕'));
    div.appendChild(el('span', 'tool-text', ' ' + toolName + ' — ' + (reason || 'denied by user')));
    messagesEl.appendChild(div);
    scrollToBottom();
  }

  // ---------- plan tracker (Plan -> Edit -> Run -> Validate -> Iterate) ----------

  function appendPlanUpdate(steps) {
    const div = el('div', 'plan-card');
    div.appendChild(el('div', 'plan-card-title', 'Plan'));
    const list = el('div', 'plan-list');
    for (const s of steps || []) {
      const row = el('div', 'plan-item plan-' + s.status);
      const box = s.status === 'done' ? '☑' : s.status === 'in_progress' ? '◐' : '☐';
      row.appendChild(el('span', 'plan-checkbox', box));
      row.appendChild(el('span', 'plan-text', s.text));
      list.appendChild(row);
    }
    div.appendChild(list);
    messagesEl.appendChild(div);
    scrollToBottom();
  }

  // ---------- working / progress indicator ----------

  function showThinkingIndicator() {
    if (thinkingEl) return;
    thinkingEl = el('div', 'thinking-indicator');
    thinkingEl.appendChild(el('span', 'thinking-label', 'Working'));
    const dots = el('span', 'thinking-dots');
    dots.appendChild(el('span', 'dot'));
    dots.appendChild(el('span', 'dot'));
    dots.appendChild(el('span', 'dot'));
    thinkingEl.appendChild(dots);
    messagesEl.appendChild(thinkingEl);
    scrollToBottom();
  }

  function hideThinkingIndicator() {
    if (thinkingEl) {
      thinkingEl.remove();
      thinkingEl = null;
    }
  }

  function appendTaskComplete(text) {
    const div = el('div', 'task-complete');
    const header = el('div', 'task-complete-header');
    header.appendChild(el('span', undefined, '✓'));
    header.appendChild(el('span', undefined, 'Task Completed'));
    div.appendChild(header);
    const body = el('div', 'task-complete-body');
    renderRichText(body, text);
    div.appendChild(body);
    messagesEl.appendChild(div);
    scrollToBottom();
  }

  function handleAgentEvent(event) {
    // The reviewer agent's output is marked so it can't be mistaken for the main agent's.
    const before = messagesEl.lastElementChild;
    renderAgentEvent(event);
    if (event.actor === 'reviewer') {
      for (let n = before ? before.nextElementSibling : messagesEl.firstElementChild; n; n = n.nextElementSibling) {
        if (n !== thinkingEl) n.classList.add('by-reviewer');
      }
    }
  }

  function renderAgentEvent(event) {
    switch (event.type) {
      case 'assistant_text':
        appendAssistantText(event.text);
        break;
      case 'task_complete':
        appendTaskComplete(event.text);
        break;
      case 'plan_update':
        appendPlanUpdate(event.steps);
        break;
      case 'tool_start':
        appendToolStart(event.toolName, event.args);
        break;
      case 'tool_result':
        appendToolResult(event.ok, event.toolName, event.output);
        break;
      case 'tool_denied':
        appendToolDenied(event.toolName, event.reason);
        break;
      case 'step_limit':
        appendMessage('Paused', event.message, 'warning');
        break;
      case 'notice':
        appendMessage('Auto', event.message, 'auto-notice');
        break;
      case 'review':
        appendMessage('Review', event.message, 'review-notice');
        break;
      case 'status':
        appendMessage(event.label || 'Status', event.message, 'status-notice');
        break;
      case 'error':
        appendMessage('Error', event.message, 'error');
        break;
    }
  }

  // ---------- sending ----------

  function send() {
    const text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = '';
    hideSkillMenu();
    vscode.postMessage({ type: 'userMessage', text });
  }

  // While the agent works the same button stops it.
  let working = false;
  sendBtn.addEventListener('click', () => {
    if (working) {
      sendBtn.disabled = true;
      sendBtn.textContent = 'Stopping...';
      vscode.postMessage({ type: 'stop' });
    } else {
      send();
    }
  });
  newChatBtn.addEventListener('click', () => vscode.postMessage({ type: 'newChat' }));
  saveBtn.addEventListener('click', () => vscode.postMessage({ type: 'saveSession' }));
  logBtn.addEventListener('click', () => vscode.postMessage({ type: 'showLog' }));
  planModeBtn.addEventListener('click', () => vscode.postMessage({ type: 'setMode', mode: 'plan' }));
  actModeBtn.addEventListener('click', () => vscode.postMessage({ type: 'setMode', mode: 'act' }));

  // ---------- model menu ----------

  const MODEL_REFRESH = '__refresh__';
  const MODEL_MAKE_DEFAULT = '__default__';
  const MODEL_SETTINGS = '__settings__';
  let modelInfo = { current: '', defaultModel: '', models: [], loading: false };

  function renderModelMenu() {
    const { current, defaultModel, models, loading, error } = modelInfo;
    modelSelect.innerHTML = '';
    const list = (models || []).slice();
    for (const m of [defaultModel, current]) if (m && !list.includes(m)) list.unshift(m);
    for (const m of list) {
      modelSelect.appendChild(el('option', undefined, m + (m === defaultModel ? '  (default)' : '')));
      modelSelect.lastChild.value = m;
    }
    if (!list.length) {
      modelSelect.appendChild(el('option', undefined, loading ? 'Loading models...' : 'No model set'));
      modelSelect.lastChild.value = '';
    }
    const actions = el('optgroup');
    actions.label = loading ? 'Loading models...' : error ? 'Could not list models' : '──────────';
    const addAction = (value, text) => {
      const o = el('option', undefined, text);
      o.value = value;
      actions.appendChild(o);
    };
    if (current && current !== defaultModel) addAction(MODEL_MAKE_DEFAULT, 'Save "' + current + '" as default');
    addAction(MODEL_REFRESH, 'Refresh model list');
    addAction(MODEL_SETTINGS, 'Settings...');
    modelSelect.appendChild(actions);
    modelSelect.value = current || '';
    modelSelect.title =
      'Model: ' + (current || '(none)') +
      (current && current !== defaultModel ? ' (this window only; default: ' + (defaultModel || 'none') + ')' : ' (default)') +
      (error ? '\nCould not list models: ' + error : '');
  }

  modelSelect.addEventListener('change', () => {
    const v = modelSelect.value;
    if (v === MODEL_REFRESH) {
      modelInfo.loading = true;
      vscode.postMessage({ type: 'listModels' });
    } else if (v === MODEL_SETTINGS) {
      vscode.postMessage({ type: 'openSettings' });
    } else if (v === MODEL_MAKE_DEFAULT) {
      vscode.postMessage({ type: 'setModel', model: modelInfo.current, makeDefault: true });
    } else if (v) {
      modelInfo.current = v;
      vscode.postMessage({ type: 'setModel', model: v });
    }
    renderModelMenu();
  });
  settingsBtn.addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));

  function applyModeUI(mode) {
    planModeBtn.classList.toggle('active', mode === 'plan');
    actModeBtn.classList.toggle('active', mode === 'act');
  }
  sessionsBtn.addEventListener('click', () => {
    sessionsPanelOpen = !sessionsPanelOpen;
    if (sessionsPanelOpen) {
      vscode.postMessage({ type: 'listSessions' });
    }
    sessionsPanelEl.classList.toggle('hidden', !sessionsPanelOpen);
  });

  // ---------- approvals (plain, or pointing at the diff tab that opened) ----------

  const RISK_LABELS = {
    network: 'reaches the network',
    destructive: 'destructive / irreversible',
    credentials: 'accesses credentials/secrets',
    system: 'affects the system beyond this project',
  };

  function showApproval(id, toolName, args, diff, riskCategories, riskReasons, note) {
    riskCategories = riskCategories || [];
    riskReasons = riskReasons || [];
    const risky = riskCategories.length > 0;
    const box = el('div', 'approval-box' + (risky ? ' risk-warning' : ''));

    if (risky) {
      const labels = riskCategories.map((c) => RISK_LABELS[c] || c).join(', ');
      box.appendChild(
        el(
          'div',
          'risk-warning-banner',
          '⚠ Flagged as: ' +
            labels +
            '. (' +
            riskReasons.join('; ') +
            ') This extension is meant to have no internet access beyond the configured model API and to stay ' +
            'inside this project — only approve if you specifically intend this.'
        )
      );
    }

    if (diff) {
      box.appendChild(
        el(
          'div',
          'approval-desc',
          toolVerb(toolName) + '(' + diff.path + ') — review the diff tab that opened in the editor, then decide below.'
        )
      );
    } else if (toolName === 'execute_command' && args && typeof args.command === 'string') {
      box.appendChild(el('div', 'approval-desc', 'Run this command?'));
      box.appendChild(el('pre', 'approval-command', args.command));
    } else if (toolName === 'use_project_file' && args && typeof args.content === 'string') {
      box.appendChild(el('div', 'approval-desc', 'Use ' + args.file + ' as your instructions?'));
      box.appendChild(el('pre', 'approval-command', args.content));
    } else if (toolName === 'run_task_plan' && args && Array.isArray(args.tasks)) {
      box.appendChild(el('div', 'approval-desc', 'Task plan: ' + (args.goal || '')));
      box.appendChild(el('pre', 'approval-command', args.tasks.join('\n')));
    } else {
      box.appendChild(el('div', 'approval-desc', 'Allow "' + toolName + '" with args: ' + JSON.stringify(args)));
    }
    if (note) {
      box.appendChild(el('div', 'approval-note', note));
    }

    box.dataset.approvalId = id;
    const btnRow = el('div', 'approval-buttons');

    const approveBtn = el('button', 'approve', 'Approve');
    approveBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'approvalResponse', id, approved: true });
      box.remove();
    });

    const denyBtn = el('button', 'deny', 'Deny');
    denyBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'approvalResponse', id, approved: false });
      box.remove();
    });

    btnRow.appendChild(approveBtn);
    btnRow.appendChild(denyBtn);
    box.appendChild(btnRow);
    messagesEl.appendChild(box);
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  // ---------- sessions panel ----------

  function renderSessions(sessions, currentSessionId) {
    sessionsPanelEl.innerHTML = '';

    if (!sessions.length) {
      sessionsPanelEl.appendChild(el('div', 'sessions-empty', 'No saved sessions yet.'));
      return;
    }

    for (const s of sessions) {
      const row = el('div', 'session-row' + (s.id === currentSessionId ? ' active' : ''));

      const info = el('div', 'session-info');
      info.appendChild(el('div', 'session-title', s.title));
      info.appendChild(el('div', 'session-date', new Date(s.updatedAt).toLocaleString()));

      const actions = el('div', 'session-actions');

      const openBtn = el('button', undefined, 'Open');
      openBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'loadSession', id: s.id });
        sessionsPanelOpen = false;
        sessionsPanelEl.classList.add('hidden');
      });

      const delBtn = el('button', 'deny', 'Delete');
      delBtn.addEventListener('click', () => {
        if (delBtn.dataset.confirm === '1') {
          vscode.postMessage({ type: 'deleteSession', id: s.id });
        } else {
          delBtn.dataset.confirm = '1';
          delBtn.textContent = 'Confirm?';
          setTimeout(() => {
            delBtn.dataset.confirm = '0';
            delBtn.textContent = 'Delete';
          }, 3000);
        }
      });

      actions.appendChild(openBtn);
      actions.appendChild(delBtn);
      row.appendChild(info);
      row.appendChild(actions);
      sessionsPanelEl.appendChild(row);
    }
  }

  // ---------- "/" skill menu ----------

  function hideSkillMenu() {
    skillMenuEl.classList.add('hidden');
    skillMenuEl.innerHTML = '';
  }

  function showSkillMenu(prefix) {
    const filtered = allSkills.filter((name) => name.toLowerCase().startsWith(prefix.toLowerCase()));
    if (!filtered.length) {
      hideSkillMenu();
      return;
    }
    skillMenuEl.innerHTML = '';
    for (const name of filtered) {
      const item = el('div', 'skill-item', '/' + name);
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        inputEl.value = '/' + name + ' ';
        hideSkillMenu();
        inputEl.focus();
      });
      skillMenuEl.appendChild(item);
    }
    skillMenuEl.classList.remove('hidden');
  }

  inputEl.addEventListener('input', () => {
    const match = inputEl.value.match(/^\/(\S*)$/);
    if (match) {
      showSkillMenu(match[1]);
    } else {
      hideSkillMenu();
    }
  });

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    } else if (e.key === 'Escape') {
      hideSkillMenu();
    }
  });

  // ---------- messages from extension ----------

  window.addEventListener('message', (event) => {
    const msg = event.data;
    switch (msg.type) {
      case 'userEcho':
        appendMessage('You', msg.text, 'user');
        break;
      case 'thinking':
        working = !!msg.value;
        sendBtn.disabled = false;
        inputEl.disabled = working;
        modelSelect.disabled = working;
        sendBtn.textContent = working ? 'Stop' : 'Send';
        sendBtn.classList.toggle('stop', working);
        if (msg.value) {
          showThinkingIndicator();
        } else {
          hideThinkingIndicator();
        }
        break;
      case 'reset':
        messagesEl.innerHTML = '';
        thinkingEl = null;
        break;
      case 'error':
        appendMessage('Error', msg.message, 'error');
        break;
      case 'agentEvent':
        handleAgentEvent(msg.event);
        break;
      case 'renderPdfPages':
        // inspect_pdf's page pictures (pdfRender.js); the answer goes back with the request's id.
        (window.lcaRenderPdfPages ? window.lcaRenderPdfPages(msg) : Promise.reject(new Error('the page renderer did not load')))
          .then((images) => vscode.postMessage({ type: 'pdfPagesRendered', id: msg.id, images }))
          .catch((err) => vscode.postMessage({ type: 'pdfPagesRendered', id: msg.id, error: String((err && err.message) || err) }));
        break;
      case 'approvalRequest':
        showApproval(msg.id, msg.toolName, msg.args, msg.diff, msg.riskCategories, msg.riskReasons, msg.note);
        break;
      case 'approvalClosed':
        // Answered (or denied by Stop) on the extension's side: the box must not stay clickable.
        messagesEl.querySelectorAll('.approval-box').forEach((b) => {
          if (b.dataset.approvalId === msg.id) b.remove();
        });
        break;
      case 'skillList':
        allSkills = msg.skills || [];
        break;
      case 'sessionList':
        renderSessions(msg.sessions || [], msg.currentSessionId);
        break;
      case 'sessionSaved':
        appendMessage('Saved', 'Session saved as "' + msg.session.title + '"', 'tool-ok');
        break;
      case 'modelInfo':
        modelInfo = msg;
        renderModelMenu();
        break;
      case 'modeChanged':
        if (msg.mode !== currentMode) {
          currentMode = msg.mode;
          appendMessage(
            'Mode',
            currentMode === 'plan'
              ? 'Switched to Plan Mode — read-only exploration, no edits/commands until you switch to Act.'
              : 'Switched to Act Mode — full tool access is back.',
            'mode-notice'
          );
        }
        applyModeUI(msg.mode);
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
