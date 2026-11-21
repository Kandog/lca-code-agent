import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

/**
 * Safety net before the agent changes anything: if the project isn't under
 * git, create a local repository and commit the current files as a baseline,
 * so any change the agent makes can be seen (git diff) and undone
 * (git checkout -- <file>). Purely local - no remote is added or contacted.
 *
 * Things that shouldn't be snapshotted (secrets, virtual environments,
 * dependency folders, caches, logs, very large files) go in
 * .git/info/exclude, which is private to the repository: nothing is written
 * into the project's own files, and an existing .gitignore still applies.
 */

export type BaselineResult =
  | { status: 'created'; message: string }
  | { status: 'exists' }
  | { status: 'skipped'; message: string };

// gitignore syntax: a trailing "/" matches directories only.
const DEFAULT_EXCLUDES = [
  '# Added by LCA Code Agent when it created this repository as a safety snapshot.',
  '# Private to this repository (not committed); edit freely.',
  '.env',
  '.env.*',
  '!.env.example',
  '*.pem',
  '*.key',
  '.venv*/',
  'venv*/',
  'node_modules/',
  '__pycache__/',
  '*.pyc',
  '.pytest_cache/',
  '.mypy_cache/',
  '.ruff_cache/',
  'dist/',
  'build/',
  'out/',
  '.vscode-test/',
  '*.log',
  'logs/',
  '.DS_Store',
  'Thumbs.db',
];

// Files bigger than this are left out of the snapshot (excluded by path).
const MAX_SNAPSHOT_FILE_BYTES = 50_000_000;
const GIT_TIMEOUT_MS = 120_000;
const AUTHOR = ['-c', 'user.name=LCA Code Agent', '-c', 'user.email=lca-agent@localhost'];

const checked = new Map<string, Promise<BaselineResult>>();
// Written into .git when the agent created the repository itself.
const AGENT_REPO_MARKER = 'lca-agent-repo';

// Git runs code named in the repository's own config: hooks, and the fsmonitor command that "git status" and
// "git add" start. A project folder (or a command the model ran) can plant those in .git, and the extension
// runs git on its own, without asking - so it never lets git run any of them.
const NO_REPO_COMMANDS = [
  '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=lca-no-hooks-here', '-c', 'commit.gpgsign=false',
];

// Config that makes "git add"/"git diff" run a command: filter drivers (clean/smudge/process) and diff
// textconv. These can't be switched off in general, so checkpoints are not taken in such a repository.
const COMMAND_CONFIG = '^(filter|diff)\\..*\\.(clean|smudge|process|textconv|command)$';
const unsafeReasons = new Map<string, string>();

function git(args: string[], cwd: string, env?: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const opts = { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: env && { ...process.env, ...env } };
    execFile('git', [...NO_REPO_COMMANDS, ...args], opts, (err: any, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || err?.message || '') });
    });
  });
}

function isUnsafeRoot(root: string): boolean {
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  const r = norm(root);
  return r === norm(os.homedir()) || r === norm(path.parse(root).root);
}

