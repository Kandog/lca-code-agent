import * as fs from 'fs/promises';
import { createReadStream } from 'fs';
import * as path from 'path';
import { exec } from 'child_process';
import { resolveSafePathReal, getWorkspaceRoot, getWorkspaceRootReal } from './pathGuard';
import { commandEnv, detectShell } from './platform';
import { planEdit, excerpt, formatWithLineNumbers, EditSuccess } from './editMatcher';
import { FileStateTracker } from './fileState';
import { snapshotErrors, newErrorsReport, ErrorSnapshot } from './diagnostics';
import type { ImageAttachment } from './types';

export interface ToolResult {
  ok: boolean;
  output: string;
  /** Pictures for the model (inspect_pdf's pages), sent only when it takes images. */
  images?: ImageAttachment[];
}

const DEFAULT_IGNORE = new Set(['node_modules', '.git', 'out', 'dist', '.vscode-test', '.venv', '__pycache__']);
const MAX_FILE_BYTES = 2_000_000;
const MAX_LIST_DEPTH = 8;

export async function listFiles(relDir: string = '.', recursive = false): Promise<ToolResult> {
  try {
    const dir = await resolveSafePathReal(relDir);
    const root = await getWorkspaceRootReal();
    const results: string[] = [];

    async function walk(current: string, depth: number) {
      const entries = await fs.readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        if (DEFAULT_IGNORE.has(entry.name)) continue;
        const full = path.join(current, entry.name);
        const rel = path.relative(root, full) || entry.name;
        results.push(entry.isDirectory() ? rel + '/' : rel);
        if (recursive && entry.isDirectory() && depth < MAX_LIST_DEPTH) {
          await walk(full, depth + 1);
        }
      }
    }

    await walk(dir, 0);
    return { ok: true, output: results.sort().join('\n') || '(empty directory)' };
  } catch (err: any) {
    return { ok: false, output: `Error: ${err.message}` };
  }
}

const DEFAULT_READ_LIMIT = 2000;
const MAX_LINE_CHARS = 2000;

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** read_file's answer for a binary file; a PDF has its own tool. */
function binaryFileMessage(relPath: string, size: string): string {
  if (/\.pdf$/i.test(relPath)) {
    return (
      `Error: ${relPath} is a PDF (${size}), which can't be shown as text. Use inspect_pdf to get its text, ` +
      'fonts, boxes, lines and images with exact positions.'
    );
  }
  return `Error: ${relPath} looks like a binary file (${size}), so it can't be shown as text. Inspect it with a script via execute_command instead.`;
}

/** Normalizes CRLF to LF so search/replace isn't defeated by line-ending differences (common on Windows). */
function toLF(s: string): string {
  return s.replace(/\r\n/g, '\n');
}

/**
 * Streams a file line by line without loading it into memory, for files too
 * big to read whole. A line longer than `maxPiece` chars (e.g. minified HTML,
 * where one line can be the whole file) is delivered in consecutive pieces
 * that share its line number, `continued` set on all but the first.
 * `onPiece` returns false to stop early.
 */
async function scanLines(
  absPath: string,
  maxPiece: number,
  onPiece: (text: string, lineNo: number, continued: boolean) => boolean | void
): Promise<void> {
  const stream = createReadStream(absPath, { encoding: 'utf8', highWaterMark: 1 << 20 });
  let lineNo = 1;
  let current = '';
  let continued = false;
  const emit = (text: string): boolean => onPiece(text.endsWith('\r') ? text.slice(0, -1) : text, lineNo, continued) !== false;
  try {
    for await (const chunk of stream as AsyncIterable<string>) {
      let start = 0;
      for (let nl = chunk.indexOf('\n'); nl !== -1; nl = chunk.indexOf('\n', start)) {
        current += chunk.slice(start, nl);
        start = nl + 1;
        if (!emit(current)) return;
        lineNo++;
        current = '';
        continued = false;
      }
      current += chunk.slice(start);
      while (current.length > maxPiece) {
        if (!emit(current.slice(0, maxPiece))) return;
        current = current.slice(maxPiece);
        continued = true;
      }
    }
    if (current || continued) emit(current);
  } finally {
    stream.destroy();
  }
}

