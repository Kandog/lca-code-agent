import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { planEdit, stripLineNumberPrefixes, closestMatchHint } from '../editMatcher';
import { prepareMessagesForApi, argumentPlaceholder, containsContextPlaceholder } from '../contextManager';
import { parsePromptToolCalls, parseLooseJsonObject, looksLikeTextToolCall } from '../promptToolCalling';
import { announcesUnfinishedAction } from '../turnHeuristics';
import { assessCommandRisk, assessScriptContent, scriptPathsInCommand, onlyChecksWithoutRunning } from '../riskHeuristics';
import { ChatMessage } from '../types';

const PY = [
  'def draw(page, text):',
  '    span_info = _get_span_positions(page, text)',
  '    for s in span_info:',
  '        paint(s)',
  '',
  'def font(page, text):',
  '    span_info = _get_span_positions(page, text)',
  '    return pick(span_info)',
  '',
].join('\n');

test('exact unique match is replaced', () => {
  const r = planEdit(PY, '    for s in span_info:\n        paint(s)', '    for s in span_info:\n        paint(s, fill=True)');
  assert.ok(r.ok);
  if (r.ok) {
    assert.match(r.updated, /paint\(s, fill=True\)/);
    assert.equal(r.strategy, 'exact');
    assert.equal(r.firstLine, 3);
  }
});

test('ambiguous match is refused with the line numbers, not applied to the first one', () => {
  const r = planEdit(PY, '    span_info = _get_span_positions(page, text)', '    span_info = X');
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /matches 2 places \(lines 2, 7\)/);
});

test('replace_all changes every occurrence', () => {
  const r = planEdit(PY, 'span_info', 'spans', true);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.count, 4);
    assert.doesNotMatch(r.updated, /span_info/);
  }
});

test('search text copied with read_file line-number prefixes still matches', () => {
  const search = '     3\t    for s in span_info:\n     4\t        paint(s)';
  const replace = '     3\t    for s in span_info:\n     4\t        paint(s, 1)';
  assert.equal(stripLineNumberPrefixes(search), '    for s in span_info:\n        paint(s)');
  const r = planEdit(PY, search, replace);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.strategy, 'line-numbers-stripped');
    assert.match(r.updated, /\n {8}paint\(s, 1\)\n/);
  }
});

test('wrong indentation is matched and the replacement is re-indented', () => {
  const search = 'for s in span_info:\n    paint(s)';
  const replace = 'for s in span_info:\n    if s:\n        paint(s)';
  const r = planEdit(PY, search, replace);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.strategy, 'whitespace-tolerant');
    assert.match(r.updated, /\n {4}for s in span_info:\n {8}if s:\n {12}paint\(s\)\n/);
  }
});

test('smart quotes in the search text still match', () => {
  const content = "msg = 'it\\'s done'\nx = \"a\"\n";
  const r = planEdit(content, 'x = \u201ca\u201d', 'x = "b"');
  assert.ok(r.ok);
  if (r.ok) assert.equal(r.strategy, 'normalized-chars');
});

test('a miss reports the closest region and the first differing line', () => {
  const r = planEdit(PY, '    for s in span_infos:\n        paint(s)', 'x');
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.error, /closest region/);
    assert.match(r.error, /First difference is at line 3/);
    assert.match(r.error, /     3\t    for s in span_info:/);
  }
});

test('a search for code that does not exist says so', () => {
  assert.match(closestMatchHint(PY, 'completely unrelated content here\nand more of it'), /No similar region/);
});

test('identical search and replace is rejected', () => {
  const r = planEdit(PY, 'paint(s)', 'paint(s)');
  assert.equal(r.ok, false);
});

function call(id: string, name: string, args: object) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

