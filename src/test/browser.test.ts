import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';

/*
 * The browser tool against a real headless Edge/Chrome and a local server (skipped when no browser is installed),
 * and background commands.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-browser-test-'));
process.env.LCA_TEST_ROOT = root;

import { runBrowser, shutdownBrowser, findBrowser, isLocalUrl, normalizeUrl } from '../browser';
import { startBackground, manageBackground, stopAllBackground } from '../backgroundProcs';

const PAGE = `<!doctype html><html><head><title>Todo</title></head><body>
<h1>My todos</h1>
<input id="new" placeholder="What needs doing?">
<button id="add" onclick="add()">Add</button>
<select id="prio"><option value="1">Low</option><option value="2">High</option></select>
<ul id="list"></ul>
<button onclick="boom()">Break it</button>
<script>
function add(){ const v=document.getElementById('new').value; if(!v) return; const li=document.createElement('li');
  li.textContent=v+' ('+document.getElementById('prio').selectedOptions[0].text+')'; document.getElementById('list').appendChild(li);
  document.getElementById('new').value=''; fetch('/api/missing'); }
document.getElementById('new').addEventListener('keydown', e => { if (e.key === 'Enter') add(); });
function boom(){ null.x; }
console.warn('page ready');
</script>
<img src="https://example.com/remote.png">
</body></html>`;

let server: http.Server;
let base = '';
const browser = findBrowser();
const opts = { attachImages: true, allowNetwork: false };

before(async () => {
  fs.writeFileSync(path.join(root, 'static.html'), '<title>Static</title><p>Hello from a file</p>');
  server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      res.end(PAGE);
    } else {
      res.statusCode = 404;
      res.end('nope');
    }
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  await shutdownBrowser();
  await stopAllBackground();
  server?.close();
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* harmless */
  }
});

test('local URLs and project files are recognised; the internet is not', async () => {
  assert.ok(isLocalUrl('http://localhost:3000/x'));
  assert.ok(isLocalUrl('http://127.0.0.1:8080'));
  assert.ok(isLocalUrl('http://app.localhost'));
  assert.ok(isLocalUrl('data:text/html,hi'));
  assert.ok(!isLocalUrl('https://example.com'));
  assert.equal((await normalizeUrl('localhost:5173')).url, 'http://localhost:5173');
  assert.match((await normalizeUrl('static.html')).url!, /^file:.*static\.html$/);
  assert.ok((await normalizeUrl('../outside.html')).error);
});

test('open refuses a page on the internet', async () => {
  const r = await runBrowser({ action: 'open', url: 'https://example.com' }, opts);
  assert.equal(r.ok, false);
  assert.match(r.output, /not on this machine/);
});

test('a step before open says to open first', async () => {
  const r = await runBrowser({ action: 'click', text: 'Add' }, opts);
  assert.equal(r.ok, false);
  assert.match(r.output, /not open/);
});

test('open, type, select, click, press, eval, console - against a real browser', { skip: !browser && 'no Edge/Chrome installed' }, async () => {
  const open = await runBrowser({ action: 'open', url: base + '/' }, opts);
  assert.equal(open.ok, true, open.output);
  assert.match(open.output, /title "Todo"/);
  assert.match(open.output, /My todos/);
  assert.match(open.output, /button "Add".*->\s+#add/);
  assert.match(open.output, /\[warning\] console\.warn: page ready/);
  assert.doesNotMatch(open.output, /favicon/);
  assert.match(open.output, /Blocked requests to the internet.*example\.com/);
  assert.equal(open.images?.length, 1);
  assert.equal(open.images![0].mediaType, 'image/png');

  const typed = await runBrowser({ action: 'type', text: 'What needs doing?', value: 'Buy milk' }, opts);
  assert.equal(typed.ok, true, typed.output);
  assert.match(typed.output, /Typed "Buy milk" into <input#new>/);

  const sel = await runBrowser({ action: 'select', selector: '#prio', value: 'High' }, opts);
  assert.match(sel.output, /Selected "High"/);

  const click = await runBrowser({ action: 'click', text: 'Add' }, opts);
  assert.equal(click.ok, true, click.output);
  assert.match(click.output, /Clicked <button#add> "Add"/);
  assert.match(click.output, /HTTP 404 .*\/api\/missing/);

  await runBrowser({ action: 'type', selector: '#new', value: 'Walk dog', submit: true, screenshot: false }, opts);
  const items = await runBrowser({ action: 'eval', script: '[...document.querySelectorAll("#list li")].map(li => li.textContent)' }, opts);
  assert.match(items.output, /"Buy milk \(High\)"[\s\S]*"Walk dog \(High\)"/);
  assert.equal(items.images, undefined);

  const boom = await runBrowser({ action: 'click', text: 'Break it' }, opts);
  assert.match(boom.output, /\[error\] Uncaught: TypeError/);

  const wait = await runBrowser({ action: 'wait', text: 'Walk dog' }, opts);
  assert.equal(wait.ok, true);

  const con = await runBrowser({ action: 'console' }, opts);
  assert.match(con.output, /page ready/);

  const file = await runBrowser({ action: 'navigate', url: 'static.html', screenshot: false }, opts);
  assert.equal(file.ok, true, file.output);
  assert.match(file.output, /Hello from a file/);

  const closed = await runBrowser({ action: 'close' }, opts);
  assert.match(closed.output, /closed/);
});

test('a text-only model gets the page text instead of a screenshot', { skip: !browser && 'no Edge/Chrome installed' }, async () => {
  await shutdownBrowser();
  const o = await runBrowser({ action: 'open', url: base + '/' }, { attachImages: false, allowNetwork: false });
  assert.equal(o.images, undefined);
  assert.match(o.output, /Visible text/);
  await shutdownBrowser();
});

test('a background server keeps running, reports its URL, and stops', async () => {
  const script = path.join(root, 'srv.js');
  fs.writeFileSync(
    script,
    "require('http').createServer((q,s)=>{console.log('GET '+q.url);s.end('ok')}).listen(0,'127.0.0.1',function(){console.log('Listening on http://localhost:'+this.address().port+'/')})"
  );
  const r = await startBackground(`node "${script}"`, 10_000);
  assert.equal(r.ok, true, r.output);
  const m = /serving at (http:\/\/localhost:\d+\/)/.exec(r.output);
  assert.ok(m, r.output);
  const body = await (await fetch(m![1] + 'hello')).text();
  assert.equal(body, 'ok');
  const out = await manageBackground({ action: 'output', id: 'bg1' });
  assert.match(out.output, /GET \/hello/);
  assert.match((await manageBackground({ action: 'list' })).output, /bg1: running/);
  assert.match((await manageBackground({ action: 'stop', id: 'bg1' })).output, /Stopped bg1/);
  await new Promise((ok) => setTimeout(ok, 500));
  await assert.rejects(fetch(m![1]));
});

test('a background command that exits at once is reported as failed', async () => {
  const r = await startBackground('node -e "console.log(\'oops\'); process.exit(3)"', 5_000);
  assert.equal(r.ok, false);
  assert.match(r.output, /oops[\s\S]*exit code 3/);
});
