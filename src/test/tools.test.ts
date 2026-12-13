import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Must be set before the tools module (via the vscode stub) reads it.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-tools-test-'));
process.env.LCA_TEST_ROOT = root;

import * as tools from '../tools';
import { FileStateTracker } from '../fileState';
import { fakeDiagnostics, DiagnosticSeverity } from './vscodeStub';

const CRLF_SOURCE = ['def a():', '    x = load()', '    return x', '', 'def b():', '    x = load()', '    return x', ''].join('\r\n');

before(() => {
  fs.mkdirSync(path.join(root, 'core'));
  fs.writeFileSync(path.join(root, 'core', 'mod.py'), CRLF_SOURCE);
});
after(() => {
  // On Windows a just-killed child process can hold the folder briefly.
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* leftover temp folder is harmless */
  }
});

test('editing a file that was never read is refused', async () => {
  const tracker = new FileStateTracker();
  const r = await tools.replaceInFile('core/mod.py', 'def a():', 'def a2():', false, tracker);
  assert.equal(r.ok, false);
  assert.match(r.output, /have not read core\/mod.py/);
});

test('read_file numbers lines and pages with offset/limit', async () => {
  const tracker = new FileStateTracker();
  const r = await tools.readFile('core/mod.py', tracker, 5, 2);
  assert.ok(r.ok);
  assert.equal(r.output.split('\n')[0], '     5\tdef b():');
  assert.match(r.output, /Showing lines 5-6 of 7\. Call read_file with offset=7/);
});

test('a file over the size limit is read in a streamed window and searched when targeted directly', async () => {
  // ~2.6 MB: 30k normal lines, then one 200k-char minified line with a marker deep inside it.
  const normal = Array.from({ length: 30_000 }, (_, i) => `<div id="row${i + 1}">row ${i + 1} padding padding padding padding</div>`);
  const minified = 'x'.repeat(150_000) + '<span id="needle">found</span>' + 'y'.repeat(50_000);
  fs.writeFileSync(path.join(root, 'big.html'), [...normal, minified, '</html>', ''].join('\r\n'));

  const tracker = new FileStateTracker();
  const r = await tools.readFile('big.html', tracker, 29_999, 3);
  assert.ok(r.ok, r.output);
  const lines = r.output.split('\n');
  assert.equal(lines[0], ' 29999\t<div id="row29999">row 29999 padding padding padding padding</div>');
  assert.match(lines[2], /^ 30001\tx{2000} …\(line truncated\)$/);
  assert.match(r.output, /is large .* lines 29999-30001\. Call read_file with offset=30002/);
  // Read-only: the window is not recorded, so an edit is refused.
  const edit = await tools.replaceInFile('big.html', '</html>', '</HTML>', false, tracker);
  assert.equal(edit.ok, false);

  const tail = await tools.readFile('big.html', tracker, 30_002);
  assert.match(tail.output, /lines 30002-30002 of 30002\./);

  const folder = await tools.searchFiles('needle', '.', undefined, false, 100);
  assert.match(folder.output, /No matches .*Skipped 1 large file\(s\) over 1 MB: big\.html/s);

  const direct = await tools.searchFiles('needle|row12345"', 'big.html', undefined, false, 100);
  assert.match(direct.output, /^big\.html:12345: <div id="row12345">/m);
  assert.match(direct.output, /^big\.html:30001: … x+<span id="needle">found<\/span>y+ …$/m);
  fs.rmSync(path.join(root, 'big.html'));
});

test('read -> edit keeps CRLF, returns the edited region, and a stale file is refused', async () => {
  const tracker = new FileStateTracker();
  await tools.readFile('core/mod.py', tracker);

  const ambiguous = await tools.replaceInFile('core/mod.py', '    x = load()', '    x = load2()', false, tracker);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.output, /matches 2 places \(lines 2, 6\)/);

  const r = await tools.replaceInFile('core/mod.py', 'def b():\n    x = load()', 'def b():\n    x = load(fast=True)', false, tracker);
  assert.ok(r.ok, r.output);
  assert.match(r.output, /Edited core\/mod.py: lines 5-6/);
  assert.match(r.output, /     6\t    x = load\(fast=True\)/);
  const onDisk = fs.readFileSync(path.join(root, 'core', 'mod.py'), 'utf8');
  assert.ok(onDisk.includes('load(fast=True)\r\n'), 'CRLF line endings preserved');
  assert.ok(!/[^\r]\n/.test(onDisk), 'no bare LF introduced');

  // A second edit right after works without re-reading (the tracker was updated)...
  const r2 = await tools.replaceInFile('core/mod.py', 'def a():', 'def first():', false, tracker);
  assert.ok(r2.ok, r2.output);

  // ...but a change made outside the tool makes the next edit fail until re-read.
  const file = path.join(root, 'core', 'mod.py');
  fs.appendFileSync(file, '# touched\r\n');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  const stale = await tools.replaceInFile('core/mod.py', 'def first():', 'def a():', false, tracker);
  assert.equal(stale.ok, false);
  assert.match(stale.output, /changed on disk since you last read/);
});

