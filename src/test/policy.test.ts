import { test, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { analyzeCommand } from '../commandPolicy';
import { assessCommandRisk, assessScriptContent, isLocalUrl } from '../riskHeuristics';
import { ensureGitBaseline, checkpoint, CHECKPOINT_REF } from '../gitBaseline';

const none = () => false;
const agentOwns = (...files: string[]) => (p: string) => files.includes(p.replace(/^\.\//, ''));

// ---- approval classification ----

test('the grep/sed inspection command from a real session runs without approval', () => {
  const cmd =
    'grep -n "def _batch_process_worker" main.py; sed -n "$(grep -n \'def _batch_process_worker\' main.py | cut -d: -f1),+75p" main.py; ' +
    "echo =====; sed -n '699,735p' main.py; echo =====; grep -n \"def _on_single_drag\" -A 14 main.py; echo ====; grep -n \"def _fetch_models\" main.py";
  const a = analyzeCommand(cmd, none);
  assert.deepEqual(a.approvalReasons, []);
  assert.equal(a.readOnly, true);
});

test('syntax checks and git inspection are read-only', () => {
  for (const cmd of ['python -m py_compile main.py && echo SYNTAX_OK', 'git diff HEAD~1 -- main.py', 'git log --oneline -5', 'ls; wc -l main.py']) {
    const a = analyzeCommand(cmd, none);
    assert.equal(a.readOnly, true, cmd);
    assert.deepEqual(a.approvalReasons, [], cmd);
  }
});

test('running a scratch script or the program needs no approval but is not read-only', () => {
  for (const cmd of ['python _check_ui.py 2>&1 | tail -20', 'timeout 12 python main.py 2>&1 | tail -10; echo "exit=$?"', 'pytest -q', 'npm test']) {
    const a = analyzeCommand(cmd, agentOwns('_check_ui.py'));
    assert.deepEqual(a.approvalReasons, [], cmd);
    assert.equal(a.readOnly, false, cmd);
  }
});

test('inline python that only reads is collected as code and needs no approval', () => {
  const cmd = "python - <<'EOF' 2>&1 | tail -6\nimport main as m\nprint(m.load_settings())\nEOF";
  const a = analyzeCommand(cmd, none);
  assert.deepEqual(a.approvalReasons, []);
  assert.equal(a.inlineCode.length, 1);
  assert.equal(a.inlineCode[0].ext, 'py');
  assert.doesNotMatch(a.shellText, /load_settings/);
});

test('inline python that rewrites a project file needs approval', () => {
  const cmd =
    "python - <<'EOF'\nsrc = open(\"main.py\", encoding=\"utf-8\").read()\nsrc = src.replace('a', 'b')\n" +
    "open(\"main.py\", \"w\", encoding=\"utf-8\").write(src)\nprint('patched')\nEOF";
  const a = analyzeCommand(cmd, none);
  assert.match(a.approvalReasons.join(), /writes to main\.py/);
});

test('python -c writing a file the agent created is fine; writing a user file is not', () => {
  assert.deepEqual(analyzeCommand(`python -c "open('_out.txt','w').write('x')"`, agentOwns('_out.txt')).approvalReasons, []);
  assert.match(analyzeCommand(`python -c "open('data.json','w').write('x')"`, none).approvalReasons.join(), /data\.json/);
});

test('deleting or editing the agent\'s own files needs no approval; the user\'s files do', () => {
  assert.deepEqual(analyzeCommand('rm -f _check_ui.py && ls', agentOwns('_check_ui.py')).approvalReasons, []);
  assert.match(analyzeCommand('rm -f main.py', none).approvalReasons.join(), /rm changes main\.py/);
  assert.deepEqual(analyzeCommand("sed -i 's/m\\.App/m.OCRApp/g' _check_ui.py", agentOwns('_check_ui.py')).approvalReasons, []);
  assert.match(analyzeCommand("sed -i 's/a/b/' main.py", none).approvalReasons.join(), /sed edits main\.py/);
});

test('redirecting into a file needs approval unless it is a null device or the agent\'s file', () => {
  assert.match(analyzeCommand('echo x > main.py', none).approvalReasons.join(), /redirected into main\.py/);
  assert.deepEqual(analyzeCommand('python x.py > /dev/null 2>&1', none).approvalReasons, []);
  assert.deepEqual(analyzeCommand('python x.py 2>nul', none).approvalReasons, []);
  assert.deepEqual(analyzeCommand('python x.py > _log.txt', agentOwns('_log.txt')).approvalReasons, []);
});

test('git commands that change the tree, formatters, find -delete and unknown programs need approval', () => {
  for (const cmd of ['git checkout -- main.py', 'git restore main.py', 'black .', 'ruff check --fix .', 'find . -name "*.pyc" -delete', 'frobnicate --all']) {
    assert.ok(analyzeCommand(cmd, none).approvalReasons.length > 0, cmd);
  }
  assert.deepEqual(analyzeCommand('black --check .', none).approvalReasons, []);
});

// ---- network: local endpoints are not the internet ----

test('local and LAN addresses count as local', () => {
  for (const u of ['http://localhost:1234/v1', 'http://127.0.0.1:8000', 'http://192.168.1.50:8000/v1', 'http://10.0.0.5', 'http://gpu-box:8080', 'http://[::1]:3000']) {
    assert.ok(isLocalUrl(u), u);
  }
  for (const u of ['https://example.com', 'http://8.8.8.8', 'https://api.openai.com/v1']) assert.ok(!isLocalUrl(u), u);
});

test('a LAN model endpoint in a command is not blocked as network access', () => {
  assert.equal(assessCommandRisk('python ocr.py --base-url http://192.168.1.50:8000/v1').flagged, false);
  assert.equal(assessCommandRisk('curl https://example.com').flagged, true);
});

test('a script calling an endpoint from the project settings is allowed when those settings are local', () => {
  const script = 'import requests, os\nr = requests.post(os.environ["API_BASE_URL"] + "/chat/completions", json={})\n';
  assert.equal(assessScriptContent('t.py', script, [], 'API_BASE_URL=http://192.168.1.50:8000/v1\n').flagged, false);
  assert.equal(assessScriptContent('t.py', script, [], 'API_BASE_URL=https://api.example.com/v1\n').flagged, true);
  assert.equal(assessScriptContent('t.py', script, [], '').flagged, true);
  // A URL literal still has to be local or trusted itself.
  assert.equal(assessScriptContent('t.py', 'requests.get("https://evil.example")', [], 'X=http://localhost').flagged, true);
});

// ---- git checkpoints ----

const tmpDirs: string[] = [];
after(() => {
  for (const d of tmpDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* harmless leftover */
    }
  }
});

function tmpProject(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-cp-test-'));
  tmpDirs.push(d);
  return d;
}

const gitOut = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

test('in a repository the agent created, every change becomes a commit on the branch', async () => {
  const root = tmpProject();
  fs.writeFileSync(path.join(root, 'main.py'), 'print(1)\n');
  fs.writeFileSync(path.join(root, '.env'), 'API_KEY=secret\n');
  assert.equal((await ensureGitBaseline(root)).status, 'created');

  fs.writeFileSync(path.join(root, 'main.py'), '');
  fs.writeFileSync(path.join(root, '_check.py'), 'print(2)\n');
  const cp = await checkpoint(root, 'LCA: edit main.py');
  assert.ok(cp);
  assert.equal(cp!.mode, 'branch');
  assert.deepEqual(cp!.changed.map((c) => c.status + ' ' + c.path).sort(), ['A _check.py', 'M main.py']);
  assert.equal(gitOut(root, 'log', '-1', '--format=%s'), 'LCA: edit main.py');
  // The emptied file can be brought back from the commit before.
  assert.equal(gitOut(root, 'show', `${cp!.commit}~1:main.py`), 'print(1)');
  // Secrets stay out; nothing changed -> no empty commit.
  assert.doesNotMatch(gitOut(root, 'ls-files'), /\.env/);
  assert.equal(await checkpoint(root, 'nothing'), undefined);
});

test("in the user's own repository, checkpoints go to a private ref and leave HEAD and the index alone", async () => {
  const root = tmpProject();
  gitOut(root, 'init', '-q');
  fs.writeFileSync(path.join(root, 'app.py'), 'v1\n');
  gitOut(root, 'add', 'app.py');
  gitOut(root, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'user commit');
  const head = gitOut(root, 'rev-parse', 'HEAD');

  fs.writeFileSync(path.join(root, 'app.py'), 'v2\n');
  const cp = await checkpoint(root, 'LCA: edit app.py');
  assert.ok(cp);
  assert.equal(cp!.mode, 'ref');
  assert.deepEqual(cp!.changed, [{ status: 'M', path: 'app.py' }]);
  assert.equal(gitOut(root, 'rev-parse', 'HEAD'), head);
  assert.equal(gitOut(root, 'diff', '--cached', '--name-only'), '');
  assert.equal(gitOut(root, 'show', `${CHECKPOINT_REF}:app.py`), 'v2');
});

test('bash -lc / sh -ec wrappers are looked inside, so a read-only body stays read-only', () => {
  for (const cmd of [
    `bash -lc "cd 'c:/Temp/kk' && git rev-parse --is-inside-work-tree && git status"`,
    `bash -l -c 'ls -la "Trees for Tots"*_files/'`,
    `sh -ec 'grep -n Register index.html'`,
  ]) {
    const a = analyzeCommand(cmd, none);
    assert.equal(a.readOnly, true, cmd);
    assert.deepEqual(a.approvalReasons, [], cmd);
  }
  const w = analyzeCommand(`bash -lc 'rm -rf src'`, none);
  assert.equal(w.readOnly, false);
  assert.ok(w.approvalReasons.length > 0);
});
