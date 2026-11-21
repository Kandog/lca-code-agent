/**
 * Decides whether an execute_command call needs the user's approval.
 *
 * The rule: the user is asked before anything that changes THEIR files
 * outside the diff-reviewed edit tools. Everything else runs without asking:
 * looking at code (grep, sed -n, cat, git diff), the agent's own scratch
 * scripts and inline snippets, and running the project's programs and tests.
 * Every change is checkpointed in local git (gitBaseline.ts), and the files a
 * command changed are reported afterwards, so a test that clobbers a
 * settings file is visible and can be undone.
 *
 * This is a classifier for a tripwire, not a sandbox: risky commands
 * (network, destructive, credentials, system) are still caught separately by
 * riskHeuristics.ts and always go to the user.
 */

/** Resolves a path as written in a command and says whether the agent created that file in this chat. */
export type AgentFileCheck = (pathAsWritten: string) => boolean;

export interface InlineCode {
  /** File extension the code would have, e.g. "py" - used to pick the network patterns. */
  ext: string;
  code: string;
}

export interface CommandAnalysis {
  /** Only inspects: nothing runs, nothing is written. */
  readOnly: boolean;
  /** Why the user must approve this command; empty means it can run without asking. */
  approvalReasons: string[];
  /** Code the command runs inline (heredoc, -c / -e), to check like a script file. */
  inlineCode: InlineCode[];
  /** The command line without code heredocs (checked as code, via inlineCode); shell heredoc bodies are included. */
  shellText: string;
}

// Programs that only read or print.
const READ_ONLY_CMDS = new Set([
  'cat', 'type', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'findstr', 'wc', 'ls', 'dir',
  'stat', 'file', 'diff', 'cmp', 'comm', 'sort', 'uniq', 'tr', 'cut', 'nl', 'paste', 'column', 'fold', 'rev', 'tac',
  'echo', 'printf', 'pwd', 'cd', 'pushd', 'popd', 'true', 'false', 'exit', 'which', 'where', 'whoami', 'date',
  'basename', 'dirname', 'realpath', 'readlink', 'test', '[', 'od', 'xxd', 'hexdump', 'strings', 'md5sum', 'sha1sum',
  'sha256sum', 'tree', 'du', 'df', 'jq', 'sleep', 'set', 'export', 'uname', 'hostname', 'ver', 'mkdir', 'md',
  'get-content', 'gc', 'select-string', 'sls', 'get-childitem', 'gci', 'get-item', 'gi', 'test-path',
  'measure-object', 'select-object', 'format-table', 'format-list', 'out-string', 'write-output', 'write-host',
  'sort-object', 'get-location', 'resolve-path', 'get-command', 'get-filehash', 'compare-object',
]);

// Syntax checkers and linters that don't change files (formatters are handled below).
const CHECKER_CMDS = new Set(['pyflakes', 'flake8', 'pylint', 'mypy', 'pyright', 'pycodestyle', 'tsc', 'tabnanny']);

// Programs that run code: the project's own programs/tests, or the agent's scripts.
const INTERPRETERS: Record<string, string> = {
  python: 'py', python3: 'py', py: 'py', pythonw: 'py', node: 'js', deno: 'js', bun: 'js', ruby: 'rb', php: 'php',
};
const TEST_RUNNERS = new Set([
  'pytest', 'py.test', 'tox', 'nox', 'jest', 'vitest', 'mocha', 'make', 'cmake', 'ctest', 'mvn', 'gradle', 'gradlew',
  './gradlew', 'cargo', 'go', 'dotnet', 'swift', 'java', 'javac', 'gcc', 'g++', 'clang', 'cl',
]);
// npm/yarn/pnpm subcommands that run the project's own scripts.
const PKG_RUN_SUBCOMMANDS = new Set(['test', 't', 'run', 'run-script', 'start', 'build', 'exec']);

// Prefixes that just wrap the real command.
const WRAPPERS = new Set(['timeout', 'time', 'nice', 'env', 'command', 'nohup', 'xvfb-run', 'winpty']);

