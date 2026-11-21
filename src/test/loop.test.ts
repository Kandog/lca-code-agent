import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';

/*
 * The agent loop end to end, against a fake OpenAI-compatible model server on
 * localhost: compaction during a long turn, and the task runner. The setup
 * file and the project live in temp folders (HOME/USERPROFILE and
 * LCA_TEST_ROOT point there), so nothing of the real user is touched.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-home-'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-proj-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.LCA_TEST_ROOT = root;

import { runAgentTurn, newTurnResult } from '../agentLoop';
import { FileStateTracker } from '../fileState';
import { ChatMessage } from '../types';
import { runTaskPlan, normalizePlan, loadPlan, TaskPlan } from '../taskRunner';

type Reply = { content?: string; tool?: { name: string; args: any }; tools?: { name: string; args: any }[]; delayMs?: number };
let respond: (body: any) => Reply = () => ({ content: 'ok' });
const requests: any[] = [];
let server: http.Server;
let callId = 0;

before(async () => {
  server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const body = JSON.parse(data);
      requests.push(body);
      const r = respond(body);
      const message: any = { role: 'assistant', content: r.content ?? null };
      const calls = r.tools ?? (r.tool ? [r.tool] : []);
      if (calls.length) {
        message.tool_calls = calls.map((c) => ({ id: `c${++callId}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }));
      }
      const send = () => {
        if (res.destroyed) return;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ model: 'fake', choices: [{ message, finish_reason: calls.length ? 'tool_calls' : 'stop' }] }));
      };
      if (r.delayMs) setTimeout(send, r.delayMs);
      else send();
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as any).port;
  fs.mkdirSync(path.join(home, '.lca'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.lca', 'setup.json'),
    JSON.stringify({
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'fake',
      maxRetries: 0,
      contextBudgetChars: 40000,
      compactAtPercent: 50,
      autoCompact: true,
      autoGitSnapshot: false,
      gitCheckpoints: false,
      autoApprove: true,
    })
  );
});

after(() => {
  server?.close();
  for (const d of [home, root]) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* leftover temp folder is harmless */
    }
  }
});

const approve = async () => true;
const lastUser = (body: any) => [...body.messages].reverse().find((m: any) => m.role === 'user')?.content ?? '';
const NOTE =
  '## Goal\nRead the data files.\n## Done so far\nRead f1.txt to f3.txt.\n## Facts learned\nEach file holds 6000 ' +
  'characters of data.\n## Decisions\nNone.\n## Failed attempts\nNone.\n## Current state\nAll read.\n## Next steps\nReply that it is done.';