async function readHead(absPath: string, bytes: number): Promise<Buffer> {
  const handle = await fs.open(absPath, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

const LARGE_READ_DEFAULT_LIMIT = 500;
const LARGE_READ_MAX_CHARS = 100_000;

/**
 * read_file for files over MAX_FILE_BYTES: streams just the requested window
 * of lines rather than refusing. Read-only — it isn't recorded for editing,
 * since the edit tools work on whole files.
 */
async function readLargeFileWindow(filePath: string, relPath: string, size: number, offset?: number, limit?: number): Promise<ToolResult> {
  const sizeMb = (size / 1_000_000).toFixed(1);
  if (looksBinary(await readHead(filePath, 8000))) {
    return {
      ok: false,
      output: binaryFileMessage(relPath, `${sizeMb} MB`),
    };
  }
  const first = Math.max(1, Math.floor(Number(offset) || 1));
  const count = Math.max(1, Math.floor(Number(limit) || LARGE_READ_DEFAULT_LIMIT));
  const shown: string[] = [];
  let chars = 0;
  let last = first - 1;
  let hitCharCap = false;
  let reachedEnd = true;
  let lineCount = 0;
  await scanLines(filePath, MAX_LINE_CHARS, (text, lineNo, continued) => {
    lineCount = lineNo;
    if (continued || lineNo < first) return;
    if (lineNo >= first + count || chars >= LARGE_READ_MAX_CHARS) {
      hitCharCap = lineNo < first + count;
      reachedEnd = false;
      return false;
    }
    const line = text.length >= MAX_LINE_CHARS ? text + ' …(line truncated)' : text;
    shown.push(line);
    chars += line.length;
    last = lineNo;
  });
  if (!shown.length) {
    return { ok: false, output: `Error: offset ${first} is past the end of ${relPath}, which has ${lineCount} lines.` };
  }
  let output = formatWithLineNumbers(shown, first);
  output +=
    `\n[${relPath} is large (${sizeMb} MB), so only part of it is shown: lines ${first}-${last}` +
    (reachedEnd ? ` of ${lineCount}.` : hitCharCap ? ` (stopped at ~${LARGE_READ_MAX_CHARS} characters).` : '.') +
    (reachedEnd ? '' : ` Call read_file with offset=${last + 1} for more, or use search_files with this file as the path to jump to what you need.`) +
    ` Files over ${MAX_FILE_BYTES / 1_000_000} MB are read-only: the edit tools can't change them; use a script via execute_command for that.]`;
  return { ok: true, output };
}

async function fileExists(absPath: string): Promise<boolean> {
  try {
    return (await fs.stat(absPath)).isFile();
  } catch {
    return false;
  }
}

/**
 * Reads a file with line numbers ("    12\t...") so the model can refer to
 * exact locations, optionally a window of it (offset = 1-based first line).
 * Records the read in the tracker so a later edit is allowed.
 */
export async function readFile(
  relPath: string,
  tracker: FileStateTracker,
  offset?: number,
  limit?: number
): Promise<ToolResult> {
  try {
    const filePath = await resolveSafePathReal(relPath);
    const stat = await fs.stat(filePath);
    if (stat.isDirectory()) {
      return { ok: false, output: `Error: "${relPath}" is a directory, not a file. Use list_files instead.` };
    }
    if (stat.size > MAX_FILE_BYTES) {
      return await readLargeFileWindow(filePath, relPath, stat.size, offset, limit);
    }
    const buf = await fs.readFile(filePath);
    if (looksBinary(buf)) {
      return {
        ok: false,
        output: binaryFileMessage(relPath, `${stat.size} bytes`),
      };
    }
    await tracker.record(filePath);

    const content = toLF(buf.toString('utf8'));
    if (content === '') return { ok: true, output: `(${relPath} is empty)` };
    const lines = (content.endsWith('\n') ? content.slice(0, -1) : content).split('\n');
    const total = lines.length;
    const first = Math.max(1, Math.floor(Number(offset) || 1));
    const count = Math.max(1, Math.floor(Number(limit) || DEFAULT_READ_LIMIT));
    if (first > total) {
      return { ok: false, output: `Error: offset ${first} is past the end of ${relPath}, which has ${total} lines.` };
    }
    const last = Math.min(total, first + count - 1);
    const shown = lines
      .slice(first - 1, last)
      .map((l) => (l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) + ' …(line truncated)' : l));

    let output = formatWithLineNumbers(shown, first);
    if (first > 1 || last < total) {
      output +=
        `\n[Showing lines ${first}-${last} of ${total}.` +
        (last < total ? ` Call read_file with offset=${last + 1} to read more.]` : ']');
    }
    return { ok: true, output };
  } catch (err: any) {
    return { ok: false, output: `Error: ${err.message}` };
  }
}

/** Reads a file's current content for diff-preview purposes; returns null if it doesn't exist or can't be read. */
export async function peekFile(relPath: string): Promise<string | null> {
  try {
    const filePath = await resolveSafePathReal(relPath);
    const stat = await fs.stat(filePath);
    if (stat.isDirectory() || stat.size > MAX_FILE_BYTES) return null;
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

export interface ReplacePreview {
  ok: boolean;
  original?: string;
  updated?: string;
  error?: string;
}

interface PlannedReplace {
  filePath: string;
  raw: string;
  /** Final file content, in the file's own line-ending convention. */
  updated: string;
  plan: EditSuccess;
}

async function planReplace(
  relPath: string,
  search: string,
  replace: string,
  replaceAll: boolean
): Promise<{ ok: true; value: PlannedReplace } | { ok: false; error: string }> {
  const filePath = await resolveSafePathReal(relPath);
  if (!(await fileExists(filePath))) {
    return { ok: false, error: `${relPath} does not exist. Use write_file to create a new file.` };
  }
  const raw = await fs.readFile(filePath, 'utf8');
  const usesCRLF = raw.includes('\r\n');
  const plan = planEdit(toLF(raw), toLF(search || ''), toLF(replace ?? ''), replaceAll);
  if (!plan.ok) return { ok: false, error: `${relPath}: ${plan.error}` };
  const updated = usesCRLF ? plan.updated.replace(/\n/g, '\r\n') : plan.updated;
  return { ok: true, value: { filePath, raw, updated, plan } };
}

/** Computes what replace_in_file WOULD produce, without writing anything — used to render the diff for approval. */
export async function previewReplaceInFile(
  relPath: string,
  search: string,
  replace: string,
  replaceAll = false
): Promise<ReplacePreview> {
  try {
    const r = await planReplace(relPath, search, replace, replaceAll);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, original: r.value.raw, updated: r.value.updated };
  } catch (err: any) {
    return { ok: false, error: err.message };
  }
}

/**
 * Checks, before asking the user to approve anything, whether an edit can go
 * ahead at all — so a doomed edit fails fast with a useful message instead
 * of first showing the user an approval prompt for it.
 */
export async function precheckEdit(name: string, args: any, tracker: FileStateTracker): Promise<string | undefined> {
  try {
    if (!args?.path) return 'Error: "path" is required.';
    const filePath = await resolveSafePathReal(args.path);
    if (name === 'write_file' && !(await fileExists(filePath))) return undefined;
    const stale = await tracker.checkBeforeEdit(filePath, args.path);
    if (stale) return `Error: ${stale}`;
    if (name === 'replace_in_file') {
      const r = await planReplace(args.path, args.search, args.replace, !!args.replace_all);
      if (!r.ok) return `Error: ${r.error}`;
    }
    return undefined;
  } catch (err: any) {
    return `Error: ${err.message}`;
  }
}

export async function writeFile(relPath: string, content: string, tracker: FileStateTracker): Promise<ToolResult> {
  try {
    const filePath = await resolveSafePathReal(relPath);
    const existed = await fileExists(filePath);
    const before: ErrorSnapshot = existed ? snapshotErrors(filePath) : new Map();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content ?? '', 'utf8');
    await tracker.record(filePath);
    if (!existed) tracker.markCreated(filePath);
    const lineCount = (content ?? '').split('\n').length;
    const problems = await newErrorsReport(filePath, before);
    return { ok: true, output: `${existed ? 'Overwrote' : 'Created'} ${relPath} (${lineCount} lines).${problems}` };
  } catch (err: any) {
    return { ok: false, output: `Error: ${err.message}` };
  }
}

/**
 * Replaces one unique block of text (or every occurrence, with replaceAll).
 * Returns a numbered excerpt of the changed region so the model sees the
 * file's real new state, plus any new VS Code errors in the file.
 */
export async function replaceInFile(
  relPath: string,
  search: string,
  replace: string,
  replaceAll: boolean,
  tracker: FileStateTracker
): Promise<ToolResult> {
  try {
    const filePath = await resolveSafePathReal(relPath);
    const stale = await tracker.checkBeforeEdit(filePath, relPath);
    if (stale) return { ok: false, output: `Error: ${stale}` };

    const r = await planReplace(relPath, search, replace, replaceAll);
    if (!r.ok) return { ok: false, output: `Error: ${r.error}` };
    const { updated, plan } = r.value;

    const before = snapshotErrors(filePath);
    await fs.writeFile(filePath, updated, 'utf8');
    await tracker.record(filePath);

    const how =
      plan.strategy === 'exact'
        ? ''
        : plan.strategy === 'whitespace-tolerant'
          ? ' (matched ignoring indentation differences; the replacement was re-indented to fit)'
          : plan.strategy === 'line-numbers-stripped'
            ? ' (your search text included read_file line-number prefixes; they were ignored)'
            : ' (matched after normalizing quotes/dashes)';
    const what = plan.count > 1 ? `${plan.count} occurrences` : `lines ${plan.firstLine}-${plan.lastLine}`;
    const problems = await newErrorsReport(filePath, before);
    return {
      ok: true,
      output:
        `Edited ${relPath}: ${what}${how}. Current content of that region:\n` +
        excerpt(plan.updated, plan.firstLine, plan.lastLine) +
        problems,
    };
  } catch (err: any) {
    return { ok: false, output: `Error: ${err.message}` };
  }
}

export async function deleteFile(relPath: string): Promise<ToolResult> {
  try {
    const filePath = await resolveSafePathReal(relPath);
    const root = await getWorkspaceRootReal();
    if (path.normalize(filePath) === root) {
      return { ok: false, output: 'Error: refusing to delete the project root itself.' };
    }
    const stat = await fs.stat(filePath);
    if (stat.isDirectory()) {
      await fs.rm(filePath, { recursive: true, force: true });
    } else {
      await fs.unlink(filePath);
    }
    return { ok: true, output: `Deleted ${relPath}` };
  } catch (err: any) {
    return { ok: false, output: `Error: ${err.message}` };
  }
}

/** Converts a simple glob (*, **, ?, {a,b}) to a case-insensitive RegExp over forward-slash paths. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') re += '(?:';
    else if (c === '}') re += ')';
    else if (c === ',') re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

const MAX_SEARCH_FILE_BYTES = 1_000_000;
// Very long lines in a huge file are searched in pieces of this size; a match straddling two pieces can be missed.
const MAX_SEARCH_PIECE_CHARS = 1_000_000;

/**
 * Searches file contents under the project (like grep -rn), so the model can
 * find definitions and every usage instead of guessing or reading whole files.
 */
export async function searchFiles(
  pattern: string,
  relDir = '.',
  glob?: string,
  ignoreCase = false,
  maxResults = 100
): Promise<ToolResult> {
  try {
    if (!pattern) return { ok: false, output: 'Error: "pattern" is required.' };
    let regex: RegExp;
    let note = '';
    try {
      regex = new RegExp(pattern, ignoreCase ? 'i' : '');
    } catch {
      regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), ignoreCase ? 'i' : '');
      note = '(pattern was not a valid regular expression, so it was searched as plain text)\n';
    }
    const normGlob = glob ? glob.replace(/\\/g, '/') : undefined;
    const globRe = normGlob ? globToRegExp(normGlob) : undefined;
    const globOnName = !!normGlob && !normGlob.includes('/');
    const limit = Math.min(Math.max(1, Math.floor(Number(maxResults) || 100)), 500);

    const target = await resolveSafePathReal(relDir);
    const root = await getWorkspaceRootReal();
    const results: string[] = [];
    const skippedLarge: string[] = [];
    let filesScanned = 0;
    let truncated = false;

    // Reports a matching line; long lines (e.g. minified HTML) are shown as a window around the match.
    const addMatch = (rel: string, lineNo: number, line: string): boolean => {
      let text = line;
      if (line.length > 300) {
        const at = Math.max(0, (line.search(regex) || 0) - 100);
        text = (at > 0 ? '… ' : '') + line.slice(at, at + 300) + ' …';
      }
      results.push(`${rel}:${lineNo}: ${text}`);
      if (results.length >= limit) truncated = true;
      return !truncated;
    };

    // `explicit`: the user/model pointed search_files at this one file, so search it even if it's huge.
    const scanFile = async (full: string, name: string, explicit = false) => {
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (globRe && !globRe.test(globOnName ? name : rel)) return;
      let size: number;
      try {
        size = (await fs.stat(full)).size;
      } catch {
        return;
      }
      if (size > MAX_SEARCH_FILE_BYTES) {
        if (!explicit) {
          skippedLarge.push(`${rel} (${(size / 1_000_000).toFixed(1)} MB)`);
          return;
        }
        try {
          if (looksBinary(await readHead(full, 8000))) return;
          filesScanned++;
          await scanLines(full, MAX_SEARCH_PIECE_CHARS, (piece, lineNo) => !regex.test(piece) || addMatch(rel, lineNo, piece));
        } catch {
          // unreadable: treat as no matches
        }
        return;
      }
      let buf: Buffer;
      try {
        buf = await fs.readFile(full);
      } catch {
        return;
      }
      if (looksBinary(buf)) return;
      filesScanned++;
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i]) && !addMatch(rel, i + 1, lines[i])) return;
      }
    };

    const walk = async (current: string, depth: number): Promise<void> => {
      if (truncated || depth > MAX_LIST_DEPTH + 4) return;
      let entries;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (truncated) return;
        if (DEFAULT_IGNORE.has(entry.name)) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (entry.name.startsWith('.') && entry.name !== '.github') continue;
          await walk(full, depth + 1);
        } else if (entry.isFile()) {
          await scanFile(full, entry.name);
        }
      }
    };

    if ((await fs.stat(target)).isFile()) await scanFile(target, path.basename(target), true);
    else await walk(target, 0);

    const skippedNote = skippedLarge.length
      ? `\n[Skipped ${skippedLarge.length} large file(s) over ${MAX_SEARCH_FILE_BYTES / 1_000_000} MB: ` +
        `${skippedLarge.slice(0, 10).join(', ')}${skippedLarge.length > 10 ? ', …' : ''}. ` +
        'To search one, pass its path as "path".]'
      : '';
    if (!results.length) {
      return { ok: true, output: `${note}No matches for /${pattern}/ in ${filesScanned} files searched.${skippedNote}` };
    }
    const tail = truncated ? `\n[Stopped at ${limit} matches; narrow the pattern, path, or glob to see others.]` : '';
    return { ok: true, output: note + results.join('\n') + tail + skippedNote };
  } catch (err: any) {
    return { ok: false, output: `Error: ${err.message}` };
  }
}