// Programs that change files; allowed without asking only when every path they touch is the agent's own file.
const FILE_CHANGING_CMDS = new Set([
  'rm', 'rmdir', 'del', 'erase', 'rd', 'mv', 'move', 'ren', 'rename', 'cp', 'copy', 'xcopy', 'robocopy', 'touch',
  'truncate', 'tee', 'patch', 'chmod', 'chown', 'ln', 'unzip', 'tar', 'set-content', 'add-content', 'out-file',
  'remove-item', 'ri', 'move-item', 'mi', 'copy-item', 'cpi', 'rename-item', 'rni', 'new-item', 'ni', 'clear-content',
]);

const GIT_READ_ONLY = new Set([
  'status', 'diff', 'log', 'show', 'blame', 'grep', 'ls-files', 'ls-tree', 'rev-parse', 'describe', 'shortlog',
  'cat-file', 'reflog', 'show-ref', 'rev-list', 'whatchanged', 'version', '--version',
]);

// Redirect targets that don't create a file.
const NULL_TARGETS = /^(\/dev\/null|nul|\$null|&\d|-)$/i;

interface Segment {
  words: string[];
  redirects: string[];
}

/** Reads one shell word starting at i (quotes removed). Returns the word and the index after it. */
function readWord(s: string, i: number): { word: string; next: number } {
  while (s[i] === ' ' || s[i] === '\t') i++;
  let word = '';
  while (i < s.length && !/[\s;&|<>]/.test(s[i])) {
    const c = s[i];
    if (c === "'" || c === '"') {
      const end = s.indexOf(c, i + 1);
      word += s.slice(i + 1, end < 0 ? s.length : end);
      i = end < 0 ? s.length : end + 1;
    } else {
      word += c;
      i++;
    }
  }
  return { word, next: i };
}

/**
 * Splits a command line into simple commands at ; && || | & and newlines,
 * each with its words (quotes removed) and the files its output is
 * redirected into. Close enough to POSIX shell and cmd.exe for classifying.
 */
export function parseSegments(cmd: string): Segment[] {
  const segs: Segment[] = [];
  let words: string[] = [];
  let redirects: string[] = [];
  let cur = '';
  let has = false;
  const pushWord = () => {
    if (has) words.push(cur);
    cur = '';
    has = false;
  };
  const endSeg = () => {
    pushWord();
    if (words.length || redirects.length) segs.push({ words, redirects });
    words = [];
    redirects = [];
  };

  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i];
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      cur += cmd.slice(i + 1, end < 0 ? cmd.length : end);
      has = true;
      i = end < 0 ? cmd.length : end + 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== '"') {
        if (cmd[j] === '\\' && (cmd[j + 1] === '"' || cmd[j + 1] === '\\')) j++;
        cur += cmd[j];
        j++;
      }
      has = true;
      i = j + 1;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      pushWord();
      i++;
    } else if (c === '\n' || c === ';') {
      endSeg();
      i++;
    } else if (c === '&' && cmd[i + 1] === '>') {
      // &> file / &>> file
      pushWord();
      i += cmd[i + 2] === '>' ? 3 : 2;
      const r = readWord(cmd, i);
      redirects.push(r.word);
      i = r.next;
    } else if (c === '&' || c === '|') {
      endSeg();
      i += cmd[i + 1] === c ? 2 : 1;
    } else if (c === '>') {
      // A file-descriptor number right before ">" (2>file) belongs to the redirect.
      if (has && /^\d$/.test(cur)) {
        cur = '';
        has = false;
      } else pushWord();
      i += cmd[i + 1] === '>' ? 2 : 1;
      if (cmd[i] === '&') {
        i++;
        while (/[\d-]/.test(cmd[i] ?? '')) i++;
        continue;
      }
      const r = readWord(cmd, i);
      redirects.push(r.word);
      i = r.next;
    } else if (c === '<') {
      // Input redirect: reads a file, nothing to record.
      pushWord();
      i++;
      while (cmd[i] === '<') i++;
      i = readWord(cmd, i).next;
    } else {
      cur += c;
      has = true;
      i++;
    }
  }
  endSeg();
  return segs;
}

/**
 * Pulls heredoc bodies out of the command (`python - <<'EOF' ... EOF`).
 * Returns the command without them, and each body with the line that fed it.
 */
function extractHeredocs(cmd: string): { rest: string; docs: { header: string; body: string }[] } {
  const lines = cmd.split('\n');
  const out: string[] = [];
  const docs: { header: string; body: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/);
    if (!m) {
      out.push(line);
      continue;
    }
    const delim = m[2];
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== delim) body.push(lines[j++]);
    out.push(line.replace(m[0], ''));
    docs.push({ header: line, body: body.join('\n') });
    i = j;
  }
  return { rest: out.join('\n'), docs };
}