test('reads made stale by a later edit are hidden; extension-only fields are dropped', () => {
  const big = 'x'.repeat(1000);
  const history: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'fix it' },
    { role: 'assistant', content: null, tool_calls: [call('1', 'read_file', { path: 'core/redactor.py' })] },
    { role: 'tool', tool_call_id: '1', name: 'read_file', content: big },
    { role: 'assistant', content: null, tool_calls: [call('2', 'replace_in_file', { path: 'core\\redactor.py' })] },
    { role: 'tool', tool_call_id: '2', name: 'replace_in_file', content: 'Edited core/redactor.py' },
    { role: 'user', content: 'nudge', synthetic: true },
    { role: 'assistant', content: null, tool_calls: [call('3', 'read_file', { path: 'core/redactor.py' })] },
    { role: 'tool', tool_call_id: '3', name: 'read_file', content: big },
  ];
  const out = prepareMessagesForApi(history, 0);
  assert.match(out[3].content!, /out of date/);
  assert.equal(out[8].content, big, 'the read after the edit is kept');
  assert.equal((out[6] as any).synthetic, undefined);
  assert.equal(history[3].content, big, 'stored history is not modified');
});

test('a failed edit does not make earlier reads stale', () => {
  const big = 'y'.repeat(1000);
  const history: ChatMessage[] = [
    { role: 'assistant', content: null, tool_calls: [call('1', 'read_file', { path: 'a.py' })] },
    { role: 'tool', tool_call_id: '1', name: 'read_file', content: big },
    { role: 'assistant', content: null, tool_calls: [call('2', 'replace_in_file', { path: 'a.py' })] },
    { role: 'tool', tool_call_id: '2', name: 'replace_in_file', content: 'Error: not found' },
  ];
  assert.equal(prepareMessagesForApi(history, 0)[1].content, big);
});

test('the size budget shrinks old tool outputs but keeps the most recent ones', () => {
  const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 12; i++) {
    history.push({ role: 'assistant', content: null, tool_calls: [call(String(i), 'execute_command', { command: 'x' })] });
    history.push({ role: 'tool', tool_call_id: String(i), name: 'execute_command', content: 'z'.repeat(5000) });
  }
  const out = prepareMessagesForApi(history, 30000);
  const total = out.reduce((n, m) => n + (m.content || '').length, 0);
  assert.ok(total <= 45000, `total ${total}`);
  assert.equal(out[out.length - 1].content!.length, 5000);
  assert.match(out[2].content!, /removed to save context/);
});

test('Qwen/Hermes-style tool calls written as text are recovered', () => {
  const text =
    'I will read it.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "core/redactor.py"}}\n</tool_call>';
  const r = parsePromptToolCalls(text);
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].function.name, 'read_file');
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { path: 'core/redactor.py' });
  assert.equal(r.cleanText, 'I will read it.');
});

test('Qwen3.5/3.6 XML-style tool calls are recovered, with values typed by the tool schema', () => {
  const readFile = {
    type: 'function' as const,
    function: {
      name: 'read_file',
      description: '',
      parameters: { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' } } },
    },
  };
  // Verbatim shape of a reply a server filed under reasoning_content.
  const text =
    'Now let me update the window title:\n\n<tool_call>\n<function=read_file>\n<parameter=path>\nmain.py\n</parameter>\n' +
    '<parameter=limit>\n50\n</parameter>\n<parameter=offset>\n145\n</parameter>\n</function>\n</tool_call>';
  const r = parsePromptToolCalls(text, [readFile]);
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].function.name, 'read_file');
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { path: 'main.py', limit: 50, offset: 145 });
  assert.equal(r.cleanText, 'Now let me update the window title:');

  // A numeric-looking value for a string parameter stays a string; multi-line content keeps its inner newlines.
  const r2 = parsePromptToolCalls('<function=write_file>\n<parameter=path>\n42\n</parameter>\n<parameter=content>\na\nb\n</parameter>\n</function>');
  assert.deepEqual(JSON.parse(r2.toolCalls[0].function.arguments), { path: '42', content: 'a\nb' });
});