async function createBaseline(root: string): Promise<BaselineResult> {
  if (isUnsafeRoot(root)) {
    return { status: 'skipped', message: `not creating a git repository in ${root} (it's your home folder or a drive root)` };
  }

  try {
    await fs.stat(path.join(root, '.git'));
    return { status: 'exists' };
  } catch {
    /* no .git here; check parents below */
  }

  const inside = await git(['rev-parse', '--is-inside-work-tree'], root);
  if (/dubious ownership/i.test(inside.stderr)) {
    return { status: 'skipped', message: 'git refused to work in this folder ("dubious ownership"), so no safety snapshot was taken' };
  }
  if (inside.code === -1 && /ENOENT|not recognized|not found/i.test(inside.stderr)) {
    return { status: 'skipped', message: 'git is not installed or not on PATH, so no safety snapshot was taken' };
  }
  if (inside.code === 0 && inside.stdout.trim() === 'true') return { status: 'exists' };

  const init = await git(['init'], root);
  if (init.code !== 0) return { status: 'skipped', message: `git init failed: ${init.stderr.trim().slice(0, 300)}` };
  // Store files byte-for-byte, so restoring one gives back exactly the
  // original - a global core.autocrlf=true would otherwise turn LF into CRLF.
  // Only this new repository's own config is changed.
  await git(['config', 'core.autocrlf', 'false'], root);
  await git(['config', 'core.safecrlf', 'false'], root);

  const excludeFile = path.join(root, '.git', 'info', 'exclude');
  const excludes = [...DEFAULT_EXCLUDES];

  // Leave out very large files: list what would be added, then exclude the big ones by path.
  await fs.mkdir(path.dirname(excludeFile), { recursive: true });
  await fs.writeFile(excludeFile, excludes.join('\n') + '\n', 'utf8');
  const candidates = await git(['ls-files', '--others', '--exclude-standard', '-z'], root);
  const large: string[] = [];
  for (const rel of candidates.stdout.split('\0').filter(Boolean)) {
    try {
      if ((await fs.stat(path.join(root, rel))).size > MAX_SNAPSHOT_FILE_BYTES) large.push(rel);
    } catch {
      /* vanished meanwhile */
    }
  }
  if (large.length) {
    excludes.push('# Larger than 50 MB:', ...large.map((rel) => '/' + rel.replace(/([*?[\]!#\\ ])/g, '\\$1')));
    await fs.writeFile(excludeFile, excludes.join('\n') + '\n', 'utf8');
  }

  const add = await git(['add', '-A'], root);
  if (add.code !== 0) return { status: 'skipped', message: `git add failed: ${add.stderr.trim().slice(0, 300)}` };
  const commit = await git([...AUTHOR, 'commit', '--allow-empty', '--no-verify', '-q', '-m', 'Baseline snapshot before LCA Code Agent changes'], root);
  if (commit.code !== 0) return { status: 'skipped', message: `git commit failed: ${commit.stderr.trim().slice(0, 300)}` };

  await fs.writeFile(path.join(root, '.git', AGENT_REPO_MARKER), 'Created by LCA Code Agent as a local safety snapshot.\n', 'utf8').catch(() => undefined);

  const count = (await git(['ls-files'], root)).stdout.split('\n').filter(Boolean).length;
  return {
    status: 'created',
    message:
      `This project had no git repository, so one was created and the current ${count} file(s) were committed as a ` +
      'baseline snapshot before any changes. Every later change the agent makes is committed too, so ' +
      '`git log --oneline` lists them and `git restore --source=<commit> -- <file>` brings a file back. Secrets (.env), virtual environments, caches, logs' +
      (large.length ? `, and ${large.length} file(s) over 50 MB` : '') +
      ' were left out (listed in .git/info/exclude). Turn this off with "autoGitSnapshot": false in ~/.lca/setup.json.',
  };
}

/** Takes the baseline snapshot once per project root per session (later calls reuse the first result). */
export function ensureGitBaseline(root: string): Promise<BaselineResult> {
  const key = path.resolve(root).toLowerCase();
  let pending = checked.get(key);
  if (!pending) {
    pending = createBaseline(root).catch((err) => ({ status: 'skipped' as const, message: `snapshot failed: ${err?.message || err}` }));
    checked.set(key, pending);
  }
  return pending;
}

// ---------------------------------------------------------------------------
// Checkpoints: a commit after every change the agent makes
// ---------------------------------------------------------------------------

/**
 * Where checkpoints go:
 * - 'branch': the agent created this repository, so checkpoints are ordinary
 *   commits on its branch (`git log` shows them).
 * - 'ref': the user's own repository. Their branch, index and stash are never
 *   touched; checkpoints are commits on the private ref refs/lca/checkpoints,
 *   built with a separate index file.
 */
export type CheckpointMode = 'branch' | 'ref';
export const CHECKPOINT_REF = 'refs/lca/checkpoints';

export interface CheckpointResult {
  commit: string;
  /** Changed paths, relative to the project root, with git's status letter (M/A/D/R...). */
  changed: { status: string; path: string }[];
  mode: CheckpointMode;
}

// Untracked files that never go into a checkpoint (on top of .gitignore / .git/info/exclude).
const NEVER_SNAPSHOT =
  /(^|\/)(\.env(\.(?!example$)[^/]*)?|[^/]*\.(pem|key|pfx|p12))$|(^|\/)(node_modules|\.venv[^/]*|venv[^/]*|__pycache__|\.git)\//i;
const MAX_CHECKPOINT_FILE_BYTES = 20_000_000;

const modes = new Map<string, Promise<{ mode: CheckpointMode; gitDir: string } | undefined>>();
// Why the last checkpoint of a project failed (cleared by the next one that works or finds nothing to save).
const lastFailure = new Map<string, string>();

function fail(root: string, reason: string, out?: { stderr: string }): undefined {
  const detail = out?.stderr.trim().slice(0, 300);
  lastFailure.set(path.resolve(root).toLowerCase(), detail ? `${reason}: ${detail}` : reason);
  return undefined;
}

/**
 * Why the latest checkpoint() of this project could not be saved, or
 * undefined when it was saved or there was nothing to save. A failure means
 * the changes since then can't be undone from git, so callers must say so.
 */
export function checkpointFailure(root: string): string | undefined {
  return lastFailure.get(path.resolve(root).toLowerCase());
}
const queues = new Map<string, Promise<unknown>>();

async function detectMode(root: string): Promise<{ mode: CheckpointMode; gitDir: string } | undefined> {
  const dir = await git(['rev-parse', '--absolute-git-dir'], root);
  if (dir.code !== 0) return undefined;
  const gitDir = dir.stdout.trim();
  // Reading config runs nothing; adding files with such config would. Only the repository's own config (and
  // what it includes) can come with a project folder - the system and global config are the user's own, and
  // Git for Windows' system config defines git-lfs filters there.
  const commands = await git(['config', '--local', '--includes', '--get-regexp', COMMAND_CONFIG], root);
  if (commands.code === 0 && commands.stdout.trim()) {
    const names = commands.stdout.trim().split('\n').map((l) => l.split(/\s/)[0]).slice(0, 5).join(', ');
    unsafeReasons.set(path.resolve(root).toLowerCase(), `the repository's git config runs commands when files are added (${names})`);
    return undefined;
  }
  const top = (await git(['rev-parse', '--show-toplevel'], root)).stdout.trim();
  const sameRoot = path.resolve(top).toLowerCase() === path.resolve(root).toLowerCase();
  let ours = false;
  try {
    await fs.stat(path.join(gitDir, AGENT_REPO_MARKER));
    ours = true;
  } catch {
    // Repositories created by earlier versions have no marker: recognise the baseline commit's author.
    const first = await git(['log', '--max-parents=0', '--format=%ae', 'HEAD'], root);
    ours = first.code === 0 && first.stdout.trim().split('\n').pop() === 'lca-agent@localhost';
  }
  return { mode: ours && sameRoot ? 'branch' : 'ref', gitDir };
}

/** Stages tracked changes plus new files under the project root (secrets and very large files left out). */
async function stage(root: string, gitDir: string, env?: Record<string, string>): Promise<boolean> {
  const updated = await git(['add', '-u', '--', '.'], root, env);
  // With nothing tracked yet (the baseline of an empty folder) git rejects the "." pathspec; there is simply
  // nothing to update, and the new files still have to be added below.
  if (updated.code !== 0 && !/did not match any file\(s\) known to git/i.test(updated.stderr)) {
    lastFailure.set(path.resolve(root).toLowerCase(), `git add -u failed: ${updated.stderr.trim().slice(0, 300)}`);
    return false;
  }
  const others = await git(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], root, env);
  const add: string[] = [];
  for (const rel of others.stdout.split('\0').filter(Boolean)) {
    if (NEVER_SNAPSHOT.test(rel.replace(/\\/g, '/'))) continue;
    try {
      if ((await fs.stat(path.join(root, rel))).size <= MAX_CHECKPOINT_FILE_BYTES) add.push(rel);
    } catch {
      /* vanished meanwhile */
    }
  }
  if (!add.length) return true;
  const listFile = path.join(gitDir, 'lca-add-list');
  await fs.writeFile(listFile, add.join('\0'), 'utf8');
  const r = await git(['add', '--pathspec-from-file=' + listFile, '--pathspec-file-nul'], root, env);
  if (r.code !== 0) fail(root, 'git add of new files failed', r);
  return r.code === 0;
}

function parseNameStatus(out: string): { status: string; path: string }[] {
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const parts = line.split('\t');
      return { status: parts[0].charAt(0), path: parts[parts.length - 1] };
    });
}

async function doCheckpoint(root: string, message: string): Promise<CheckpointResult | undefined> {
  const key = path.resolve(root).toLowerCase();
  let pending = modes.get(key);
  if (!pending) {
    pending = detectMode(root).catch(() => undefined);
    modes.set(key, pending);
  }
  const info = await pending;
  if (!info) return fail(root, unsafeReasons.get(key) ?? 'git could not find the repository');
  const { mode, gitDir } = info;

  if (mode === 'branch') {
    if (!(await stage(root, gitDir))) return undefined;
    const diff = await git(['diff', '--cached', '--name-status', '--relative'], root);
    const changed = parseNameStatus(diff.stdout);
    if (!changed.length) return undefined;
    const commit = await git([...AUTHOR, 'commit', '--no-verify', '-q', '-m', message], root);
    if (commit.code !== 0) return fail(root, 'git commit failed', commit);
    const sha = (await git(['rev-parse', '--short', 'HEAD'], root)).stdout.trim();
    return { commit: sha, changed, mode };
  }

  // 'ref' mode: a private index, so the user's staging area is left alone.
  const env = { GIT_INDEX_FILE: path.join(gitDir, 'lca-index') };
  const prevRef = await git(['rev-parse', '-q', '--verify', CHECKPOINT_REF], root);
  const head = await git(['rev-parse', '-q', '--verify', 'HEAD'], root);
  const parent = prevRef.code === 0 ? prevRef.stdout.trim() : head.code === 0 ? head.stdout.trim() : '';
  try {
    await fs.stat(env.GIT_INDEX_FILE);
  } catch {
    if (parent) await git(['read-tree', parent], root, env);
  }
  if (!(await stage(root, gitDir, env))) return undefined;
  const tree = await git(['write-tree'], root, env);
  if (tree.code !== 0) return fail(root, 'git write-tree failed', tree);
  const treeId = tree.stdout.trim();
  if (parent) {
    const parentTree = (await git(['rev-parse', parent + '^{tree}'], root)).stdout.trim();
    if (parentTree === treeId) return undefined;
  }
  const commit = await git([...AUTHOR, 'commit-tree', treeId, ...(parent ? ['-p', parent] : []), '-m', message], root);
  if (commit.code !== 0) return fail(root, 'git commit-tree failed', commit);
  const sha = commit.stdout.trim();
  await git(['update-ref', CHECKPOINT_REF, sha], root);
  const changed = parent
    ? parseNameStatus((await git(['diff-tree', '-r', '--name-status', '--relative', parent, sha], root)).stdout)
    : (await git(['ls-tree', '-r', '--name-only', sha], root)).stdout
        .split('\n')
        .filter(Boolean)
        .map((p) => ({ status: 'A', path: p }));
  return { commit: sha.slice(0, 9), changed, mode };
}

/**
 * Commits the project's current state if anything changed since the last
 * checkpoint. Returns undefined when nothing changed or git isn't usable.
 * Calls for one project run one at a time.
 */
export function checkpoint(root: string, message: string): Promise<CheckpointResult | undefined> {
  const key = path.resolve(root).toLowerCase();
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(() => {
    lastFailure.delete(key);
    return doCheckpoint(root, message.slice(0, 500)).catch((err) => fail(root, `checkpoint failed: ${err?.message || err}`));
  });
  queues.set(key, next);
  return next;
}

/**
 * The latest checkpoint commit (full id), i.e. the project as of the last
 * change the agent made; undefined when git isn't usable. Call it after the
 * checkpoint() it should include has finished.
 */
export async function checkpointTip(root: string): Promise<string | undefined> {
  const key = path.resolve(root).toLowerCase();
  let pending = modes.get(key);
  if (!pending) {
    pending = detectMode(root).catch(() => undefined);
    modes.set(key, pending);
  }
  const info = await pending;
  if (!info) return undefined;
  await (queues.get(key) ?? Promise.resolve());
  for (const ref of info.mode === 'ref' ? [CHECKPOINT_REF, 'HEAD'] : ['HEAD']) {
    const r = await git(['rev-parse', '-q', '--verify', ref], root);
    if (r.code === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return undefined;
}

export interface CheckpointDiff {
  /** Unified diff text. */
  diff: string;
  /** Added + removed lines over all files. */
  changedLines: number;
  files: string[];
}

/**
 * What changed between two checkpoints (to = the latest one by default),
 * leaving out the given project-relative folders. Undefined when git fails.
 */
export async function diffBetween(root: string, from: string, to?: string, exclude: string[] = []): Promise<CheckpointDiff | undefined> {
  const end = to ?? (await checkpointTip(root));
  if (!end) return undefined;
  const spec = ['--', '.', ...exclude.map((d) => `:(exclude)${d}`)];
  const base = ['diff', '--no-color', '--no-ext-diff', '--relative', from, end];
  const numstat = await git([...base, '--numstat', ...spec], root);
  if (numstat.code !== 0) return undefined;
  let changedLines = 0;
  const files: string[] = [];
  for (const line of numstat.stdout.split('\n').filter(Boolean)) {
    const [added, removed, ...rest] = line.split('\t');
    changedLines += (Number(added) || 0) + (Number(removed) || 0);
    files.push(rest.join('\t'));
  }
  const diff = await git([...base, '-U5', ...spec], root);
  return { diff: diff.stdout, changedLines, files };
}

/** How to list checkpoints and bring a file back, for messages to the model and the user. */
export function restoreHint(mode: CheckpointMode): string {
  return mode === 'branch'
    ? 'List checkpoints with `git log --oneline -- <file>`; restore a file with `git restore --source=<commit> -- <file>`.'
    : `List checkpoints with \`git log --oneline ${CHECKPOINT_REF} -- <file>\`; restore a file with ` +
        '`git restore --source=<commit> -- <file>` (your own branch and staging area are not touched).';
}