/** Pulls `$( ... )` and backtick substitutions out, so each can be classified as a command of its own. */
function extractSubstitutions(cmd: string): { rest: string; inner: string[] } {
  const inner: string[] = [];
  let rest = '';
  let i = 0;
  while (i < cmd.length) {
    if (cmd[i] === '$' && cmd[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      while (j < cmd.length && depth > 0) {
        if (cmd[j] === '(') depth++;
        else if (cmd[j] === ')') depth--;
        j++;
      }
      inner.push(cmd.slice(i + 2, j - 1));
      rest += '__SUB__';
      i = j;
    } else if (cmd[i] === '`') {
      const end = cmd.indexOf('`', i + 1);
      inner.push(cmd.slice(i + 1, end < 0 ? cmd.length : end));
      rest += '__SUB__';
      i = end < 0 ? cmd.length : end + 1;
    } else {
      rest += cmd[i++];
    }
  }
  return { rest, inner };
}

function commandName(word: string): string {
  return word.replace(/\\/g, '/').split('/').pop()!.toLowerCase().replace(/\.exe$/, '');
}

function nonOptions(words: string[]): string[] {
  return words.filter((w) => !/^-/.test(w) && !/^\/[a-z?]$/i.test(w));
}

/** Drops leading VAR=value assignments and wrappers like `timeout 12`. */
function unwrap(words: string[]): string[] {
  let w = words;
  for (;;) {
    if (w.length && /^[A-Za-z_]\w*=/.test(w[0])) {
      w = w.slice(1);
      continue;
    }
    if (w.length && WRAPPERS.has(commandName(w[0]))) {
      w = w.slice(1);
      // timeout's duration and options
      while (w.length && (/^-/.test(w[0]) || /^\d+(\.\d+)?[smhd]?$/.test(w[0]))) w = w.slice(1);
      continue;
    }
    return w;
  }
}

// sed commands that write or execute: w/W (write file), e (run), and -i (in place).
function sedChangesFiles(args: string[]): boolean {
  if (args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) return true;
  return nonOptions(args).some((script) => /(^|[;{}\s\d$\/])[wWe](\s|$)/.test(script.replace(/\/(\\.|[^\/])*\//g, '')));
}

/** Python/JS source that writes or deletes files, or starts other programs. */
export function codeChangesFiles(ext: string, code: string, isAgentFile: AgentFileCheck): string[] {
  const reasons: string[] = [];
  if (ext === 'py') {
    for (const m of code.matchAll(/\bopen\s*\(\s*([^,()]+?)\s*,\s*(?:mode\s*=\s*)?[rRbBtT]*['"][^'"]*[waxWAX+]/g)) {
      const lit = m[1].match(/^[rRbBuUfF]*(['"])(.*)\1$/);
      if (!lit || !isAgentFile(lit[2])) reasons.push(`the code writes to ${lit ? lit[2] : m[1]}`);
    }
    for (const m of code.matchAll(/Path\(\s*(['"])([^'"]+)\1\s*\)\.(write_text|write_bytes|unlink|rename|replace)\s*\(/g)) {
      if (!isAgentFile(m[2])) reasons.push(`the code changes ${m[2]}`);
    }
    if (/\.(write_text|write_bytes)\s*\(/.test(code) && !/Path\(\s*['"][^'"]+['"]\s*\)\.write_(text|bytes)/.test(code)) {
      reasons.push('the code writes files (write_text/write_bytes)');
    }
    const fsOp = code.match(/\b(os\.(remove|unlink|rename|replace|rmdir|removedirs|truncate)|shutil\.(rmtree|move|copy\w*))\s*\(/);
    if (fsOp) reasons.push(`the code changes files (${fsOp[1]})`);
    const proc = code.match(/\bsubprocess\.\w+|\bos\.(system|popen|exec\w*)\s*\(/);
    if (proc) reasons.push(`the code starts other programs (${proc[0].replace(/\s*\($/, '')})`);
  } else if (ext === 'js') {
    const fsOp = code.match(/\bfs(?:\.promises)?\.(writeFile|appendFile|unlink|rm|rmdir|rename|copyFile|truncate|cp)(Sync)?\s*\(/);
    if (fsOp) reasons.push(`the code changes files (${fsOp[0].replace(/\s*\($/, '')})`);
    if (/child_process|\bexecSync\s*\(|\bspawnSync\s*\(/.test(code)) reasons.push('the code starts other programs (child_process)');
  }
  return [...new Set(reasons)];
}

interface Acc {
  readOnly: boolean;
  reasons: string[];
  inline: InlineCode[];
  /** Heredoc bodies fed to a shell: more command text. */
  shellBodies: string[];
}

function analyzeInto(command: string, isAgentFile: AgentFileCheck, acc: Acc, depth: number): void {
  if (depth > 4) {
    acc.readOnly = false;
    acc.reasons.push('the command is nested too deeply to check');
    return;
  }
  const { rest: noDocs, docs } = extractHeredocs(command);
  for (const d of docs) {
    const head = parseSegments(d.header.replace(/<<-?\s*(['"]?)[A-Za-z_][\w-]*\1/, ''));
    // The program the body is fed to: `python - <<EOF`, or `cat <<EOF | python -`.
    const name =
      head
        .map((s) => unwrap(s.words))
        .filter((w) => w.length)
        .map((w) => commandName(w[0]))
        .find((n) => INTERPRETERS[n] || /^(ba|z)?sh$/.test(n)) ?? '';
    if (INTERPRETERS[name]) {
      acc.inline.push({ ext: INTERPRETERS[name], code: d.body });
      acc.reasons.push(...codeChangesFiles(INTERPRETERS[name], d.body, isAgentFile));
      acc.readOnly = false;
    } else if (name) {
      acc.shellBodies.push(d.body);
      analyzeInto(d.body, isAgentFile, acc, depth + 1);
    }
    // Anything else (cat <<EOF > file) is just text; the redirect decides.
  }

  const { rest, inner } = extractSubstitutions(noDocs);
  for (const sub of inner) analyzeInto(sub, isAgentFile, acc, depth + 1);

  for (const seg of parseSegments(rest)) {
    for (const target of seg.redirects) {
      if (!target || NULL_TARGETS.test(target)) continue;
      acc.readOnly = false;
      if (!isAgentFile(target)) acc.reasons.push(`output is redirected into ${target}`);
    }
    analyzeSegment(unwrap(seg.words), isAgentFile, acc, depth);
  }
}

function analyzeSegment(words: string[], isAgentFile: AgentFileCheck, acc: Acc, depth: number): void {
  if (!words.length || words[0] === '__SUB__') return;
  const name = commandName(words[0]);
  const args = words.slice(1);
  const notReadOnly = () => {
    acc.readOnly = false;
  };

  if (READ_ONLY_CMDS.has(name) || CHECKER_CMDS.has(name)) return;

  if (name === 'sed') {
    if (sedChangesFiles(args)) {
      const files = nonOptions(args).slice(1);
      notReadOnly();
      if (!files.length || !files.every(isAgentFile)) acc.reasons.push(`sed edits ${files.join(', ') || 'files'} in place`);
    }
    return;
  }
  if (name === 'awk' || name === 'gawk') {
    if (args.some((a) => /\bsystem\s*\(|>|\|\s*"|getline/.test(a))) {
      notReadOnly();
      acc.reasons.push('the awk program writes files or runs commands');
    }
    return;
  }
  if (name === 'find') {
    const action = args.find((a) => /^-(exec|execdir|ok|okdir|delete|fprint\w*|fls)$/.test(a));
    if (action) {
      notReadOnly();
      acc.reasons.push(`find ${action} changes files or runs commands`);
    }
    return;
  }
  if (name === 'xargs') {
    const rest = args.filter((a, i) => !(/^-/.test(a) || (i > 0 && /^-[nIPLsd]$/.test(args[i - 1]))));
    analyzeSegment(rest, isAgentFile, acc, depth);
    return;
  }
  if (name === 'git') {
    const sub = args.find((a) => !/^-/.test(a)) ?? '';
    if (GIT_READ_ONLY.has(sub)) return;
    if (sub === 'branch' && args.every((a) => a === 'branch' || /^(-a|-v|-vv|-r|-l|--list|--all|--show-current)$/.test(a))) return;
    if (sub === 'stash' && args.includes('list')) return;
    notReadOnly();
    acc.reasons.push(`git ${sub || ''} changes the working tree or history`.replace(/\s+/g, ' '));
    return;
  }
  if (/^(ba|z|da)?sh$/.test(name)) {
    // `bash -c '...'`, and the combined forms models often use: `bash -lc`, `sh -ec`, `bash -l -c`.
    const ci = args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
    const optsOnly = ci >= 0 && args.slice(0, ci).every((a) => /^-[a-z]+$/i.test(a) || a === '--login');
    if (optsOnly && args[ci + 1]) {
      analyzeInto(args[ci + 1], isAgentFile, acc, depth + 1);
      return;
    }
  }
  if (name === 'cmd' && /^\/[ck]$/i.test(args[0] ?? '')) {
    analyzeInto(args.slice(1).join(' '), isAgentFile, acc, depth + 1);
    return;
  }
  if (name === 'powershell' || name === 'pwsh') {
    const i = args.findIndex((a) => /^-(c|command)$/i.test(a));
    notReadOnly();
    if (i >= 0 && args[i + 1]) analyzeInto(args.slice(i + 1).join(' '), isAgentFile, acc, depth + 1);
    return;
  }

  if (FILE_CHANGING_CMDS.has(name)) {
    notReadOnly();
    const paths = nonOptions(args);
    if (!paths.length || !paths.every(isAgentFile)) acc.reasons.push(`${name} changes ${paths.join(', ') || 'files'}`);
    return;
  }
  if (name === 'perl' && args.some((a) => /^-\w*i/.test(a))) {
    notReadOnly();
    acc.reasons.push('perl -i edits files in place');
    return;
  }

  // Formatters rewrite the project's files unless told only to check.
  if (name === 'black' || name === 'isort' || name === 'autopep8' || name === 'yapf') {
    const checkOnly = args.some((a) => /^--(check|diff)$/.test(a));
    if (!checkOnly && (name === 'black' || name === 'isort' || args.some((a) => /^(-i|--in-place)$/.test(a)))) {
      notReadOnly();
      acc.reasons.push(`${name} reformats files`);
    }
    return;
  }
  if (name === 'ruff') {
    if (args[0] === 'format' && !args.includes('--check') && !args.includes('--diff')) {
      notReadOnly();
      acc.reasons.push('ruff format reformats files');
    } else if (args.includes('--fix')) {
      notReadOnly();
      acc.reasons.push('ruff --fix edits files');
    }
    return;
  }
  if (name === 'prettier' || name === 'eslint') {
    if (args.some((a) => /^(--write|-w|--fix)$/.test(a))) {
      notReadOnly();
      acc.reasons.push(`${name} ${args.find((a) => /^(--write|-w|--fix)$/.test(a))} edits files`);
    }
    return;
  }

  const lang = INTERPRETERS[name];
  if (lang) {
    // python -m py_compile / -m pyflakes ... only check.
    const mod = args[args.indexOf('-m') + 1];
    if (args.includes('-m') && /^(py_compile|compileall|pyflakes|flake8|pylint|mypy|tabnanny|pycodestyle)$/.test(mod ?? '')) return;
    notReadOnly();
    const flag = args.findIndex((a) => a === '-c' || a === '-e' || a === '--eval');
    if (flag >= 0 && args[flag + 1] !== undefined) {
      acc.inline.push({ ext: lang, code: args[flag + 1] });
      acc.reasons.push(...codeChangesFiles(lang, args[flag + 1], isAgentFile));
    }
    return; // running a script file: its content is checked by the caller
  }
  if (TEST_RUNNERS.has(name)) {
    notReadOnly();
    return;
  }
  if ((name === 'npm' || name === 'yarn' || name === 'pnpm') && PKG_RUN_SUBCOMMANDS.has(args[0] ?? '')) {
    notReadOnly();
    return;
  }

  notReadOnly();
  acc.reasons.push(`${name} is not a command the extension recognizes as safe`);
}

export function analyzeCommand(command: string, isAgentFile: AgentFileCheck): CommandAnalysis {
  const acc: Acc = { readOnly: true, reasons: [], inline: [], shellBodies: [] };
  analyzeInto(command || '', isAgentFile, acc, 0);
  return {
    readOnly: acc.readOnly,
    approvalReasons: [...new Set(acc.reasons)],
    inlineCode: acc.inline,
    shellText: [extractHeredocs(command || '').rest, ...acc.shellBodies].join('\n'),
  };
}