const MAX_COMMAND_OUTPUT_CHARS = 30_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
export const MAX_COMMAND_TIMEOUT_MS = 600_000;

// A single output line longer than this (grep/cat on minified JS or HTML) is cut down: one such line can
// otherwise fill the whole output budget with noise and hide everything else.
const MAX_COMMAND_LINE_CHARS = 1_000;

export function clipLongLines(text: string): string {
  let clipped = 0;
  const out = text
    .split('\n')
    .map((line) => {
      if (line.length <= MAX_COMMAND_LINE_CHARS) return line;
      clipped++;
      return `${line.slice(0, MAX_COMMAND_LINE_CHARS)} …[line cut: ${line.length - MAX_COMMAND_LINE_CHARS} more characters]`;
    })
    .join('\n');
  return clipped
    ? `${out}\n[Note from the extension: ${clipped} very long line(s) were cut (likely minified code). To find something ` +
        'inside such a file, use search_files with that file as "path": it shows a short window around each match.]'
    : out;
}

/** Keeps the start and (larger) end of long output — errors and summaries are usually at the end. */
function clipOutput(raw: string): string {
  const text = clipLongLines(raw);
  if (text.length <= MAX_COMMAND_OUTPUT_CHARS) return text;
  const head = text.slice(0, 8_000);
  const tail = text.slice(-20_000);
  return `${head}\n\n… [${text.length - head.length - tail.length} characters of output omitted] …\n\n${tail}`;
}

