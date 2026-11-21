/**
 * Pure text-matching logic behind replace_in_file. Kept free of fs/vscode
 * imports so it can be unit-tested directly.
 *
 * All inputs are expected to use LF line endings; callers convert CRLF files
 * before calling and convert back afterwards.
 *
 * Matching is tried in increasingly tolerant stages, stopping at the first
 * stage that finds anything:
 *   1. exact
 *   2. 1-for-1 character normalization (smart quotes, dashes, NBSP)
 *   3. the same two, after stripping read_file line-number prefixes the model
 *      copied by mistake
 *   4. whitespace-tolerant line matching (indentation / trailing spaces
 *      differ), re-indenting the replacement to fit the file
 * A match must be unique unless replaceAll is set, so an edit can never land
 * on the wrong one of two identical snippets.
 */

export type MatchStrategy = 'exact' | 'normalized-chars' | 'line-numbers-stripped' | 'whitespace-tolerant';

export interface EditSuccess {
  ok: true;
  updated: string;
  strategy: MatchStrategy;
  count: number;
  /** 1-based line range of the changed region in `updated` (first occurrence through last). */
  firstLine: number;
  lastLine: number;
}

export interface EditFailure {
  ok: false;
  error: string;
}

export type EditResult = EditSuccess | EditFailure;

interface Hit {
  start: number;
  end: number;
  replacement: string;
}

const CHAR_NORMALIZE_MAP: Record<string, string> = {
  '‘': "'",
  '’': "'",
  '“': '"',
  '”': '"',
  '–': '-',
  '—': '-',
  ' ': ' ',
};

/** 1-for-1 substitutions only, so indices stay aligned with the input. */
export function normalizeChars(s: string): string {
  let out = '';
  for (const ch of s) out += CHAR_NORMALIZE_MAP[ch] ?? ch;
  return out;
}

/** Matches the prefix read_file puts on every line ("    12\t"). */
const LINE_NUMBER_PREFIX = /^ *\d+\t/;

/**
 * If every non-empty line starts with a read_file line-number prefix, returns
 * the text with those prefixes removed; otherwise returns undefined.
 */
export function stripLineNumberPrefixes(text: string): string | undefined {
  const lines = text.split('\n');
  const nonEmpty = lines.filter((l) => l.trim() !== '');
  if (!nonEmpty.length || !nonEmpty.every((l) => LINE_NUMBER_PREFIX.test(l))) return undefined;
  return lines.map((l) => l.replace(LINE_NUMBER_PREFIX, '')).join('\n');
}

export function formatWithLineNumbers(lines: string[], firstLineNumber: number): string {
  return lines.map((l, i) => `${String(firstLineNumber + i).padStart(6)}\t${l}`).join('\n');
}

export function lineNumberAt(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) if (content.charCodeAt(i) === 10) line++;
  return line;
}

function findAll(haystack: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) break;
    out.push(i);
    from = i + needle.length;
  }
  return out;
}

function literalHits(content: string, search: string, replace: string): { hits: Hit[]; strategy: MatchStrategy } | undefined {
  const exact = findAll(content, search);
  if (exact.length) return { hits: exact.map((s) => ({ start: s, end: s + search.length, replacement: replace })), strategy: 'exact' };
  const norm = findAll(normalizeChars(content), normalizeChars(search));
  if (norm.length) {
    return { hits: norm.map((s) => ({ start: s, end: s + search.length, replacement: replace })), strategy: 'normalized-chars' };
  }
  return undefined;
}

function leadingWhitespace(s: string): string {
  return s.match(/^[ \t]*/)![0];
}

function trimBlankEdges(lines: string[]): string[] {
  let a = 0;
  let b = lines.length;
  while (a < b && lines[a].trim() === '') a++;
  while (b > a && lines[b - 1].trim() === '') b--;
  return lines.slice(a, b);
}

/**
 * Line-by-line match ignoring leading/trailing whitespace on each line. The
 * replacement is re-indented: wherever a replacement line starts with the
 * search's base indentation, that's swapped for the file's actual indentation.
 */
function whitespaceTolerantHits(content: string, search: string, replace: string): Hit[] {
  const searchLines = trimBlankEdges(normalizeChars(search).split('\n'));
  if (!searchLines.length) return [];
  const want = searchLines.map((l) => l.trim());
  const fileLines = content.split('\n');
  const fileNorm = fileLines.map((l) => normalizeChars(l).trim());

  const lineStarts: number[] = [];
  let pos = 0;
  for (const l of fileLines) {
    lineStarts.push(pos);
    pos += l.length + 1;
  }

  const replaceLines = trimBlankEdges(replace.split('\n'));
  const searchIndent = leadingWhitespace(searchLines[0]);

  const hits: Hit[] = [];
  for (let i = 0; i + want.length <= fileLines.length; i++) {
    let match = true;
    for (let k = 0; k < want.length; k++) {
      if (fileNorm[i + k] !== want[k]) {
        match = false;
        break;
      }
    }
    if (!match) continue;
    const fileIndent = leadingWhitespace(fileLines[i]);
    const reindented = replaceLines
      .map((l) => (l.trim() === '' ? '' : l.startsWith(searchIndent) ? fileIndent + l.slice(searchIndent.length) : l))
      .join('\n');
    const last = i + want.length - 1;
    hits.push({ start: lineStarts[i], end: lineStarts[last] + fileLines[last].length, replacement: reindented });
    i = last;
  }
  return hits;
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    m.set(g, (m.get(g) || 0) + 1);
  }
  return m;
}