test('precheck refuses a doomed edit before approval would be requested', async () => {
  const tracker = new FileStateTracker();
  await tools.readFile('core/mod.py', tracker);
  const problem = await tools.precheckEdit('replace_in_file', { path: 'core/mod.py', search: 'nope()', replace: 'x' }, tracker);
  assert.match(problem || '', /not found/);
  assert.equal(await tools.precheckEdit('write_file', { path: 'core/new.py', content: 'x' }, tracker), undefined);
});

test('new VS Code errors after an edit are reported in the result', async () => {
  const tracker = new FileStateTracker();
  const file = path.join(root, 'core', 'mod.py');
  await tools.readFile('core/mod.py', tracker);
  // The stub's getDiagnostics is read before and after the write; make it
  // report an error only once the edit has happened.
  let calls = 0;
  const realGet = fakeDiagnostics.get.bind(fakeDiagnostics);
  (fakeDiagnostics as any).get = (k: string) =>
    k === file.toLowerCase() && calls++ > 0
      ? [{ severity: DiagnosticSeverity.Error, message: '"span_info" is not defined', range: { start: { line: 1 } }, source: 'Pylance' }]
      : realGet(k);
  const r = await tools.replaceInFile('core/mod.py', 'def b():', 'def b2():', false, tracker);
  (fakeDiagnostics as any).get = realGet;
  assert.ok(r.ok, r.output);
  assert.match(r.output, /new errors[\s\S]*line 2: "span_info" is not defined \(Pylance\)/);
});

test('search_files finds matches with line numbers and honours a glob', async () => {
  fs.writeFileSync(path.join(root, 'notes.md'), 'load() mentioned here\n');
  const all = await tools.searchFiles('load\\(', '.', undefined, false, 100);
  assert.match(all.output, /core\/mod.py:2: /);
  assert.match(all.output, /notes.md:1: /);
  const py = await tools.searchFiles('load\\(', '.', '*.py', false, 100);
  assert.doesNotMatch(py.output, /notes.md/);
});

test('a leading slash means the project root, but escapes are still refused', async () => {
  const tracker = new FileStateTracker();
  const a = await tools.writeFile('/app.py.fixed', 'x = 1\n', tracker);
  assert.ok(a.ok, a.output);
  assert.ok(fs.existsSync(path.join(root, 'app.py.fixed')));
  const b = await tools.writeFile('\\sub\\b.txt', 'y\n', tracker);
  assert.ok(b.ok, b.output);
  assert.ok(fs.existsSync(path.join(root, 'sub', 'b.txt')));

  const up = await tools.writeFile('/../escape.txt', 'no', tracker);
  assert.equal(up.ok, false);
  assert.match(up.output, /outside the project root/);
  const outside = await tools.writeFile(path.join(path.dirname(root), 'escape.txt'), 'no', tracker);
  assert.equal(outside.ok, false);
  assert.match(outside.output, /outside the project root/);
});

test('execute_command reports exit codes and honours the timeout', async () => {
  const fail = await tools.executeCommand('node -e "console.log(1); process.exit(3)"', 20_000);
  assert.equal(fail.ok, false);
  assert.match(fail.output, /Exit code 3/);
  const slow = await tools.executeCommand('node -e "setTimeout(()=>{}, 10000)"', 1_000);
  assert.equal(slow.ok, false);
  assert.match(slow.output, /Timed out after 1s/);
});