test('network commands are flagged, but this machine and the model API are not the internet', () => {
  const api = ['http://192.168.1.50:8000/v1'];
  // The command from the bug report.
  const fetch = assessCommandRisk(
    `powershell -Command "Invoke-WebRequest -Uri 'https://www.kitchener.ca' -UseBasicParsing | Select-Object -ExpandProperty StatusCode"`,
    api
  );
  assert.ok(fetch.categories.includes('network'));
  assert.ok(assessCommandRisk('python scrape.py https://www.kitchener.ca', api).categories.includes('network'));
  // Testing the project's own dev server, or calling the model API, is fine.
  assert.equal(assessCommandRisk('python test_client.py http://localhost:5000/table', api).flagged, false);
  assert.equal(assessCommandRisk('python check.py http://127.0.0.1:8080', api).flagged, false);
  assert.equal(assessCommandRisk('python ask.py http://192.168.1.50:8000/v1/models', api).flagged, false);
  // A local URL doesn't excuse a second, external one.
  assert.ok(assessCommandRisk('python t.py http://localhost:5000 https://example.com', api).flagged);
});

test('scripts a command runs are checked for network calls', () => {
  assert.deepEqual(scriptPathsInCommand('cd tools && python fetch_site.py --out page.html'), ['fetch_site.py']);
  assert.deepEqual(scriptPathsInCommand('powershell -File .\\scripts\\get.ps1'), ['.\\scripts\\get.ps1']);

  const py = 'import urllib.request\nhtml = urllib.request.urlopen("https://www.kitchener.ca").read()';
  const r = assessScriptContent('fetch_site.py', py);
  assert.deepEqual(r.categories, ['network']);
  assert.match(r.reasons[0], /fetch_site\.py.*urllib\.request/);
  assert.ok(assessScriptContent('get.ps1', "Invoke-WebRequest -Uri $url -OutFile site.html").flagged);
  assert.ok(assessScriptContent('dl.js', "const res = await fetch(process.argv[2]);").flagged);

  // A Flask app (request, not requests) with links in its templates is not network code.
  const flask = 'from flask import Flask, request\n@app.route("/")\ndef i():\n  q = request.args.get("q")\n  return \'<a href="https://www.kitchener.ca">x</a>\'';
  assert.equal(assessScriptContent('app.py', flask).flagged, false);
  // A test that only calls the local dev server is allowed.
  assert.equal(assessScriptContent('smoke.py', 'import requests\nrequests.get("http://localhost:5000/table")').flagged, false);
});

test('syntax checks are not treated as running a script, nor as verifying a change', () => {
  // The command that was wrongly blocked in the bug report: py_compile never runs ocr_engine.py.
  const check = 'cd /c/Gis/Project/OCR && python -m py_compile main.py && echo "main.py OK" && python -m py_compile ocr_engine.py';
  assert.deepEqual(scriptPathsInCommand(check), []);
  assert.equal(onlyChecksWithoutRunning(check), true);
  assert.equal(onlyChecksWithoutRunning('ruff check main.py | head -20'), true);
  // Actually running the app does execute code.
  assert.deepEqual(scriptPathsInCommand('cd /c/Gis/Project/OCR && timeout 10 python main.py 2>&1'), ['main.py']);
  assert.equal(onlyChecksWithoutRunning('timeout 10 python main.py'), false);
  assert.equal(onlyChecksWithoutRunning('python -c "import main; app = main.OCRApp(); app.root.update()"'), false);
});

test('repeated identical reads keep only the latest copy in what is sent', () => {
  const big = 'x'.repeat(5000);
  const read = (id: string) => ({ role: 'assistant' as const, content: null, tool_calls: [call(id, 'read_file', { path: 'main.py', offset: 265 })] });
  const history: ChatMessage[] = [
    { role: 'user', content: 'fix it' },
    read('1'),
    { role: 'tool', tool_call_id: '1', name: 'read_file', content: big },
    read('2'),
    { role: 'tool', tool_call_id: '2', name: 'read_file', content: big + '\n\n[Note from the extension: you already made this exact call earlier' },
  ];
  const out = prepareMessagesForApi(history, 0);
  assert.match(out[2].content!, /Identical to a later read_file result/);
  assert.ok(out[4].content!.startsWith(big));
});

