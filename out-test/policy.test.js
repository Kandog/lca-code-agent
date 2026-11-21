"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// src/test/policy.test.ts
var import_node_test = require("node:test");
var assert = __toESM(require("node:assert/strict"));
var fs2 = __toESM(require("fs"));
var os2 = __toESM(require("os"));
var path2 = __toESM(require("path"));
var import_child_process2 = require("child_process");

// src/commandPolicy.ts
var READ_ONLY_CMDS = /* @__PURE__ */ new Set([
  "cat",
  "type",
  "head",
  "tail",
  "less",
  "more",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "findstr",
  "wc",
  "ls",
  "dir",
  "stat",
  "file",
  "diff",
  "cmp",
  "comm",
  "sort",
  "uniq",
  "tr",
  "cut",
  "nl",
  "paste",
  "column",
  "fold",
  "rev",
  "tac",
  "echo",
  "printf",
  "pwd",
  "cd",
  "pushd",
  "popd",
  "true",
  "false",
  "exit",
  "which",
  "where",
  "whoami",
  "date",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "test",
  "[",
  "od",
  "xxd",
  "hexdump",
  "strings",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "tree",
  "du",
  "df",
  "jq",
  "sleep",
  "set",
  "export",
  "uname",
  "hostname",
  "ver",
  "mkdir",
  "md",
  "get-content",
  "gc",
  "select-string",
  "sls",
  "get-childitem",
  "gci",
  "get-item",
  "gi",
  "test-path",
  "measure-object",
  "select-object",
  "format-table",
  "format-list",
  "out-string",
  "write-output",
  "write-host",
  "sort-object",
  "get-location",
  "resolve-path",
  "get-command",
  "get-filehash",
  "compare-object"
]);
var CHECKER_CMDS = /* @__PURE__ */ new Set(["pyflakes", "flake8", "pylint", "mypy", "pyright", "pycodestyle", "tsc", "tabnanny"]);
var INTERPRETERS = {
  python: "py",
  python3: "py",
  py: "py",
  pythonw: "py",
  node: "js",
  deno: "js",
  bun: "js",
  ruby: "rb",
  php: "php"
};
var TEST_RUNNERS = /* @__PURE__ */ new Set([
  "pytest",
  "py.test",
  "tox",
  "nox",
  "jest",
  "vitest",
  "mocha",
  "make",
  "cmake",
  "ctest",
  "mvn",
  "gradle",
  "gradlew",
  "./gradlew",
  "cargo",
  "go",
  "dotnet",
  "swift",
  "java",
  "javac",
  "gcc",
  "g++",
  "clang",
  "cl"
]);
var PKG_RUN_SUBCOMMANDS = /* @__PURE__ */ new Set(["test", "t", "run", "run-script", "start", "build", "exec"]);
var WRAPPERS = /* @__PURE__ */ new Set(["timeout", "time", "nice", "env", "command", "nohup", "xvfb-run", "winpty"]);
var FILE_CHANGING_CMDS = /* @__PURE__ */ new Set([
  "rm",
  "rmdir",
  "del",
  "erase",
  "rd",
  "mv",
  "move",
  "ren",
  "rename",
  "cp",
  "copy",
  "xcopy",
  "robocopy",
  "touch",
  "truncate",
  "tee",
  "patch",
  "chmod",
  "chown",
  "ln",
  "unzip",
  "tar",
  "set-content",
  "add-content",
  "out-file",
  "remove-item",
  "ri",
  "move-item",
  "mi",
  "copy-item",
  "cpi",
  "rename-item",
  "rni",
  "new-item",
  "ni",
  "clear-content"
]);
var GIT_READ_ONLY = /* @__PURE__ */ new Set([
  "status",
  "diff",
  "log",
  "show",
  "blame",
  "grep",
  "ls-files",
  "ls-tree",
  "rev-parse",
  "describe",
  "shortlog",
  "cat-file",
  "reflog",
  "show-ref",
  "rev-list",
  "whatchanged",
  "version",
  "--version"
]);
var NULL_TARGETS = /^(\/dev\/null|nul|\$null|&\d|-)$/i;
function readWord(s, i) {
  while (s[i] === " " || s[i] === "	") i++;
  let word = "";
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
function parseSegments(cmd) {
  const segs = [];
  let words = [];
  let redirects = [];
  let cur = "";
  let has = false;
  const pushWord = () => {
    if (has) words.push(cur);
    cur = "";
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
        if (cmd[j] === "\\" && (cmd[j + 1] === '"' || cmd[j + 1] === "\\")) j++;
        cur += cmd[j];
        j++;
      }
      has = true;
      i = j + 1;
    } else if (c === " " || c === "	" || c === "\r") {
      pushWord();
      i++;
    } else if (c === "\n" || c === ";") {
      endSeg();
      i++;
    } else if (c === "&" && cmd[i + 1] === ">") {
      pushWord();
      i += cmd[i + 2] === ">" ? 3 : 2;
      const r = readWord(cmd, i);
      redirects.push(r.word);
      i = r.next;
    } else if (c === "&" || c === "|") {
      endSeg();
      i += cmd[i + 1] === c ? 2 : 1;
    } else if (c === ">") {
      if (has && /^\d$/.test(cur)) {
        cur = "";
        has = false;
      } else pushWord();
      i += cmd[i + 1] === ">" ? 2 : 1;
      if (cmd[i] === "&") {
        i++;
        while (/[\d-]/.test(cmd[i] ?? "")) i++;
        continue;
      }
      const r = readWord(cmd, i);
      redirects.push(r.word);
      i = r.next;
    } else if (c === "<") {
      pushWord();
      i++;
      while (cmd[i] === "<") i++;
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
function extractHeredocs(cmd) {
  const lines = cmd.split("\n");
  const out = [];
  const docs = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/);
    if (!m) {
      out.push(line);
      continue;
    }
    const delim = m[2];
    const body = [];
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== delim) body.push(lines[j++]);
    out.push(line.replace(m[0], ""));
    docs.push({ header: line, body: body.join("\n") });
    i = j;
  }
  return { rest: out.join("\n"), docs };
}
function extractSubstitutions(cmd) {
  const inner = [];
  let rest = "";
  let i = 0;
  while (i < cmd.length) {
    if (cmd[i] === "$" && cmd[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      while (j < cmd.length && depth > 0) {
        if (cmd[j] === "(") depth++;
        else if (cmd[j] === ")") depth--;
        j++;
      }
      inner.push(cmd.slice(i + 2, j - 1));
      rest += "__SUB__";
      i = j;
    } else if (cmd[i] === "`") {
      const end = cmd.indexOf("`", i + 1);
      inner.push(cmd.slice(i + 1, end < 0 ? cmd.length : end));
      rest += "__SUB__";
      i = end < 0 ? cmd.length : end + 1;
    } else {
      rest += cmd[i++];
    }
  }
  return { rest, inner };
}
function commandName(word) {
  return word.replace(/\\/g, "/").split("/").pop().toLowerCase().replace(/\.exe$/, "");
}
function nonOptions(words) {
  return words.filter((w) => !/^-/.test(w) && !/^\/[a-z?]$/i.test(w));
}
function unwrap(words) {
  let w = words;
  for (; ; ) {
    if (w.length && /^[A-Za-z_]\w*=/.test(w[0])) {
      w = w.slice(1);
      continue;
    }
    if (w.length && WRAPPERS.has(commandName(w[0]))) {
      w = w.slice(1);
      while (w.length && (/^-/.test(w[0]) || /^\d+(\.\d+)?[smhd]?$/.test(w[0]))) w = w.slice(1);
      continue;
    }
    return w;
  }
}
function sedChangesFiles(args) {
  if (args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"))) return true;
  return nonOptions(args).some((script) => /(^|[;{}\s\d$\/])[wWe](\s|$)/.test(script.replace(/\/(\\.|[^\/])*\//g, "")));
}
function codeChangesFiles(ext, code, isAgentFile) {
  const reasons = [];
  if (ext === "py") {
    for (const m of code.matchAll(/\bopen\s*\(\s*([^,()]+?)\s*,\s*(?:mode\s*=\s*)?[rRbBtT]*['"][^'"]*[waxWAX+]/g)) {
      const lit = m[1].match(/^[rRbBuUfF]*(['"])(.*)\1$/);
      if (!lit || !isAgentFile(lit[2])) reasons.push(`the code writes to ${lit ? lit[2] : m[1]}`);
    }
    for (const m of code.matchAll(/Path\(\s*(['"])([^'"]+)\1\s*\)\.(write_text|write_bytes|unlink|rename|replace)\s*\(/g)) {
      if (!isAgentFile(m[2])) reasons.push(`the code changes ${m[2]}`);
    }
    if (/\.(write_text|write_bytes)\s*\(/.test(code) && !/Path\(\s*['"][^'"]+['"]\s*\)\.write_(text|bytes)/.test(code)) {
      reasons.push("the code writes files (write_text/write_bytes)");
    }
    const fsOp = code.match(/\b(os\.(remove|unlink|rename|replace|rmdir|removedirs|truncate)|shutil\.(rmtree|move|copy\w*))\s*\(/);
    if (fsOp) reasons.push(`the code changes files (${fsOp[1]})`);
    const proc = code.match(/\bsubprocess\.\w+|\bos\.(system|popen|exec\w*)\s*\(/);
    if (proc) reasons.push(`the code starts other programs (${proc[0].replace(/\s*\($/, "")})`);
  } else if (ext === "js") {
    const fsOp = code.match(/\bfs(?:\.promises)?\.(writeFile|appendFile|unlink|rm|rmdir|rename|copyFile|truncate|cp)(Sync)?\s*\(/);
    if (fsOp) reasons.push(`the code changes files (${fsOp[0].replace(/\s*\($/, "")})`);
    if (/child_process|\bexecSync\s*\(|\bspawnSync\s*\(/.test(code)) reasons.push("the code starts other programs (child_process)");
  }
  return [...new Set(reasons)];
}
function analyzeInto(command, isAgentFile, acc, depth) {
  if (depth > 4) {
    acc.readOnly = false;
    acc.reasons.push("the command is nested too deeply to check");
    return;
  }
  const { rest: noDocs, docs } = extractHeredocs(command);
  for (const d of docs) {
    const head = parseSegments(d.header.replace(/<<-?\s*(['"]?)[A-Za-z_][\w-]*\1/, ""));
    const name = head.map((s) => unwrap(s.words)).filter((w) => w.length).map((w) => commandName(w[0])).find((n) => INTERPRETERS[n] || /^(ba|z)?sh$/.test(n)) ?? "";
    if (INTERPRETERS[name]) {
      acc.inline.push({ ext: INTERPRETERS[name], code: d.body });
      acc.reasons.push(...codeChangesFiles(INTERPRETERS[name], d.body, isAgentFile));
      acc.readOnly = false;
    } else if (name) {
      acc.shellBodies.push(d.body);
      analyzeInto(d.body, isAgentFile, acc, depth + 1);
    }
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
function analyzeSegment(words, isAgentFile, acc, depth) {
  if (!words.length || words[0] === "__SUB__") return;
  const name = commandName(words[0]);
  const args = words.slice(1);
  const notReadOnly = () => {
    acc.readOnly = false;
  };
  if (READ_ONLY_CMDS.has(name) || CHECKER_CMDS.has(name)) return;
  if (name === "sed") {
    if (sedChangesFiles(args)) {
      const files = nonOptions(args).slice(1);
      notReadOnly();
      if (!files.length || !files.every(isAgentFile)) acc.reasons.push(`sed edits ${files.join(", ") || "files"} in place`);
    }
    return;
  }
  if (name === "awk" || name === "gawk") {
    if (args.some((a) => /\bsystem\s*\(|>|\|\s*"|getline/.test(a))) {
      notReadOnly();
      acc.reasons.push("the awk program writes files or runs commands");
    }
    return;
  }
  if (name === "find") {
    const action = args.find((a) => /^-(exec|execdir|ok|okdir|delete|fprint\w*|fls)$/.test(a));
    if (action) {
      notReadOnly();
      acc.reasons.push(`find ${action} changes files or runs commands`);
    }
    return;
  }
  if (name === "xargs") {
    const rest = args.filter((a, i) => !(/^-/.test(a) || i > 0 && /^-[nIPLsd]$/.test(args[i - 1])));
    analyzeSegment(rest, isAgentFile, acc, depth);
    return;
  }
  if (name === "git") {
    const sub = args.find((a) => !/^-/.test(a)) ?? "";
    if (GIT_READ_ONLY.has(sub)) return;
    if (sub === "branch" && args.every((a) => a === "branch" || /^(-a|-v|-vv|-r|-l|--list|--all|--show-current)$/.test(a))) return;
    if (sub === "stash" && args.includes("list")) return;
    notReadOnly();
    acc.reasons.push(`git ${sub || ""} changes the working tree or history`.replace(/\s+/g, " "));
    return;
  }
  if (/^(ba|z|da)?sh$/.test(name)) {
    const ci = args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
    const optsOnly = ci >= 0 && args.slice(0, ci).every((a) => /^-[a-z]+$/i.test(a) || a === "--login");
    if (optsOnly && args[ci + 1]) {
      analyzeInto(args[ci + 1], isAgentFile, acc, depth + 1);
      return;
    }
  }
  if (name === "cmd" && /^\/[ck]$/i.test(args[0] ?? "")) {
    analyzeInto(args.slice(1).join(" "), isAgentFile, acc, depth + 1);
    return;
  }
  if (name === "powershell" || name === "pwsh") {
    const i = args.findIndex((a) => /^-(c|command)$/i.test(a));
    notReadOnly();
    if (i >= 0 && args[i + 1]) analyzeInto(args.slice(i + 1).join(" "), isAgentFile, acc, depth + 1);
    return;
  }
  if (FILE_CHANGING_CMDS.has(name)) {
    notReadOnly();
    const paths = nonOptions(args);
    if (!paths.length || !paths.every(isAgentFile)) acc.reasons.push(`${name} changes ${paths.join(", ") || "files"}`);
    return;
  }
  if (name === "perl" && args.some((a) => /^-\w*i/.test(a))) {
    notReadOnly();
    acc.reasons.push("perl -i edits files in place");
    return;
  }
  if (name === "black" || name === "isort" || name === "autopep8" || name === "yapf") {
    const checkOnly = args.some((a) => /^--(check|diff)$/.test(a));
    if (!checkOnly && (name === "black" || name === "isort" || args.some((a) => /^(-i|--in-place)$/.test(a)))) {
      notReadOnly();
      acc.reasons.push(`${name} reformats files`);
    }
    return;
  }
  if (name === "ruff") {
    if (args[0] === "format" && !args.includes("--check") && !args.includes("--diff")) {
      notReadOnly();
      acc.reasons.push("ruff format reformats files");
    } else if (args.includes("--fix")) {
      notReadOnly();
      acc.reasons.push("ruff --fix edits files");
    }
    return;
  }
  if (name === "prettier" || name === "eslint") {
    if (args.some((a) => /^(--write|-w|--fix)$/.test(a))) {
      notReadOnly();
      acc.reasons.push(`${name} ${args.find((a) => /^(--write|-w|--fix)$/.test(a))} edits files`);
    }
    return;
  }
  const lang = INTERPRETERS[name];
  if (lang) {
    const mod = args[args.indexOf("-m") + 1];
    if (args.includes("-m") && /^(py_compile|compileall|pyflakes|flake8|pylint|mypy|tabnanny|pycodestyle)$/.test(mod ?? "")) return;
    notReadOnly();
    const flag = args.findIndex((a) => a === "-c" || a === "-e" || a === "--eval");
    if (flag >= 0 && args[flag + 1] !== void 0) {
      acc.inline.push({ ext: lang, code: args[flag + 1] });
      acc.reasons.push(...codeChangesFiles(lang, args[flag + 1], isAgentFile));
    }
    return;
  }
  if (TEST_RUNNERS.has(name)) {
    notReadOnly();
    return;
  }
  if ((name === "npm" || name === "yarn" || name === "pnpm") && PKG_RUN_SUBCOMMANDS.has(args[0] ?? "")) {
    notReadOnly();
    return;
  }
  notReadOnly();
  acc.reasons.push(`${name} is not a command the extension recognizes as safe`);
}
function analyzeCommand(command, isAgentFile) {
  const acc = { readOnly: true, reasons: [], inline: [], shellBodies: [] };
  analyzeInto(command || "", isAgentFile, acc, 0);
  return {
    readOnly: acc.readOnly,
    approvalReasons: [...new Set(acc.reasons)],
    inlineCode: acc.inline,
    shellText: [extractHeredocs(command || "").rest, ...acc.shellBodies].join("\n")
  };
}

// src/riskHeuristics.ts
var RISK_PATTERNS = [
  // ---- network ----
  { category: "network", reason: "downloads or uploads data (curl/wget)", pattern: /\bcurl\b|\bwget\b/i },
  {
    category: "network",
    reason: "PowerShell web request",
    pattern: /\bInvoke-WebRequest\b|\bInvoke-RestMethod\b|\biwr\b|\bNet\.WebClient\b|\bDownloadString\b|\bDownloadFile\b/i
  },
  { category: "network", reason: "raw network connection tool", pattern: /\bnc\b|\bncat\b|\bnetcat\b|\btelnet\b/i },
  { category: "network", reason: "remote login/file transfer", pattern: /(^|[;&|]\s*)(ssh|scp|sftp|ftp)\s/i },
  { category: "network", reason: "network reachability probe", pattern: /\bping\b/i },
  { category: "network", reason: "contains a URL", pattern: /https?:\/\// },
  {
    category: "network",
    reason: "HTTP client call in code",
    pattern: /\brequests\.(get|post|put|patch|delete)\s*\(|\bfetch\s*\(|\baxios\b/i
  },
  {
    category: "network",
    reason: "package install/publish (fetches from a registry)",
    pattern: /\bnpm\s+(install|i|publish)\b|\byarn\s+add\b|\bpnpm\s+(add|install)\b|\bpip3?\s+install\b|\b(apt|apt-get)\s+install\b|\bbrew\s+install\b|\bchoco\s+install\b|\bwinget\s+install\b/i
  },
  { category: "network", reason: "talks to a git remote", pattern: /\bgit\s+(push|pull|fetch|clone)\b/i },
  { category: "network", reason: "pulls a container image", pattern: /\bdocker\s+pull\b/i },
  // ---- destructive (irreversible file/data loss) ----
  { category: "destructive", reason: "recursive forced delete", pattern: /\brm\s+-\w*r\w*f\w*\b|\brm\s+-\w*f\w*r\w*\b/i },
  {
    category: "destructive",
    reason: "Windows recursive forced delete",
    pattern: /\bdel\b(?=[^\n]*\/f)(?=[^\n]*\/s)|\brmdir\s+\/s\b|\brd\s+\/s\b/i
  },
  {
    category: "destructive",
    reason: "PowerShell recursive forced delete",
    pattern: /Remove-Item\b(?=[^\n]*-Recurse)(?=[^\n]*-Force)/i
  },
  {
    category: "destructive",
    reason: "discards uncommitted/untracked changes",
    pattern: /\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-\w*f\w*d\w*\b|\bgit\s+clean\s+-\w*d\w*f\w*\b/i
  },
  { category: "destructive", reason: "disk/filesystem-level operation", pattern: /\bformat\s+[a-zA-Z]:|\bdiskpart\b|\bmkfs\b|\bdd\s+if=|\bfdisk\b/i },
  // ---- credentials / secrets ----
  { category: "credentials", reason: "reads SSH key material", pattern: /\.ssh[\\/](id_rsa|id_ed25519|id_ecdsa|known_hosts)\b/i },
  { category: "credentials", reason: "reads cloud provider credentials", pattern: /\.aws[\\/]credentials\b|\.azure[\\/]|gcloud\s+auth\b/i },
  { category: "credentials", reason: "dumps environment variables (may include secrets)", pattern: /\bprintenv\b|(^|\s)env\s*$|Get-ChildItem\s+Env:/im },
  // ---- system / elevation (beyond this project) ----
  { category: "system", reason: "runs with elevated privileges", pattern: /\bsudo\b|\brunas\b|Start-Process\b[^\n]*-Verb\s+RunAs/i },
  { category: "system", reason: "shuts down or restarts the machine", pattern: /\bshutdown\b|Stop-Computer\b|Restart-Computer\b/i },
  { category: "system", reason: "force-kills a process", pattern: /\btaskkill\b[^\n]*\/f\b/i },
  { category: "system", reason: "modifies the Windows registry", pattern: /\breg\s+(add|delete)\b/i }
];
var TRUSTED_URL_SUPPRESSIBLE = /* @__PURE__ */ new Set(["contains a URL", "HTTP client call in code"]);
var URL_IN_COMMAND = /https?:\/\/[^\s'"`<>()\[\]{}\\]+/gi;
function originOf(url) {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return void 0;
  }
}
function isLocalUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0") return true;
    if (host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".internal") || host.endsWith(".home.arpa")) return true;
    if (/^[a-z0-9-]+$/.test(host) && !/^\d+$/.test(host)) return true;
    const ip = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (!ip) return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host);
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return a === 127 || a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 169 && b === 254;
  } catch {
    return false;
  }
}
function onlyTrustedUrls(text, trustedBaseUrls) {
  const trusted = new Set(trustedBaseUrls.map(originOf).filter((o) => !!o));
  const urls = text.match(URL_IN_COMMAND) || [];
  if (!urls.length) return false;
  return urls.every((u) => {
    const origin = originOf(u);
    return !!origin && (trusted.has(origin) || isLocalUrl(u));
  });
}
function assessCommandRisk(command, trustedBaseUrls = [], skip) {
  if (!command) return { flagged: false, categories: [], reasons: [] };
  const categories = /* @__PURE__ */ new Set();
  const reasons = [];
  const urlsAreTrusted = onlyTrustedUrls(command, trustedBaseUrls);
  for (const { category, reason, pattern } of RISK_PATTERNS) {
    if (urlsAreTrusted && TRUSTED_URL_SUPPRESSIBLE.has(reason)) continue;
    if (skip?.(category, reason)) continue;
    if (pattern.test(command)) {
      categories.add(category);
      reasons.push(reason);
    }
  }
  return { flagged: categories.size > 0, categories: [...categories], reasons };
}
var SCRIPT_NETWORK_PATTERNS = [
  {
    ext: /\.pyw?$/i,
    pattern: /\brequests\.(get|post|put|patch|delete|head|request|Session)\b|\burllib\.request\b|\burlopen\s*\(|\burllib3\b|\bhttpx\b|\baiohttp\b|\bhttp\.client\b|\bsocket\.(create_connection|socket)\b|\bftplib\b|\bsmtplib\b|\bwebbrowser\.open\b/
  },
  {
    ext: /\.(m|c)?[jt]s$/i,
    pattern: /\bfetch\s*\(|\baxios\b|\bhttps?\.(get|request)\s*\(|require\(\s*['"](node:)?(https?|net)['"]\s*\)|from\s+['"](node:)?(https?|net)['"]|\bnet\.connect\b|\bXMLHttpRequest\b|\bWebSocket\b/
  },
  {
    ext: /\.ps1$/i,
    pattern: /\bInvoke-WebRequest\b|\bInvoke-RestMethod\b|\biwr\b|\birm\b|\bNet\.WebClient\b|\bNet\.Http\.HttpClient\b|\bDownloadString\b|\bDownloadFile\b|\bStart-BitsTransfer\b|\bTest-NetConnection\b/i
  },
  { ext: /\.(sh|bash|bat|cmd)$/i, pattern: /\bcurl\b|\bwget\b|\bnc\b|\bncat\b|\bbitsadmin\b|\bcertutil\b[^\n]*-urlcache/i },
  { ext: /\.rb$/i, pattern: /\bNet::HTTP\b|\bopen-uri\b|\bURI\.open\b|\bHTTParty\b|\bFaraday\b/ },
  { ext: /\.php$/i, pattern: /\bcurl_init\b|\bfile_get_contents\s*\(\s*['"]https?:|\bfsockopen\b/ }
];
var NON_EXECUTING_SEGMENT = new RegExp(
  "^\\s*(?:" + [
    "cd|echo|cat|type|head|tail|less|more|grep|rg|findstr|wc|ls|dir|stat|file|diff|sort|uniq|true|exit",
    "git\\s+(?:diff|status|log|show|blame)",
    "(?:python[\\d.]*|py)(?:\\s+-\\S+)*?\\s+-m\\s+(?:py_compile|compileall|pyflakes|flake8|pylint|mypy|black|isort|ruff|tabnanny|pycodestyle)",
    "pyflakes|flake8|pylint|mypy|black|isort|ruff|pyright|pycodestyle|eslint|prettier|tsc",
    "node\\s+(?:--check|-c)\\b",
    "(?:ba|z)?sh\\s+-n\\b"
  ].join("|") + ")(?:\\s|$)",
  "i"
);
function assessScriptContent(scriptPath, content, trustedBaseUrls = [], configText = "") {
  const rule = SCRIPT_NETWORK_PATTERNS.find((r) => r.ext.test(scriptPath));
  const match2 = rule && content.match(rule.pattern);
  if (!match2 || onlyTrustedUrls(content, trustedBaseUrls)) return { flagged: false, categories: [], reasons: [] };
  const hasUrlLiteral = URL_IN_COMMAND.test(content);
  URL_IN_COMMAND.lastIndex = 0;
  if (!hasUrlLiteral && configText && onlyTrustedUrls(configText, trustedBaseUrls)) {
    return { flagged: false, categories: [], reasons: [] };
  }
  return { flagged: true, categories: ["network"], reasons: [`runs ${scriptPath}, which makes network calls (${match2[0].trim()})`] };
}

// src/gitBaseline.ts
var import_child_process = require("child_process");
var fs = __toESM(require("fs/promises"));
var os = __toESM(require("os"));
var path = __toESM(require("path"));
var DEFAULT_EXCLUDES = [
  "# Added by LCA Code Agent when it created this repository as a safety snapshot.",
  "# Private to this repository (not committed); edit freely.",
  ".env",
  ".env.*",
  "!.env.example",
  "*.pem",
  "*.key",
  ".venv*/",
  "venv*/",
  "node_modules/",
  "__pycache__/",
  "*.pyc",
  ".pytest_cache/",
  ".mypy_cache/",
  ".ruff_cache/",
  "dist/",
  "build/",
  "out/",
  ".vscode-test/",
  "*.log",
  "logs/",
  ".DS_Store",
  "Thumbs.db"
];
var MAX_SNAPSHOT_FILE_BYTES = 5e7;
var GIT_TIMEOUT_MS = 12e4;
var AUTHOR = ["-c", "user.name=LCA Code Agent", "-c", "user.email=lca-agent@localhost"];
var checked = /* @__PURE__ */ new Map();
var AGENT_REPO_MARKER = "lca-agent-repo";
var NO_REPO_COMMANDS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=lca-no-hooks-here",
  "-c",
  "commit.gpgsign=false"
];
var COMMAND_CONFIG = "^(filter|diff)\\..*\\.(clean|smudge|process|textconv|command)$";
var unsafeReasons = /* @__PURE__ */ new Map();
function git(args, cwd, env) {
  return new Promise((resolve2) => {
    const opts = { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: env && { ...process.env, ...env } };
    (0, import_child_process.execFile)("git", [...NO_REPO_COMMANDS, ...args], opts, (err, stdout, stderr) => {
      const code = err ? typeof err.code === "number" ? err.code : -1 : 0;
      resolve2({ code, stdout: String(stdout), stderr: String(stderr || err?.message || "") });
    });
  });
}
function isUnsafeRoot(root) {
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, "").toLowerCase();
  const r = norm(root);
  return r === norm(os.homedir()) || r === norm(path.parse(root).root);
}
async function createBaseline(root) {
  if (isUnsafeRoot(root)) {
    return { status: "skipped", message: `not creating a git repository in ${root} (it's your home folder or a drive root)` };
  }
  try {
    await fs.stat(path.join(root, ".git"));
    return { status: "exists" };
  } catch {
  }
  const inside = await git(["rev-parse", "--is-inside-work-tree"], root);
  if (/dubious ownership/i.test(inside.stderr)) {
    return { status: "skipped", message: 'git refused to work in this folder ("dubious ownership"), so no safety snapshot was taken' };
  }
  if (inside.code === -1 && /ENOENT|not recognized|not found/i.test(inside.stderr)) {
    return { status: "skipped", message: "git is not installed or not on PATH, so no safety snapshot was taken" };
  }
  if (inside.code === 0 && inside.stdout.trim() === "true") return { status: "exists" };
  const init = await git(["init"], root);
  if (init.code !== 0) return { status: "skipped", message: `git init failed: ${init.stderr.trim().slice(0, 300)}` };
  await git(["config", "core.autocrlf", "false"], root);
  await git(["config", "core.safecrlf", "false"], root);
  const excludeFile = path.join(root, ".git", "info", "exclude");
  const excludes = [...DEFAULT_EXCLUDES];
  await fs.mkdir(path.dirname(excludeFile), { recursive: true });
  await fs.writeFile(excludeFile, excludes.join("\n") + "\n", "utf8");
  const candidates = await git(["ls-files", "--others", "--exclude-standard", "-z"], root);
  const large = [];
  for (const rel of candidates.stdout.split("\0").filter(Boolean)) {
    try {
      if ((await fs.stat(path.join(root, rel))).size > MAX_SNAPSHOT_FILE_BYTES) large.push(rel);
    } catch {
    }
  }
  if (large.length) {
    excludes.push("# Larger than 50 MB:", ...large.map((rel) => "/" + rel.replace(/([*?[\]!#\\ ])/g, "\\$1")));
    await fs.writeFile(excludeFile, excludes.join("\n") + "\n", "utf8");
  }
  const add = await git(["add", "-A"], root);
  if (add.code !== 0) return { status: "skipped", message: `git add failed: ${add.stderr.trim().slice(0, 300)}` };
  const commit = await git([...AUTHOR, "commit", "--allow-empty", "--no-verify", "-q", "-m", "Baseline snapshot before LCA Code Agent changes"], root);
  if (commit.code !== 0) return { status: "skipped", message: `git commit failed: ${commit.stderr.trim().slice(0, 300)}` };
  await fs.writeFile(path.join(root, ".git", AGENT_REPO_MARKER), "Created by LCA Code Agent as a local safety snapshot.\n", "utf8").catch(() => void 0);
  const count = (await git(["ls-files"], root)).stdout.split("\n").filter(Boolean).length;
  return {
    status: "created",
    message: `This project had no git repository, so one was created and the current ${count} file(s) were committed as a baseline snapshot before any changes. Every later change the agent makes is committed too, so \`git log --oneline\` lists them and \`git restore --source=<commit> -- <file>\` brings a file back. Secrets (.env), virtual environments, caches, logs` + (large.length ? `, and ${large.length} file(s) over 50 MB` : "") + ' were left out (listed in .git/info/exclude). Turn this off with "autoGitSnapshot": false in ~/.lca/setup.json.'
  };
}
function ensureGitBaseline(root) {
  const key = path.resolve(root).toLowerCase();
  let pending = checked.get(key);
  if (!pending) {
    pending = createBaseline(root).catch((err) => ({ status: "skipped", message: `snapshot failed: ${err?.message || err}` }));
    checked.set(key, pending);
  }
  return pending;
}
var CHECKPOINT_REF = "refs/lca/checkpoints";
var NEVER_SNAPSHOT = /(^|\/)(\.env(\.(?!example$)[^/]*)?|[^/]*\.(pem|key|pfx|p12))$|(^|\/)(node_modules|\.venv[^/]*|venv[^/]*|__pycache__|\.git)\//i;
var MAX_CHECKPOINT_FILE_BYTES = 2e7;
var modes = /* @__PURE__ */ new Map();
var lastFailure = /* @__PURE__ */ new Map();
function fail(root, reason, out) {
  const detail = out?.stderr.trim().slice(0, 300);
  lastFailure.set(path.resolve(root).toLowerCase(), detail ? `${reason}: ${detail}` : reason);
  return void 0;
}
var queues = /* @__PURE__ */ new Map();
async function detectMode(root) {
  const dir = await git(["rev-parse", "--absolute-git-dir"], root);
  if (dir.code !== 0) return void 0;
  const gitDir = dir.stdout.trim();
  const commands = await git(["config", "--local", "--includes", "--get-regexp", COMMAND_CONFIG], root);
  if (commands.code === 0 && commands.stdout.trim()) {
    const names = commands.stdout.trim().split("\n").map((l) => l.split(/\s/)[0]).slice(0, 5).join(", ");
    unsafeReasons.set(path.resolve(root).toLowerCase(), `the repository's git config runs commands when files are added (${names})`);
    return void 0;
  }
  const top = (await git(["rev-parse", "--show-toplevel"], root)).stdout.trim();
  const sameRoot = path.resolve(top).toLowerCase() === path.resolve(root).toLowerCase();
  let ours = false;
  try {
    await fs.stat(path.join(gitDir, AGENT_REPO_MARKER));
    ours = true;
  } catch {
    const first = await git(["log", "--max-parents=0", "--format=%ae", "HEAD"], root);
    ours = first.code === 0 && first.stdout.trim().split("\n").pop() === "lca-agent@localhost";
  }
  return { mode: ours && sameRoot ? "branch" : "ref", gitDir };
}
async function stage(root, gitDir, env) {
  const updated = await git(["add", "-u", "--", "."], root, env);
  if (updated.code !== 0 && !/did not match any file\(s\) known to git/i.test(updated.stderr)) {
    lastFailure.set(path.resolve(root).toLowerCase(), `git add -u failed: ${updated.stderr.trim().slice(0, 300)}`);
    return false;
  }
  const others = await git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."], root, env);
  const add = [];
  for (const rel of others.stdout.split("\0").filter(Boolean)) {
    if (NEVER_SNAPSHOT.test(rel.replace(/\\/g, "/"))) continue;
    try {
      if ((await fs.stat(path.join(root, rel))).size <= MAX_CHECKPOINT_FILE_BYTES) add.push(rel);
    } catch {
    }
  }
  if (!add.length) return true;
  const listFile = path.join(gitDir, "lca-add-list");
  await fs.writeFile(listFile, add.join("\0"), "utf8");
  const r = await git(["add", "--pathspec-from-file=" + listFile, "--pathspec-file-nul"], root, env);
  if (r.code !== 0) fail(root, "git add of new files failed", r);
  return r.code === 0;
}
function parseNameStatus(out) {
  return out.split("\n").filter(Boolean).map((line) => {
    const parts = line.split("	");
    return { status: parts[0].charAt(0), path: parts[parts.length - 1] };
  });
}
async function doCheckpoint(root, message) {
  const key = path.resolve(root).toLowerCase();
  let pending = modes.get(key);
  if (!pending) {
    pending = detectMode(root).catch(() => void 0);
    modes.set(key, pending);
  }
  const info = await pending;
  if (!info) return fail(root, unsafeReasons.get(key) ?? "git could not find the repository");
  const { mode, gitDir } = info;
  if (mode === "branch") {
    if (!await stage(root, gitDir)) return void 0;
    const diff = await git(["diff", "--cached", "--name-status", "--relative"], root);
    const changed2 = parseNameStatus(diff.stdout);
    if (!changed2.length) return void 0;
    const commit2 = await git([...AUTHOR, "commit", "--no-verify", "-q", "-m", message], root);
    if (commit2.code !== 0) return fail(root, "git commit failed", commit2);
    const sha2 = (await git(["rev-parse", "--short", "HEAD"], root)).stdout.trim();
    return { commit: sha2, changed: changed2, mode };
  }
  const env = { GIT_INDEX_FILE: path.join(gitDir, "lca-index") };
  const prevRef = await git(["rev-parse", "-q", "--verify", CHECKPOINT_REF], root);
  const head = await git(["rev-parse", "-q", "--verify", "HEAD"], root);
  const parent = prevRef.code === 0 ? prevRef.stdout.trim() : head.code === 0 ? head.stdout.trim() : "";
  try {
    await fs.stat(env.GIT_INDEX_FILE);
  } catch {
    if (parent) await git(["read-tree", parent], root, env);
  }
  if (!await stage(root, gitDir, env)) return void 0;
  const tree = await git(["write-tree"], root, env);
  if (tree.code !== 0) return fail(root, "git write-tree failed", tree);
  const treeId = tree.stdout.trim();
  if (parent) {
    const parentTree = (await git(["rev-parse", parent + "^{tree}"], root)).stdout.trim();
    if (parentTree === treeId) return void 0;
  }
  const commit = await git([...AUTHOR, "commit-tree", treeId, ...parent ? ["-p", parent] : [], "-m", message], root);
  if (commit.code !== 0) return fail(root, "git commit-tree failed", commit);
  const sha = commit.stdout.trim();
  await git(["update-ref", CHECKPOINT_REF, sha], root);
  const changed = parent ? parseNameStatus((await git(["diff-tree", "-r", "--name-status", "--relative", parent, sha], root)).stdout) : (await git(["ls-tree", "-r", "--name-only", sha], root)).stdout.split("\n").filter(Boolean).map((p) => ({ status: "A", path: p }));
  return { commit: sha.slice(0, 9), changed, mode };
}
function checkpoint(root, message) {
  const key = path.resolve(root).toLowerCase();
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(() => {
    lastFailure.delete(key);
    return doCheckpoint(root, message.slice(0, 500)).catch((err) => fail(root, `checkpoint failed: ${err?.message || err}`));
  });
  queues.set(key, next);
  return next;
}

// src/test/policy.test.ts
var none = () => false;
var agentOwns = (...files) => (p) => files.includes(p.replace(/^\.\//, ""));
(0, import_node_test.test)("the grep/sed inspection command from a real session runs without approval", () => {
  const cmd = `grep -n "def _batch_process_worker" main.py; sed -n "$(grep -n 'def _batch_process_worker' main.py | cut -d: -f1),+75p" main.py; echo =====; sed -n '699,735p' main.py; echo =====; grep -n "def _on_single_drag" -A 14 main.py; echo ====; grep -n "def _fetch_models" main.py`;
  const a = analyzeCommand(cmd, none);
  assert.deepEqual(a.approvalReasons, []);
  assert.equal(a.readOnly, true);
});
(0, import_node_test.test)("syntax checks and git inspection are read-only", () => {
  for (const cmd of ["python -m py_compile main.py && echo SYNTAX_OK", "git diff HEAD~1 -- main.py", "git log --oneline -5", "ls; wc -l main.py"]) {
    const a = analyzeCommand(cmd, none);
    assert.equal(a.readOnly, true, cmd);
    assert.deepEqual(a.approvalReasons, [], cmd);
  }
});
(0, import_node_test.test)("running a scratch script or the program needs no approval but is not read-only", () => {
  for (const cmd of ["python _check_ui.py 2>&1 | tail -20", 'timeout 12 python main.py 2>&1 | tail -10; echo "exit=$?"', "pytest -q", "npm test"]) {
    const a = analyzeCommand(cmd, agentOwns("_check_ui.py"));
    assert.deepEqual(a.approvalReasons, [], cmd);
    assert.equal(a.readOnly, false, cmd);
  }
});
(0, import_node_test.test)("inline python that only reads is collected as code and needs no approval", () => {
  const cmd = "python - <<'EOF' 2>&1 | tail -6\nimport main as m\nprint(m.load_settings())\nEOF";
  const a = analyzeCommand(cmd, none);
  assert.deepEqual(a.approvalReasons, []);
  assert.equal(a.inlineCode.length, 1);
  assert.equal(a.inlineCode[0].ext, "py");
  assert.doesNotMatch(a.shellText, /load_settings/);
});
(0, import_node_test.test)("inline python that rewrites a project file needs approval", () => {
  const cmd = `python - <<'EOF'
src = open("main.py", encoding="utf-8").read()
src = src.replace('a', 'b')
open("main.py", "w", encoding="utf-8").write(src)
print('patched')
EOF`;
  const a = analyzeCommand(cmd, none);
  assert.match(a.approvalReasons.join(), /writes to main\.py/);
});
(0, import_node_test.test)("python -c writing a file the agent created is fine; writing a user file is not", () => {
  assert.deepEqual(analyzeCommand(`python -c "open('_out.txt','w').write('x')"`, agentOwns("_out.txt")).approvalReasons, []);
  assert.match(analyzeCommand(`python -c "open('data.json','w').write('x')"`, none).approvalReasons.join(), /data\.json/);
});
(0, import_node_test.test)("deleting or editing the agent's own files needs no approval; the user's files do", () => {
  assert.deepEqual(analyzeCommand("rm -f _check_ui.py && ls", agentOwns("_check_ui.py")).approvalReasons, []);
  assert.match(analyzeCommand("rm -f main.py", none).approvalReasons.join(), /rm changes main\.py/);
  assert.deepEqual(analyzeCommand("sed -i 's/m\\.App/m.OCRApp/g' _check_ui.py", agentOwns("_check_ui.py")).approvalReasons, []);
  assert.match(analyzeCommand("sed -i 's/a/b/' main.py", none).approvalReasons.join(), /sed edits main\.py/);
});
(0, import_node_test.test)("redirecting into a file needs approval unless it is a null device or the agent's file", () => {
  assert.match(analyzeCommand("echo x > main.py", none).approvalReasons.join(), /redirected into main\.py/);
  assert.deepEqual(analyzeCommand("python x.py > /dev/null 2>&1", none).approvalReasons, []);
  assert.deepEqual(analyzeCommand("python x.py 2>nul", none).approvalReasons, []);
  assert.deepEqual(analyzeCommand("python x.py > _log.txt", agentOwns("_log.txt")).approvalReasons, []);
});
(0, import_node_test.test)("git commands that change the tree, formatters, find -delete and unknown programs need approval", () => {
  for (const cmd of ["git checkout -- main.py", "git restore main.py", "black .", "ruff check --fix .", 'find . -name "*.pyc" -delete', "frobnicate --all"]) {
    assert.ok(analyzeCommand(cmd, none).approvalReasons.length > 0, cmd);
  }
  assert.deepEqual(analyzeCommand("black --check .", none).approvalReasons, []);
});
(0, import_node_test.test)("local and LAN addresses count as local", () => {
  for (const u of ["http://localhost:1234/v1", "http://127.0.0.1:8000", "http://192.168.1.50:8000/v1", "http://10.0.0.5", "http://gpu-box:8080", "http://[::1]:3000"]) {
    assert.ok(isLocalUrl(u), u);
  }
  for (const u of ["https://example.com", "http://8.8.8.8", "https://api.openai.com/v1"]) assert.ok(!isLocalUrl(u), u);
});
(0, import_node_test.test)("a LAN model endpoint in a command is not blocked as network access", () => {
  assert.equal(assessCommandRisk("python ocr.py --base-url http://192.168.1.50:8000/v1").flagged, false);
  assert.equal(assessCommandRisk("curl https://example.com").flagged, true);
});
(0, import_node_test.test)("a script calling an endpoint from the project settings is allowed when those settings are local", () => {
  const script = 'import requests, os\nr = requests.post(os.environ["API_BASE_URL"] + "/chat/completions", json={})\n';
  assert.equal(assessScriptContent("t.py", script, [], "API_BASE_URL=http://192.168.1.50:8000/v1\n").flagged, false);
  assert.equal(assessScriptContent("t.py", script, [], "API_BASE_URL=https://api.example.com/v1\n").flagged, true);
  assert.equal(assessScriptContent("t.py", script, [], "").flagged, true);
  assert.equal(assessScriptContent("t.py", 'requests.get("https://evil.example")', [], "X=http://localhost").flagged, true);
});
var tmpDirs = [];
(0, import_node_test.after)(() => {
  for (const d of tmpDirs) {
    try {
      fs2.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
    }
  }
});
function tmpProject() {
  const d = fs2.mkdtempSync(path2.join(os2.tmpdir(), "lca-cp-test-"));
  tmpDirs.push(d);
  return d;
}
var gitOut = (cwd, ...args) => (0, import_child_process2.execFileSync)("git", args, { cwd, encoding: "utf8" }).trim();
(0, import_node_test.test)("in a repository the agent created, every change becomes a commit on the branch", async () => {
  const root = tmpProject();
  fs2.writeFileSync(path2.join(root, "main.py"), "print(1)\n");
  fs2.writeFileSync(path2.join(root, ".env"), "API_KEY=secret\n");
  assert.equal((await ensureGitBaseline(root)).status, "created");
  fs2.writeFileSync(path2.join(root, "main.py"), "");
  fs2.writeFileSync(path2.join(root, "_check.py"), "print(2)\n");
  const cp = await checkpoint(root, "LCA: edit main.py");
  assert.ok(cp);
  assert.equal(cp.mode, "branch");
  assert.deepEqual(cp.changed.map((c) => c.status + " " + c.path).sort(), ["A _check.py", "M main.py"]);
  assert.equal(gitOut(root, "log", "-1", "--format=%s"), "LCA: edit main.py");
  assert.equal(gitOut(root, "show", `${cp.commit}~1:main.py`), "print(1)");
  assert.doesNotMatch(gitOut(root, "ls-files"), /\.env/);
  assert.equal(await checkpoint(root, "nothing"), void 0);
});
(0, import_node_test.test)("in the user's own repository, checkpoints go to a private ref and leave HEAD and the index alone", async () => {
  const root = tmpProject();
  gitOut(root, "init", "-q");
  fs2.writeFileSync(path2.join(root, "app.py"), "v1\n");
  gitOut(root, "add", "app.py");
  gitOut(root, "-c", "user.name=u", "-c", "user.email=u@x", "commit", "-q", "-m", "user commit");
  const head = gitOut(root, "rev-parse", "HEAD");
  fs2.writeFileSync(path2.join(root, "app.py"), "v2\n");
  const cp = await checkpoint(root, "LCA: edit app.py");
  assert.ok(cp);
  assert.equal(cp.mode, "ref");
  assert.deepEqual(cp.changed, [{ status: "M", path: "app.py" }]);
  assert.equal(gitOut(root, "rev-parse", "HEAD"), head);
  assert.equal(gitOut(root, "diff", "--cached", "--name-only"), "");
  assert.equal(gitOut(root, "show", `${CHECKPOINT_REF}:app.py`), "v2");
});
(0, import_node_test.test)("bash -lc / sh -ec wrappers are looked inside, so a read-only body stays read-only", () => {
  for (const cmd of [
    `bash -lc "cd 'c:/Temp/kk' && git rev-parse --is-inside-work-tree && git status"`,
    `bash -l -c 'ls -la "Trees for Tots"*_files/'`,
    `sh -ec 'grep -n Register index.html'`
  ]) {
    const a = analyzeCommand(cmd, none);
    assert.equal(a.readOnly, true, cmd);
    assert.deepEqual(a.approvalReasons, [], cmd);
  }
  const w = analyzeCommand(`bash -lc 'rm -rf src'`, none);
  assert.equal(w.readOnly, false);
  assert.ok(w.approvalReasons.length > 0);
});
