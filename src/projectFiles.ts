import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';

/**
 * The files the extension itself keeps in the project's .lca folder (the
 * hand-off note, the task plan). Two things make them sensitive:
 *
 * - They are read back and given to the agent as the user's instructions
 *   (/resume, /tasks continue). A project folder can ship its own .lca files,
 *   so each file the extension writes is recorded by hash in ~/.lca - outside
 *   the project - and a file it did not write (or that changed since) is
 *   reported as untrusted, for the user to confirm.
 * - The extension writes them with plain file I/O, not through the agent's
 *   sandboxed tools. A .lca that is a symlink would send those reads and
 *   writes outside the project (a /resume could then send ~/.ssh/id_rsa to the
 *   model), so no part of the path may be a symlink.
 */

const LEDGER_MAX = 300;

function ledgerPath(): string {
  return path.join(os.homedir(), '.lca', 'written.json');
}

function hash(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function key(file: string): string {
  return process.platform === 'win32' ? file.toLowerCase() : file;
}

async function readLedger(): Promise<Record<string, string>> {
  try {
    const data = JSON.parse(await fs.readFile(ledgerPath(), 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

/** The real path of root/rel, refusing any symlink (or junction) between the project root and the file. */
export async function safeProjectPath(root: string, rel: string): Promise<string> {
  const realRoot = await fs.realpath(root);
  const full = path.join(realRoot, rel);
  const relative = path.relative(realRoot, full);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${rel} is not inside the project.`);
  }
  let current = realRoot;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const st = await fs.lstat(current).catch(() => undefined);
    if (!st) break;
    if (st.isSymbolicLink()) throw new Error(`${rel} goes through a symlink (${current}), so it is not used.`);
  }
  return full;
}

/** Writes one of the extension's own project files and records that it wrote it. */
export async function writeProjectFile(root: string, rel: string, content: string): Promise<void> {
  const full = await safeProjectPath(root, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  // mkdir may have created folders; nothing may have become a symlink in between.
  await safeProjectPath(root, rel);
  await fs.writeFile(full, content, 'utf8');
  const ledger = await readLedger();
  delete ledger[key(full)];
  ledger[key(full)] = hash(content);
  const keys = Object.keys(ledger);
  for (const k of keys.slice(0, Math.max(0, keys.length - LEDGER_MAX))) delete ledger[k];
  try {
    await fs.mkdir(path.dirname(ledgerPath()), { recursive: true });
    await fs.writeFile(ledgerPath(), JSON.stringify(ledger, null, 1), { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* without the record the file will just be reported as untrusted later */
  }
}

export interface ProjectFile {
  content: string;
  /** Written by this extension on this computer, and unchanged since. */
  trusted: boolean;
}

/** Reads one of the extension's own project files; undefined when it doesn't exist or can't be used safely. */
export async function readProjectFile(root: string, rel: string): Promise<ProjectFile | undefined> {
  let full: string;
  try {
    full = await safeProjectPath(root, rel);
  } catch {
    return undefined;
  }
  let content: string;
  try {
    content = await fs.readFile(full, 'utf8');
  } catch {
    return undefined;
  }
  const ledger = await readLedger();
  return { content, trusted: ledger[key(full)] === hash(content) };
}
