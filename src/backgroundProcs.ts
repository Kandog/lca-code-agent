import { spawn, execFile, ChildProcess } from 'child_process';
import { getWorkspaceRoot } from './pathGuard';
import { commandEnv, detectShell } from './platform';
import { clipLongLines, ToolResult } from './tools';

/**
 * Long-running commands - a dev server (npm run dev, python -m http.server, flask run) - started with
 * execute_command's "background": true. They keep running while the agent tests the app in the browser, and stop
 * when the agent stops them, or when VS Code closes.
 */

interface BgProc {
  id: string;
  command: string;
  proc: ChildProcess;
  output: string;
  /** How much of output the agent has already been shown. */
  shownUpTo: number;
  exitCode: number | null | undefined;
  url?: string;
  startedAt: number;
}

const MAX_KEPT_OUTPUT = 200_000;
const MAX_SHOWN = 12_000;
const DEFAULT_WAIT_MS = 15_000;
const MAX_WAIT_MS = 120_000;
const procs = new Map<string, BgProc>();
let counter = 0;

const URL_RE = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[\w.-]+):\d+[^\s'"`)\]]*/i;

/** Strips terminal colors so the output (and the URL in it) is readable. */
function plain(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function clipShown(text: string): string {
  const t = clipLongLines(text.trim());
  return t.length > MAX_SHOWN ? `…[${t.length - MAX_SHOWN} earlier characters not shown]…\n` + t.slice(-MAX_SHOWN) : t;
}

function describe(p: BgProc): string {
  const state = p.exitCode === undefined ? 'running' : `exited (code ${p.exitCode})`;
  return `${p.id}: ${state}, pid ${p.proc.pid ?? '?'}, "${p.command}"${p.url ? `, ${p.url}` : ''}`;
}

export function startBackground(command: string, waitMs?: number): Promise<ToolResult> {
  const root = getWorkspaceRoot();
  const { shellPath } = detectShell();
  const id = `bg${++counter}`;
  let proc: ChildProcess;
  try {
    proc = spawn(command, {
      cwd: root,
      env: { ...commandEnv(root), FORCE_COLOR: '0', NO_COLOR: '1', BROWSER: 'none', CI: process.env.CI ?? '' },
      shell: shellPath ?? true,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err: any) {
    return Promise.resolve({ ok: false, output: `Error: could not start the command: ${err.message}` });
  }
  const p: BgProc = { id, command, proc, output: '', shownUpTo: 0, exitCode: undefined, startedAt: Date.now() };
  procs.set(id, p);
  const onData = (d: Buffer) => {
    p.output += plain(String(d));
    if (p.output.length > MAX_KEPT_OUTPUT) {
      const drop = p.output.length - MAX_KEPT_OUTPUT;
      p.output = p.output.slice(drop);
      p.shownUpTo = Math.max(0, p.shownUpTo - drop);
    }
    if (!p.url) {
      const m = URL_RE.exec(p.output);
      if (m) p.url = m[0].replace(/[.,;:]+$/, '').replace('0.0.0.0', 'localhost');
    }
  };
  proc.stdout?.on('data', onData);
  proc.stderr?.on('data', onData);

  const wait = Math.min(Math.max(1000, Number(waitMs) || DEFAULT_WAIT_MS), MAX_WAIT_MS);
  return new Promise((resolve) => {
    let done = false;
    const finish = (why: 'exit' | 'url' | 'time') => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      const shown = clipShown(p.output);
      p.shownUpTo = p.output.length;
      if (why === 'exit') {
        resolve({
          ok: false,
          output:
            `${shown || '(no output)'}\nError: the command ended (exit code ${p.exitCode}) instead of staying up. ` +
            'Fix what the output says, or run it without "background" if it is not meant to keep running.',
        });
        return;
      }
      resolve({
        ok: true,
        output:
          `Started in the background as ${id} (pid ${proc.pid}).` +
          (p.url ? ` It is serving at ${p.url} - open it with the browser tool.` : ` No URL showed up in its output within ${wait / 1000}s; it may still be starting.`) +
          `\nOutput so far:\n${shown || '(none yet)'}\n` +
          `[background_process with action "output" and id "${id}" shows what it prints later (errors from requests show up there); action "stop" ends it.]`,
      });
    };
    proc.once('exit', (code) => {
      p.exitCode = code;
      finish('exit');
    });
    proc.once('error', (err) => {
      p.output += `\n${err.message}`;
      p.exitCode = p.exitCode ?? -1;
      finish('exit');
    });
    // Once a URL shows up, give the server a moment to finish starting.
    const poll = setInterval(() => {
      if (p.url) setTimeout(() => finish('url'), 800);
    }, 200);
    const timer = setTimeout(() => finish('time'), wait);
  });
}

function killTree(p: BgProc): Promise<void> {
  return new Promise((resolve) => {
    const pid = p.proc.pid;
    if (!pid || p.exitCode !== undefined) return resolve();
    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        p.proc.kill('SIGTERM');
      }
      setTimeout(resolve, 300);
    }
  });
}

export async function manageBackground(args: any): Promise<ToolResult> {
  const action = String(args?.action || 'list');
  if (action === 'list') {
    return { ok: true, output: procs.size ? [...procs.values()].map(describe).join('\n') : 'No background processes.' };
  }
  const p = procs.get(String(args?.id || ''));
  if (!p) {
    return { ok: false, output: `Error: no background process "${args?.id}". Running: ${[...procs.keys()].join(', ') || 'none'}.` };
  }
  if (action === 'output') {
    const fresh = p.output.slice(p.shownUpTo);
    p.shownUpTo = p.output.length;
    return { ok: true, output: `${describe(p)}\nNew output since last time:\n${clipShown(fresh) || '(nothing new)'}` };
  }
  if (action === 'stop') {
    await killTree(p);
    procs.delete(p.id);
    return { ok: true, output: `Stopped ${p.id} ("${p.command}").` };
  }
  return { ok: false, output: 'Error: "action" must be list, output or stop.' };
}

/** Stops every background process (extension shutdown). */
export async function stopAllBackground(): Promise<void> {
  await Promise.all([...procs.values()].map(killTree));
  procs.clear();
}

export function backgroundCount(): number {
  return [...procs.values()].filter((p) => p.exitCode === undefined).length;
}