test('a long turn is summarized into a hand-off note and continues from it', async () => {
  for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), `FILE-${i}-` + 'd'.repeat(6000));
  requests.length = 0;
  let n = 0;
  respond = (body) => {
    if (!body.tools?.length && /hand-off note that you write now/.test(lastUser(body))) return { content: '```markdown\n' + NOTE + '\n```' };
    if (body.messages.some((m: any) => /Hand-off note from the extension/.test(m.content || ''))) return { content: 'All done.' };
    if (++n > 8) return { content: 'Gave up.' };
    return { tool: { name: 'read_file', args: { path: `f${n}.txt` } } };
  };
  const history: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'Read every data file.' },
  ];
  const turn = newTurnResult();
  await runAgentTurn(history, approve, () => {}, true, 20, 'act', new FileStateTracker(), { result: turn, saveHandoff: true });

  assert.equal(turn.compactions, 1);
  assert.equal(turn.outcome, 'complete');
  const noteMsg = history.find((m) => m.compaction)!;
  assert.ok(noteMsg, 'the note is in the history');
  assert.match(noteMsg.content!, /## The user's request\nRead every data file\./);
  assert.match(noteMsg.content!, /## Next steps\nReply that it is done\./);
  assert.doesNotMatch(noteMsg.content!, /```/, 'the fence around the note is stripped');
  // The request after the note sends the system message, the note and nothing older.
  const after = requests[requests.length - 1];
  assert.equal(after.messages[0].role, 'system');
  assert.match(after.messages[1].content, /Hand-off note from the extension/);
  assert.ok(!after.messages.some((m: any) => /FILE-1-/.test(m.content || '')), 'old reads are not sent again');
  // The full history is kept, and the note is saved for /resume.
  assert.ok(history.some((m) => /FILE-1-/.test(m.content || '')));
  const saved = fs.readFileSync(path.join(root, '.lca', 'handoff.md'), 'utf8');
  assert.match(saved, /Read every data file\./);
  assert.match(saved, /## Facts learned/);
});

test('tasks run one by one in fresh conversations, each told what the earlier ones did', async () => {
  requests.length = 0;
  respond = (body) => {
    const brief = body.messages[1].content as string;
    if (body.messages.length > 2) return { content: 'unexpected' };
    if (/You are doing task 1 of 2/.test(brief)) return { tool: { name: 'task_done', args: { status: 'done', summary: 'Added parse() to a.js; ran it.' } } };
    if (/You are doing task 2 of 2/.test(brief)) {
      assert.match(brief, /\[x\] 1\. Add the parser/);
      assert.match(brief, /\[>\] 2\. Use it/);
      assert.match(brief, /Added parse\(\) to a\.js; ran it\./);
      return { tool: { name: 'task_done', args: { status: 'done', summary: 'Wired parse() into main.js.' } } };
    }
    return { content: 'unexpected' };
  };
  const plan = normalizePlan(
    { goal: 'Parse input', tasks: [{ title: 'Add the parser', details: 'in a.js', done_when: 'parse works' }, { title: 'Use it', details: 'main.js', done_when: 'main prints' }] },
    'please parse input'
  ) as TaskPlan;
  await runTaskPlan({
    root,
    plan,
    systemMessage: { role: 'system', content: 'sys' },
    requestApproval: approve,
    notify: () => {},
    autoApprove: true,
    maxSteps: 5,
    tracker: new FileStateTracker(),
  });
  assert.deepEqual(plan.tasks.map((t) => t.status), ['done', 'done']);
  assert.equal(requests.length, 2, 'one fresh request per task');
  const saved = await loadPlan(root);
  assert.equal(saved!.plan.tasks[1].summary, 'Wired parse() into main.js.');
  assert.equal(saved!.trusted, true, 'a plan the extension wrote is trusted');
  assert.match(fs.readFileSync(path.join(root, '.lca', 'plan.md'), 'utf8'), /- \[x\] 2\. Use it/);
});

test('a blocked task stops the run, and continuing retries it', async () => {
  let block = true;
  respond = (body) => {
    const brief = body.messages[1].content as string;
    if (/You are doing task 1 of 2/.test(brief)) {
      return { tool: { name: 'task_done', args: block ? { status: 'blocked', summary: 'a.js is missing' } : { status: 'done', summary: 'ok now' } } };
    }
    return { tool: { name: 'task_done', args: { status: 'done', summary: 'second' } } };
  };
  const plan = normalizePlan({ goal: 'g', tasks: [{ title: 'One', details: 'd', done_when: 'w' }, { title: 'Two', details: 'd', done_when: 'w' }] }, 'r') as TaskPlan;
  const ctx = { root, plan, systemMessage: { role: 'system' as const, content: 'sys' }, requestApproval: approve, notify: () => {}, autoApprove: true, maxSteps: 5, tracker: new FileStateTracker() };
  await runTaskPlan(ctx);
  assert.deepEqual(plan.tasks.map((t) => t.status), ['blocked', 'pending']);
  block = false;
  await runTaskPlan(ctx);
  assert.deepEqual(plan.tasks.map((t) => t.status), ['done', 'done']);
});

test('a task that ends without task_done is reminded once, then counts as failed', async () => {
  let calls = 0;
  respond = () => {
    calls++;
    return { content: 'I looked at it.' };
  };
  const plan = normalizePlan({ goal: 'g', tasks: [{ title: 'One', details: 'd', done_when: 'w' }, { title: 'Two', details: 'd', done_when: 'w' }] }, 'r') as TaskPlan;
  await runTaskPlan({ root, plan, systemMessage: { role: 'system', content: 'sys' }, requestApproval: approve, notify: () => {}, autoApprove: true, maxSteps: 5, tracker: new FileStateTracker() });
  assert.equal(calls, 2, 'one reminder to call task_done');
  assert.deepEqual(plan.tasks.map((t) => t.status), ['failed', 'pending']);
});

test('Stop ends a turn at once, cancelling the model request in flight', async () => {
  respond = () => ({ content: 'too late', delayMs: 5000 });
  const controller = new AbortController();
  const history: ChatMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'go' }];
  const turn = newTurnResult();
  const started = Date.now();
  setTimeout(() => controller.abort(), 100);
  await runAgentTurn(history, approve, () => {}, true, 5, 'act', new FileStateTracker(), {
    result: turn,
    shouldStop: () => controller.signal.aborted,
    signal: controller.signal,
  });
  assert.equal(turn.outcome, 'stopped');
  assert.ok(Date.now() - started < 3000, 'did not wait for the slow reply');
  assert.equal(history.length, 2, 'nothing half-done was added');
});

test('after Stop, tool calls not yet run are answered "not run", never executed', async () => {
  let stop = false;
  respond = () => ({
    tools: [
      { name: 'list_files', args: {} },
      { name: 'write_file', args: { path: 'after-stop.txt', content: 'x' } },
    ],
  });
  const history: ChatMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'go' }];
  const turn = newTurnResult();
  await runAgentTurn(
    history,
    async () => true,
    (e) => {
      if (e.type === 'tool_result' && e.toolName === 'list_files') stop = true;
    },
    true,
    5,
    'act',
    new FileStateTracker(),
    { result: turn, shouldStop: () => stop }
  );
  assert.equal(turn.outcome, 'stopped');
  assert.ok(!fs.existsSync(path.join(root, 'after-stop.txt')));
  const results = history.filter((m) => m.role === 'tool');
  assert.equal(results.length, 2, 'every call has a result');
  assert.equal(results[1].content, 'Not run: stopped by the user.');
});

test('calls after a finish call in the same reply are not run', async () => {
  respond = () => ({
    tools: [
      { name: 'task_done', args: { status: 'done', summary: 's' } },
      { name: 'write_file', args: { path: 'after-finish.txt', content: 'x' } },
    ],
  });
  const plan = normalizePlan({ goal: 'g', tasks: [{ title: 'One', details: 'd', done_when: 'w' }, { title: 'Two', details: 'd', done_when: 'w' }] }, 'r') as TaskPlan;
  await runTaskPlan({ root, plan, systemMessage: { role: 'system', content: 'sys' }, requestApproval: approve, notify: () => {}, autoApprove: true, maxSteps: 5, tracker: new FileStateTracker() });
  assert.deepEqual(plan.tasks.map((t) => t.status), ['done', 'done']);
  assert.ok(!fs.existsSync(path.join(root, 'after-finish.txt')), 'the write after task_done did not run');
});

test('Stop during a task plan leaves the task to be run again, not failed', async () => {
  const controller = new AbortController();
  respond = () => ({ content: 'slow', delayMs: 5000 });
  const plan = normalizePlan({ goal: 'g', tasks: [{ title: 'One', details: 'd', done_when: 'w' }, { title: 'Two', details: 'd', done_when: 'w' }] }, 'r') as TaskPlan;
  setTimeout(() => controller.abort(), 100);
  await runTaskPlan({
    root, plan, systemMessage: { role: 'system', content: 'sys' }, requestApproval: approve, notify: () => {}, autoApprove: true, maxSteps: 5,
    tracker: new FileStateTracker(), shouldStop: () => controller.signal.aborted, signal: controller.signal,
  });
  assert.deepEqual(plan.tasks.map((t) => t.status), ['pending', 'pending']);
});