test('the extension prompt-mode tool call format still parses', () => {
  const r = parsePromptToolCalls('<tool_call name="list_files">\n{"path": "."}\n</tool_call>');
  assert.equal(r.toolCalls[0].function.name, 'list_files');
});

test('replies that announce a step and stop are detected; finished replies are not', () => {
  assert.ok(announcesUnfinishedAction('I see the problem now. Let me implement a completely different approach for scanned images!'));
  assert.ok(announcesUnfinishedAction('Now I need to update the call site:'));
  assert.ok(announcesUnfinishedAction("Both fixes are in. I'll now run the redactor on page 2 to confirm."));
  assert.ok(!announcesUnfinishedAction('Done. The output PDF now has the names replaced on pages 2 and 29.'));
  assert.ok(!announcesUnfinishedAction('Let me know if you want the rules changed.'));
  assert.ok(!announcesUnfinishedAction('Should I also strip the metadata?'));
});

// ---- context window fitting ----

import { parseContextOverflow, learnFromOverflow, fitRequest, outputRoom, getContextLimits, requestChars } from '../contextManager';

test('context overflow errors from common servers are recognised with their numbers', () => {
  const strata =
    'API request failed (400 BAD REQUEST): {"error": {"type": "invalid_request_error", "message": "request exceeds the context ' +
    'window: prompt (116481 tokens) + max tokens (14589) exceeds the context (131072); requests are never truncated."}}';
  assert.deepEqual(parseContextOverflow(strata), { window: 131072, promptTokens: 116481 });
  assert.deepEqual(
    parseContextOverflow(
      "This model's maximum context length is 32768 tokens. However, you requested 33000 tokens (30000 in the messages, 3000 in the completion)."
    ),
    { window: 32768, promptTokens: 30000 }
  );
  assert.deepEqual(
    parseContextOverflow('{"error":{"code":400,"message":"the request exceeds the available context size","n_prompt_tokens":9000,"n_ctx":8192}}'),
    { window: 8192, promptTokens: 9000 }
  );
  assert.deepEqual(parseContextOverflow('prompt is too long: 210000 tokens > 200000 maximum'), { window: 200000, promptTokens: 210000 });
  assert.equal(parseContextOverflow('API request failed (400 BAD REQUEST): invalid tool schema'), undefined);
});

test('after an overflow, the next request is sized to fit the window', () => {
  const key = 'test|fit';
  // The failing request carried 300k characters = 116481 tokens (~2.6 chars/token, typical for code).
  const limits = learnFromOverflow(key, { window: 131072, promptTokens: 116481 }, 300_000, 0);
  assert.equal(limits.window, 131072);
  const fit = fitRequest(getContextLimits(key, 0), 14589, 10_000, 240_000);
  assert.equal(fit.maxTokens, 14589);
  // Estimated prompt + output now stays inside the window.
  const estPromptTokens = (fit.budgetChars + 10_000) / (300_000 / 116481);
  assert.ok(estPromptTokens + 14589 < 131072, `estimated ${estPromptTokens}`);
});

test('a configured window is used before any error, and a huge maxTokens gives way in a small window', () => {
  const limits = getContextLimits('test|small', 8192);
  const fit = fitRequest(limits, 16384, 0, 240_000);
  assert.ok(fit.maxTokens < 8192 && fit.maxTokens >= 1024);
  assert.ok(fit.budgetChars > 0 && fit.budgetChars < 240_000);
  // Output shrinks to the room left when the untrimmable prompt is large, and gives up when there is none.
  assert.equal(outputRoom(limits, 2.8 * 5000, 4096), 8192 - 5000 - 1024);
  assert.equal(outputRoom(limits, 2.8 * 7800, 4096), undefined);
});