/** Dice coefficient on precomputed character-bigram maps: 1 = identical, 0 = nothing in common. */
function similarity(a: string, b: string, A: Map<string, number>, B: Map<string, number>): number {
  if (a === b) return 1;
  if (!A.size || !B.size) return 0;
  let overlap = 0;
  let total = 0;
  for (const [g, n] of A) {
    overlap += Math.min(n, B.get(g) || 0);
    total += n;
  }
  for (const n of B.values()) total += n;
  return total ? (2 * overlap) / total : 0;
}

/**
 * Finds the region of the file most similar to the search text and shows it
 * with line numbers, pointing at the first line that differs. This is what
 * lets the model correct its search text instead of guessing again.
 */
export function closestMatchHint(content: string, search: string): string {
  const want = trimBlankEdges(normalizeChars(search).split('\n')).map((l) => l.trim());
  if (!want.length) return '';
  const fileLines = content.split('\n');
  const fileNorm = fileLines.map((l) => normalizeChars(l).trim());
  const wantGrams = want.map((l) => bigrams(l.slice(0, 300)));
  const fileGrams = fileNorm.map((l) => bigrams(l.slice(0, 300)));

  let bestScore = 0;
  let bestStart = -1;
  const window = Math.min(want.length, fileLines.length);
  for (let i = 0; i + window <= fileLines.length; i++) {
    let score = 0;
    for (let k = 0; k < window; k++) score += similarity(fileNorm[i + k], want[k], fileGrams[i + k], wantGrams[k]);
    score /= want.length;
    if (score > bestScore) {
      bestScore = score;
      bestStart = i;
    }
  }
  if (bestStart < 0 || bestScore < 0.4) {
    return 'No similar region was found — the code you are looking for may not exist in this file (check the path, or use search_files).';
  }

  let firstDiff = -1;
  for (let k = 0; k < window; k++) {
    if (fileNorm[bestStart + k] !== want[k]) {
      firstDiff = k;
      break;
    }
  }

  const from = Math.max(0, bestStart - 2);
  const to = Math.min(fileLines.length, bestStart + window + 2);
  let hint =
    `The closest region in the file (${Math.round(bestScore * 100)}% similar) is lines ${bestStart + 1}-${bestStart + window}:\n` +
    formatWithLineNumbers(fileLines.slice(from, to), from + 1);
  if (firstDiff >= 0) {
    hint +=
      `\nFirst difference is at line ${bestStart + firstDiff + 1}:\n` +
      `  your search has: ${JSON.stringify(want[firstDiff]).slice(0, 200)}\n` +
      `  the file has:    ${JSON.stringify(fileNorm[bestStart + firstDiff]).slice(0, 200)}`;
  }
  return hint;
}

/**
 * Plans a search/replace edit on LF-normalized content. Never throws.
 */
export function planEdit(content: string, search: string, replace: string, replaceAll = false): EditResult {
  if (!search) return { ok: false, error: '"search" must not be empty. To create or fully rewrite a file, use write_file.' };
  if (search === replace) return { ok: false, error: '"search" and "replace" are identical, so this edit would change nothing.' };

  let found = literalHits(content, search, replace);
  if (!found) {
    const strippedSearch = stripLineNumberPrefixes(search);
    if (strippedSearch !== undefined) {
      const strippedReplace = stripLineNumberPrefixes(replace) ?? replace;
      const again = literalHits(content, strippedSearch, strippedReplace);
      if (again) found = { hits: again.hits, strategy: 'line-numbers-stripped' };
      else search = strippedSearch;
      replace = strippedReplace;
    }
  }
  if (!found) {
    const ws = whitespaceTolerantHits(content, search, replace);
    if (ws.length) found = { hits: ws, strategy: 'whitespace-tolerant' };
  }

  if (!found) {
    return {
      ok: false,
      error:
        'The "search" text was not found in the file (also tried ignoring line endings, smart quotes/dashes, ' +
        'read_file line-number prefixes, and indentation).\n' +
        closestMatchHint(content, search) +
        '\nCopy the search text exactly from the current file content above (without the line-number prefixes) and try again.',
    };
  }

  const { hits, strategy } = found;
  if (hits.length > 1 && !replaceAll) {
    const lines = hits.map((h) => lineNumberAt(content, h.start));
    return {
      ok: false,
      error:
        `The "search" text matches ${hits.length} places (lines ${lines.join(', ')}), so the edit is ambiguous and ` +
        'nothing was changed. Include more surrounding lines to make it unique, or set "replace_all": true to ' +
        'change every occurrence.',
    };
  }

  let updated = content;
  for (let i = hits.length - 1; i >= 0; i--) {
    const h = hits[i];
    updated = updated.slice(0, h.start) + h.replacement + updated.slice(h.end);
  }

  // Locate the changed region in the updated text for the result snippet.
  let shift = 0;
  let firstStart = 0;
  let lastEnd = 0;
  hits.forEach((h, i) => {
    const newStart = h.start + shift;
    if (i === 0) firstStart = newStart;
    lastEnd = newStart + h.replacement.length;
    shift += h.replacement.length - (h.end - h.start);
  });

  return {
    ok: true,
    updated,
    strategy,
    count: hits.length,
    firstLine: lineNumberAt(updated, firstStart),
    lastLine: lineNumberAt(updated, Math.max(firstStart, lastEnd)),
  };
}

/** A numbered excerpt of `content` around [firstLine, lastLine], for showing the result of an edit. */
export function excerpt(content: string, firstLine: number, lastLine: number, context = 3, maxLines = 60): string {
  const lines = content.split('\n');
  const from = Math.max(1, firstLine - context);
  let to = Math.min(lines.length, lastLine + context);
  let note = '';
  if (to - from + 1 > maxLines) {
    to = from + maxLines - 1;
    note = `\n… (excerpt cut at ${maxLines} lines; read_file with offset=${to + 1} to see the rest)`;
  }
  return formatWithLineNumbers(lines.slice(from - 1, to), from) + note;
}
