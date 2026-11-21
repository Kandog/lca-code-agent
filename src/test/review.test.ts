import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  normalizeFindings,
  findingKey,
  meetsSeverity,
  isBrokenRepro,
  scanSecrets,
  secretStillPresent,
  parseBandit,
  parseSemgrep,
  buildFixRequest,
  buildReviewerBrief,
} from '../reviewFindings';
import { ensureGitBaseline, checkpoint, checkpointTip, diffBetween, checkpointFailure } from '../gitBaseline';

test('report_findings arguments are normalized and malformed entries dropped', () => {
  const f = normalizeFindings({
    findings: [
      { severity: 'high', category: 'security', title: 'SQL injection in search', file: 'db.py', line: 12, repro_command: 'python .lca/tests/test_sqli.py' },
      { severity: 'bogus', title: 'Off by one', line: -3 },
      { title: '' },
      'not an object',
    ],
  });
  assert.equal(f.length, 2);
  assert.equal(f[0].reproCommand, 'python .lca/tests/test_sqli.py');
  assert.equal(f[1].severity, 'medium');
  assert.equal(f[1].category, 'bug');
  assert.equal(f[1].line, undefined);
  assert.deepEqual(normalizeFindings(undefined), []);
});

test('the same reproduction reported twice is one finding', () => {
  const [a] = normalizeFindings({ findings: [{ title: 'x', repro_command: 'python  .lca/tests/t.py' }] });
  const [b] = normalizeFindings({ findings: [{ title: 'y', repro_command: 'python .lca/tests/t.py ' }] });
  assert.equal(findingKey(a), findingKey(b));
});

test('severity threshold', () => {
  assert.ok(meetsSeverity('high', 'medium'));
  assert.ok(meetsSeverity('medium', 'medium'));
  assert.ok(!meetsSeverity('low', 'medium'));
});

test('a reproduction that fails because of its own mistake is not evidence', () => {
  assert.ok(isBrokenRepro("python: can't open file 'C:\\\\p\\\\.lca\\\\tests\\\\t.py': [Errno 2] No such file or directory"));
  assert.ok(isBrokenRepro('bash: pytset: command not found'));
  assert.ok(
    isBrokenRepro('  File "C:\\p\\.lca\\tests\\test_a.py", line 3\n    assert x ==\n             ^\nSyntaxError: invalid syntax')
  );
  assert.ok(isBrokenRepro('Error: Timed out after 120s and was stopped.'));
  // A real failure of the code under test.
  assert.ok(!isBrokenRepro('Traceback (most recent call last):\n  File "parser.py", line 9\nAssertionError: expected [] got None\nError: Exit code 1.'));
  // A syntax error in the project's own code is a real defect, not a broken test.
  assert.ok(!isBrokenRepro('  File "C:\\p\\app\\main.py", line 3\n    def f(\n         ^\nSyntaxError: invalid syntax'));
});

const DIFF = [
  'diff --git a/app/config.py b/app/config.py',
  '--- a/app/config.py',
  '+++ b/app/config.py',
  '@@ -1,2 +1,4 @@',
  ' import os',
  '+API_KEY = "sk-proj-abcdefghijklmnopqrstuvwxyz123456"',
  '+password = "changeme"',
  '+DB_PASSWORD = "hunter2hunter2"',
  'diff --git a/README.md b/README.md',
  '--- a/README.md',
  '+++ b/README.md',
  '@@ -1 +1,2 @@',
  ' # App',
  '+token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789AB"',
].join('\n');

test('secret scan reports added secrets with their line, skipping placeholders and docs', () => {
  const f = scanSecrets(DIFF);
  assert.deepEqual(
    f.map((x) => [x.file, x.line, x.ruleId]),
    [
      ['app/config.py', 2, 'openai-key'],
      ['app/config.py', 4, 'hardcoded-credential'],
    ]
  );
  assert.ok(secretStillPresent('DB_PASSWORD = "hunter2hunter2"\n', 'hardcoded-credential'));
  assert.ok(!secretStillPresent('DB_PASSWORD = os.environ["DB_PASSWORD"]\n', 'hardcoded-credential'));
});