test('the size budget also trims old write_file contents and recent outputs when it has to', () => {
  const bigFile = 'x = 1\n'.repeat(20_000);
  const history: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'a.py', content: bigFile }) } }],
    },
    { role: 'tool', tool_call_id: 'w1', name: 'write_file', content: 'Created a.py' },
    ...[1, 2, 3].flatMap((n): ChatMessage[] => [
      { role: 'assistant', content: null, tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'execute_command', arguments: '{"command":"python t.py"}' } }] },
      { role: 'tool', tool_call_id: `c${n}`, name: 'execute_command', content: `run ${n}\n` + 'y'.repeat(40_000) },
    ]),
  ];
  const out = prepareMessagesForApi(history, 60_000);
  assert.ok(requestChars(out) < 70_000, `still ${requestChars(out)}`);
  const args = JSON.parse(out[2].tool_calls![0].function.arguments);
  assert.equal(args.path, 'a.py');
  assert.match(args.content, /^\[Note from the extension: \d+ characters not shown here.*ran with its full text/);
  // No piece of the old text is left in place: a cut-off file is what models then imitated.
  assert.doesNotMatch(args.content, /x = 1/);
  // The latest output is kept whole.
  assert.equal(out[out.length - 1].content, history[history.length - 1].content);
});

// A long task as seen in the field: hundreds of steps, many of them inline scripts (node - <<'EOF' ...) of
// several KB, whose command text used to be kept in full forever.
function longTask(steps: number): ChatMessage[] {
  const h: ChatMessage[] = [
    { role: 'system', content: 'You are a coding assistant.' },
    { role: 'user', content: 'Fix the hourglass flip.' },
  ];
  for (let i = 0; i < steps; i++) {
    const id = `call_${i}`;
    const name = i % 3 === 0 ? 'write_file' : 'execute_command';
    const args = name === 'write_file' ? { path: `f${i % 7}.js`, content: 'x'.repeat(3000) } : { command: `node - <<'EOF'\n${'y'.repeat(3000)}\nEOF` };
    h.push({ role: 'assistant', content: `Step ${i}: ` + 'reasoning '.repeat(20), tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    h.push({ role: 'tool', tool_call_id: id, name, content: 'out '.repeat(1500) });
  }
  return h;
}

function checkPairs(msgs: ChatMessage[]): void {
  const open = new Set<string>();
  for (const m of msgs) {
    if (m.role === 'assistant') for (const c of m.tool_calls || []) open.add(c.id);
    if (m.role === 'tool') assert.ok(open.has(m.tool_call_id!), `tool result ${m.tool_call_id} has no call before it`);
  }
}

test('old inline scripts sent to execute_command are shortened like old file contents', () => {
  const out = prepareMessagesForApi(longTask(30), 60_000);
  const firstCmd = out.find((m) => m.tool_calls?.[0]?.function.name === 'execute_command')!;
  assert.match(firstCmd.tool_calls![0].function.arguments, /characters not shown here to save context/);
  const last = out.filter((m) => m.role === 'assistant').pop()!;
  assert.doesNotMatch(last.tool_calls![0].function.arguments, /not shown here/);
});

test('a task too long to fit even shortened drops its oldest steps whole and keeps the request', () => {
  const history = longTask(300);
  const budget = 100_000;
  const out = prepareMessagesForApi(history, budget);
  const total = out.reduce((n, m) => n + (m.content || '').length + (m.tool_calls || []).reduce((k, c) => k + c.function.arguments.length, 0), 0);
  assert.ok(total <= budget, `still ${total} chars`);
  assert.equal(out[0].role, 'system');
  assert.equal(out[1].role, 'user');
  assert.match(out[1].content!, /^Fix the hourglass flip\./);
  assert.match(out[1].content!, /earlier message\(s\) of this conversation were removed/);
  assert.match(out[1].content!, /Those steps changed: f0\.js/);
  checkPairs(out);
  // the latest steps are all still there
  assert.equal(out[out.length - 1].tool_call_id, 'call_299');
  assert.equal(history.length, 602, 'the stored history is untouched');
});

test('a fix request from the review counts as the task, not as a nudge', () => {
  const history = longTask(200);
  history.push({ role: 'user', content: "[Automatic message from the extension's review, not the user - round 1] Fix these." });
  history.push(...longTask(200).slice(2).map((m) => ({ ...m, tool_call_id: m.tool_call_id && 'b' + m.tool_call_id, tool_calls: m.tool_calls?.map((c) => ({ ...c, id: 'b' + c.id })) })));
  const out = prepareMessagesForApi(history, 100_000);
  assert.match(out[1].content!, /^\[Automatic message from the extension's review/);
  checkPairs(out);
});

test('a tool call that copies a context placeholder is recognised, so it is never run', () => {
  // What the field log showed: a two-line file ending in the old note, and a heredoc with it inside.
  const copiedFile = JSON.stringify({ path: '_probe.js', content: "const fs = require('fs');\n[… 2351 characters removed to save context]" });
  const copiedCommand = JSON.stringify({ command: "node - <<'EOF'\nconst a = 1;\n[… 1494 characters removed to save context]\nEOF" });
  const copiedNew = JSON.stringify({ path: 'a.js', content: argumentPlaceholder(3000) });
  const copiedOutputNote = JSON.stringify({ content: 'x\n[… 900 characters of this older tool output removed to save context. Run the tool again if you need it.]' });
  for (const a of [copiedFile, copiedCommand, copiedNew, copiedOutputNote]) assert.ok(containsContextPlaceholder(a), a);
  // Real content is left alone, including source code that builds these notes from templates.
  const real = JSON.stringify({
    path: 'src/contextManager.ts',
    content: "m.content = `[… ${removed} characters of this ${why} tool output removed to save context.]`;\nconst n = 12;",
  });
  assert.ok(!containsContextPlaceholder(real));
  assert.ok(!containsContextPlaceholder(JSON.stringify({ command: 'python t.py' })));
});

test('every placeholder the history trimming writes is one the guard catches', () => {
  const history = longTask(300);
  const out = prepareMessagesForApi(history, 100_000);
  const notes = out.flatMap((m) => [m.content || '', ...(m.tool_calls || []).map((c) => c.function.arguments)]).filter((t) => /not shown|to save context/.test(t));
  assert.ok(notes.length > 0);
  for (const t of notes) assert.ok(containsContextPlaceholder(t) || /earlier message\(s\) of this conversation were removed|this copy was removed|reply \(\d+ characters\) is not shown/.test(t), t.slice(0, 200));
});

test('text tool calls: a stray closing brace is forgiven, broken JSON is not', () => {
  // Exactly as GPT-5.2 wrote them.
  const text =
    '<tool_call> {"name":"inspect_pdf","arguments":{"path":"data/x.pdf","pages":"2","extract_images":false,"render":true}}} </tool_call>\n' +
    '<tool_call> {"name":"read_file","arguments":{"path":"generate_org_chart.py"}}} </tool_call>';
  const r = parsePromptToolCalls(text);
  assert.deepEqual(
    r.toolCalls.map((c) => [c.function.name, JSON.parse(c.function.arguments)]),
    [
      ['inspect_pdf', { path: 'data/x.pdf', pages: '2', extract_images: false, render: true }],
      ['read_file', { path: 'generate_org_chart.py' }],
    ]
  );
  assert.equal(r.cleanText, null);
  assert.deepEqual(parseLooseJsonObject('{"a":"}"}}'), { a: '}' });
  assert.equal(parseLooseJsonObject('{"a":1} and more'), undefined);
  assert.equal(parseLooseJsonObject('{"a":'), undefined);
  assert.ok(looksLikeTextToolCall('x <tool_call> {"name": </tool_call>'));
  assert.ok(!looksLikeTextToolCall('A plain answer.'));
});