test('a project without git gets a baseline snapshot that leaves out secrets and environments', async () => {
  const { ensureGitBaseline } = await import('../gitBaseline');
  const { execFileSync } = await import('child_process');
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-git-test-'));
  try {
    fs.writeFileSync(path.join(proj, 'main.py'), 'print("hi")\n');
    fs.writeFileSync(path.join(proj, '.env'), 'API_KEY=secret\n');
    fs.writeFileSync(path.join(proj, '.env.example'), 'API_KEY=your_key\n');
    fs.mkdirSync(path.join(proj, '.venv', 'Lib'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.venv', 'Lib', 'x.py'), 'x = 1\n');
    fs.mkdirSync(path.join(proj, 'logs'));
    fs.writeFileSync(path.join(proj, 'logs', 'app.log'), 'log\n');

    const r = await ensureGitBaseline(proj);
    assert.equal(r.status, 'created');
    if (r.status === 'created') assert.match(r.message, /2 file\(s\) were committed/);
    const files = execFileSync('git', ['ls-files'], { cwd: proj, encoding: 'utf8' }).trim().split('\n').sort();
    assert.deepEqual(files, ['.env.example', 'main.py']);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: proj, encoding: 'utf8' }).trim(), '');
    // The project's own files are untouched: no .gitignore written.
    assert.equal(fs.existsSync(path.join(proj, '.gitignore')), false);

    // An edit is now visible and undoable.
    fs.writeFileSync(path.join(proj, 'main.py'), 'print("broken")\n');
    execFileSync('git', ['checkout', '--', 'main.py'], { cwd: proj });
    assert.equal(fs.readFileSync(path.join(proj, 'main.py'), 'utf8'), 'print("hi")\n');

    // Once per project per session; an existing repository is left alone.
    assert.equal(await ensureGitBaseline(proj), r);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-git-test-'));
    execFileSync('git', ['init', '-q'], { cwd: other });
    assert.equal((await ensureGitBaseline(other)).status, 'exists');
    fs.rmSync(other, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } finally {
    fs.rmSync(proj, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('writing through a dangling symlink is refused, so nothing is created outside the project', async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-dangling-'));
  const target = path.join(outside, 'planted.txt');
  try {
    try {
      fs.symlinkSync(target, path.join(root, 'innocent.txt'), 'file');
    } catch {
      t.skip('creating symlinks needs Developer Mode or admin rights here');
      return;
    }
    const r = await tools.writeFile('innocent.txt', 'payload', new FileStateTracker());
    assert.equal(r.ok, false);
    assert.match(r.output, /symlink whose target does not exist/);
    assert.ok(!fs.existsSync(target), 'nothing was written outside the project');
  } finally {
    fs.rmSync(path.join(root, 'innocent.txt'), { force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('writing into a dangling junction (directory link) is refused too', async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-dangling-dir-'));
  const targetDir = path.join(outside, 'not-yet');
  try {
    try {
      fs.symlinkSync(targetDir, path.join(root, 'linkdir'), 'junction');
    } catch {
      t.skip('junctions/symlinks are not available here');
      return;
    }
    const r = await tools.writeFile('linkdir/evil.txt', 'payload', new FileStateTracker());
    assert.equal(r.ok, false);
    assert.match(r.output, /symlink whose target does not exist/);
    assert.ok(!fs.existsSync(targetDir), 'nothing was created outside the project');
  } finally {
    fs.rmSync(path.join(root, 'linkdir'), { force: true, recursive: false } as any);
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('command output: very long (minified) lines are cut, short lines are untouched', () => {
  const long = 'x'.repeat(50_000);
  const out = tools.clipLongLines(`short line\n${long}\nend`);
  assert.ok(out.length < 2_000, `got ${out.length} chars`);
  assert.ok(out.startsWith('short line\n'));
  assert.match(out, /line cut: 49000 more characters/);
  assert.match(out, /search_files/);
  assert.equal(tools.clipLongLines('a\nb'), 'a\nb');
});

test("commands run with the project's virtual environment active", async () => {
  const { commandEnv, projectVenv } = await import('../platform');
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-venv-'));
  try {
    assert.equal(projectVenv(proj), undefined);
    assert.deepEqual(commandEnv(proj, { Path: 'X' }), { Path: 'X' });
    const bin = path.join(proj, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(proj, '.venv', 'pyvenv.cfg'), 'home = x\n');
    fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'python.exe' : 'python'), '');
    const env = commandEnv(proj, { Path: 'X', PYTHONHOME: 'Y' });
    assert.equal(env.Path, bin + path.delimiter + 'X');
    assert.equal(env.PATH, undefined, 'the existing Path key is reused, not duplicated');
    assert.equal(env.VIRTUAL_ENV, path.join(proj, '.venv'));
    assert.equal(env.PYTHONHOME, undefined);
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});