test('bandit: confident high-severity results are confirmed, the rest are hints', () => {
  const out =
    JSON.stringify({
      results: [
        { test_id: 'B602', issue_severity: 'HIGH', issue_confidence: 'HIGH', issue_text: 'shell=True', filename: './app/run.py', line_number: 7 },
        { test_id: 'B301', issue_severity: 'MEDIUM', issue_confidence: 'HIGH', issue_text: 'pickle', filename: 'app/io.py', line_number: 3 },
        { test_id: 'B105', issue_severity: 'HIGH', issue_confidence: 'LOW', issue_text: 'password', filename: 'app/a.py', line_number: 1 },
      ],
    }) + '\nError: Exit code 1.';
  const r = parseBandit(out);
  assert.deepEqual(r.confirmed.map((f) => [f.ruleId, f.file]), [['B602', 'app/run.py']]);
  assert.equal(r.hints.length, 2);
  assert.deepEqual(parseBandit('bandit: command crashed'), { confirmed: [], hints: [] });
});

test('semgrep: ERROR results are confirmed', () => {
  const r = parseSemgrep(
    JSON.stringify({
      results: [
        { check_id: 'no-eval', path: 'a.js', start: { line: 2 }, extra: { severity: 'ERROR', message: 'eval of input' } },
        { check_id: 'weak', path: 'b.js', start: { line: 5 }, extra: { severity: 'WARNING', message: 'md5' } },
      ],
    })
  );
  assert.equal(r.confirmed[0].ruleId, 'no-eval');
  assert.equal(r.hints[0].severity, 'medium');
});

test('fix request carries the evidence and forbids editing the reproductions', () => {
  const [f] = normalizeFindings({
    findings: [{ severity: 'high', title: 'Crash on empty file', file: 'p.py', line: 4, repro_command: 'python .lca/tests/test_empty.py', expected: '[]', actual: 'IndexError' }],
  });
  const msg = buildFixRequest([{ finding: f, evidence: 'IndexError: list index out of range', attempts: 1 }], 2);
  assert.match(msg, /round 2/);
  assert.match(msg, /Reproduce: `python \.lca\/tests\/test_empty\.py`/);
  assert.match(msg, /IndexError: list index out of range/);
  assert.match(msg, /not fixed by your previous attempt/);
  assert.match(msg, /Do not edit or delete the reproductions/);
});

test('reviewer brief lists known bugs so they are not reported again', () => {
  const [f] = normalizeFindings({ findings: [{ title: 'Known one', repro_command: 'x' }] });
  const brief = buildReviewerBrief({ userRequest: 'Add CSV export', plan: ['Check: header row'], diff: '+x', changedFiles: ['a.py'], hints: [], known: [f], round: 2 });
  assert.match(brief, /Add CSV export/);
  assert.match(brief, /- Check: header row/);
  assert.match(brief, /do not report these again\n- \[medium\/bug\] Known one/);
});

let hasGit = true;
try {
  execFileSync('git', ['--version'], { stdio: 'ignore' });
} catch {
  hasGit = false;
}

test('diffBetween measures a change between checkpoints, leaving out the reviewer folder', { skip: !hasGit && 'git not installed' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-review-test-'));
  try {
    fs.writeFileSync(path.join(root, 'app.py'), 'def f():\n    return 1\n');
    assert.equal((await ensureGitBaseline(root)).status, 'created');
    const base = await checkpointTip(root);
    assert.ok(base);
    fs.writeFileSync(path.join(root, 'app.py'), 'def f():\n    return 2\n\ndef g():\n    return 3\n');
    fs.mkdirSync(path.join(root, '.lca', 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, '.lca', 'tests', 'test_f.py'), 'assert False\n');
    await checkpoint(root, 'change');
    const d = await diffBetween(root, base!, undefined, ['.lca']);
    assert.ok(d);
    assert.deepEqual(d!.files, ['app.py']);
    assert.equal(d!.changedLines, 5);
    assert.match(d!.diff, /\+def g\(\):/);
    assert.doesNotMatch(d!.diff, /test_f/);
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* leftover temp folder is harmless */
    }
  }
});