/**
 * Runs a shell command with cwd pinned to the project root. This does not
 * itself grant network access from the extension, but a command like `curl`
 * or `npm install` invoked here can still reach the network the same way it
 * would from any terminal on this machine — that's outside what path
 * sandboxing can constrain. Off by default confirmation (autoApprove=false)
 * exists specifically so the user sees and approves each command.
 */
export function executeCommand(command: string, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<ToolResult> {
  const root = getWorkspaceRoot();
  const { shellPath } = detectShell();
  const timeout = Math.min(Math.max(1_000, Number(timeoutMs) || DEFAULT_COMMAND_TIMEOUT_MS), MAX_COMMAND_TIMEOUT_MS);
  return new Promise((resolve) => {
    exec(command, { cwd: root, env: commandEnv(root), timeout, maxBuffer: 20 * 1024 * 1024, shell: shellPath }, (error, stdout, stderr) => {
      const combined = clipOutput([stdout, stderr].filter((s) => s && s.trim()).join('\n').trim());
      if (error) {
        const reason = (error as any).killed
          ? `Timed out after ${timeout / 1000}s and was stopped. If it legitimately needs longer, pass a larger "timeout_ms" (max ${MAX_COMMAND_TIMEOUT_MS}).`
          : `Exit code ${(error as any).code ?? 'unknown'}.`;
        resolve({ ok: false, output: `${combined}\nError: ${reason}`.trim() });
      } else {
        resolve({ ok: true, output: combined || '(command succeeded with no output)' });
      }
    });
  });
}