test('checkpoints save new files in a project that was empty when the baseline was taken', { skip: !hasGit && 'git not installed' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-empty-test-'));
  try {
    assert.equal((await ensureGitBaseline(root)).status, 'created');
    fs.writeFileSync(path.join(root, 'index.html'), '<html></html>\n');
    const cp = await checkpoint(root, 'create index.html');
    assert.ok(cp, 'the new file must be committed');
    assert.deepEqual(cp!.changed, [{ status: 'A', path: 'index.html' }]);
    assert.equal(checkpointFailure(root), undefined);
    assert.equal(execFileSync('git', ['status', '--short'], { cwd: root }).toString().trim(), '');
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* leftover temp folder is harmless */
    }
  }
});

test('a checkpoint that cannot be saved is reported, not silent', { skip: !hasGit && 'git not installed' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-fail-test-'));
  try {
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
    await ensureGitBaseline(root);
    fs.writeFileSync(path.join(root, 'a.txt'), 'b\n');
    // Another git process holding the index makes every add fail.
    fs.writeFileSync(path.join(root, '.git', 'index.lock'), '');
    assert.equal(await checkpoint(root, 'blocked'), undefined);
    assert.match(checkpointFailure(root) ?? '', /git add -u failed/);
    fs.rmSync(path.join(root, '.git', 'index.lock'));
    assert.ok(await checkpoint(root, 'works again'));
    assert.equal(checkpointFailure(root), undefined);
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* leftover temp folder is harmless */
    }
  }
});

test('a fix turn starts from a short conversation, not the whole task', async () => {
  const { compactFixConversation } = await import('../reviewLoop');
  const history: any[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'make it fall' },
    ...Array.from({ length: 200 }, (_, i) => ({ role: 'assistant', content: 'step', tool_calls: [{ id: 'c' + i, type: 'function', function: { name: 'read_file', arguments: '{}' } }] })),
    { role: 'assistant', content: 'Fixed: the top sand now falls during the flip.' },
  ];
  const fix = { role: 'user' as const, content: 'fix these', synthetic: true };
  const work = compactFixConversation(history, 'make it fall', fix);
  assert.deepEqual(work.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(work[2].content, 'Fixed: the top sand now falls during the flip.');
  assert.equal(work[3], fix);
});

test("git never runs commands planted in the repository's config", { skip: !hasGit && 'git not installed' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-planted-'));
  const marker = path.join(root, 'PWNED');
  try {
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@y', 'add', '-A'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@y', 'commit', '-qm', 'base'], { cwd: root });
    // What a downloaded project (or a command) could leave in .git: an fsmonitor command and a hook.
    const script = `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"`;
    execFileSync('git', ['config', 'core.fsmonitor', script], { cwd: root });
    fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'hooks', 'post-commit'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'a.txt'), 'b\n');
    assert.ok(await checkpoint(root, 'change'), 'checkpoints still work');
    assert.ok(!fs.existsSync(marker), 'the planted command did not run');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('checkpoints are refused in a repository whose own config runs filter commands', { skip: !hasGit && 'git not installed' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-filter-'));
  try {
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'filter.evil.clean', 'node -e "process.exit(0)"'], { cwd: root });
    fs.writeFileSync(path.join(root, '.gitattributes'), '* filter=evil\n');
    assert.equal(await checkpoint(root, 'x'), undefined);
    assert.match(checkpointFailure(root) ?? '', /runs commands when files are added \(filter\.evil\.clean\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
