"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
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

// src/gitBaseline.ts
var gitBaseline_exports = {};
__export(gitBaseline_exports, {
  CHECKPOINT_REF: () => CHECKPOINT_REF,
  checkpoint: () => checkpoint,
  checkpointFailure: () => checkpointFailure,
  checkpointTip: () => checkpointTip,
  diffBetween: () => diffBetween,
  ensureGitBaseline: () => ensureGitBaseline,
  restoreHint: () => restoreHint
});
function git(args, cwd, env) {
  return new Promise((resolve2) => {
    const opts = { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: env && { ...process.env, ...env } };
    (0, import_child_process3.execFile)("git", [...NO_REPO_COMMANDS, ...args], opts, (err, stdout, stderr) => {
      const code = err ? typeof err.code === "number" ? err.code : -1 : 0;
      resolve2({ code, stdout: String(stdout), stderr: String(stderr || err?.message || "") });
    });
  });
}
function isUnsafeRoot(root2) {
  const norm = (p) => path5.resolve(p).replace(/[\\/]+$/, "").toLowerCase();
  const r = norm(root2);
  return r === norm(os2.homedir()) || r === norm(path5.parse(root2).root);
}
async function createBaseline(root2) {
  if (isUnsafeRoot(root2)) {
    return { status: "skipped", message: `not creating a git repository in ${root2} (it's your home folder or a drive root)` };
  }
  try {
    await fs5.stat(path5.join(root2, ".git"));
    return { status: "exists" };
  } catch {
  }
  const inside = await git(["rev-parse", "--is-inside-work-tree"], root2);
  if (/dubious ownership/i.test(inside.stderr)) {
    return { status: "skipped", message: 'git refused to work in this folder ("dubious ownership"), so no safety snapshot was taken' };
  }
  if (inside.code === -1 && /ENOENT|not recognized|not found/i.test(inside.stderr)) {
    return { status: "skipped", message: "git is not installed or not on PATH, so no safety snapshot was taken" };
  }
  if (inside.code === 0 && inside.stdout.trim() === "true") return { status: "exists" };
  const init = await git(["init"], root2);
  if (init.code !== 0) return { status: "skipped", message: `git init failed: ${init.stderr.trim().slice(0, 300)}` };
  await git(["config", "core.autocrlf", "false"], root2);
  await git(["config", "core.safecrlf", "false"], root2);
  const excludeFile = path5.join(root2, ".git", "info", "exclude");
  const excludes = [...DEFAULT_EXCLUDES];
  await fs5.mkdir(path5.dirname(excludeFile), { recursive: true });
  await fs5.writeFile(excludeFile, excludes.join("\n") + "\n", "utf8");
  const candidates = await git(["ls-files", "--others", "--exclude-standard", "-z"], root2);
  const large = [];
  for (const rel of candidates.stdout.split("\0").filter(Boolean)) {
    try {
      if ((await fs5.stat(path5.join(root2, rel))).size > MAX_SNAPSHOT_FILE_BYTES) large.push(rel);
    } catch {
    }
  }
  if (large.length) {
    excludes.push("# Larger than 50 MB:", ...large.map((rel) => "/" + rel.replace(/([*?[\]!#\\ ])/g, "\\$1")));
    await fs5.writeFile(excludeFile, excludes.join("\n") + "\n", "utf8");
  }
  const add = await git(["add", "-A"], root2);
  if (add.code !== 0) return { status: "skipped", message: `git add failed: ${add.stderr.trim().slice(0, 300)}` };
  const commit = await git([...AUTHOR, "commit", "--allow-empty", "--no-verify", "-q", "-m", "Baseline snapshot before LCA Code Agent changes"], root2);
  if (commit.code !== 0) return { status: "skipped", message: `git commit failed: ${commit.stderr.trim().slice(0, 300)}` };
  await fs5.writeFile(path5.join(root2, ".git", AGENT_REPO_MARKER), "Created by LCA Code Agent as a local safety snapshot.\n", "utf8").catch(() => void 0);
  const count = (await git(["ls-files"], root2)).stdout.split("\n").filter(Boolean).length;
  return {
    status: "created",
    message: `This project had no git repository, so one was created and the current ${count} file(s) were committed as a baseline snapshot before any changes. Every later change the agent makes is committed too, so \`git log --oneline\` lists them and \`git restore --source=<commit> -- <file>\` brings a file back. Secrets (.env), virtual environments, caches, logs` + (large.length ? `, and ${large.length} file(s) over 50 MB` : "") + ' were left out (listed in .git/info/exclude). Turn this off with "autoGitSnapshot": false in ~/.lca/setup.json.'
  };
}
function ensureGitBaseline(root2) {
  const key = path5.resolve(root2).toLowerCase();
  let pending = checked.get(key);
  if (!pending) {
    pending = createBaseline(root2).catch((err) => ({ status: "skipped", message: `snapshot failed: ${err?.message || err}` }));
    checked.set(key, pending);
  }
  return pending;
}
function fail(root2, reason, out) {
  const detail = out?.stderr.trim().slice(0, 300);
  lastFailure.set(path5.resolve(root2).toLowerCase(), detail ? `${reason}: ${detail}` : reason);
  return void 0;
}
function checkpointFailure(root2) {
  return lastFailure.get(path5.resolve(root2).toLowerCase());
}
async function detectMode(root2) {
  const dir = await git(["rev-parse", "--absolute-git-dir"], root2);
  if (dir.code !== 0) return void 0;
  const gitDir = dir.stdout.trim();
  const commands = await git(["config", "--local", "--includes", "--get-regexp", COMMAND_CONFIG], root2);
  if (commands.code === 0 && commands.stdout.trim()) {
    const names = commands.stdout.trim().split("\n").map((l) => l.split(/\s/)[0]).slice(0, 5).join(", ");
    unsafeReasons.set(path5.resolve(root2).toLowerCase(), `the repository's git config runs commands when files are added (${names})`);
    return void 0;
  }
  const top = (await git(["rev-parse", "--show-toplevel"], root2)).stdout.trim();
  const sameRoot = path5.resolve(top).toLowerCase() === path5.resolve(root2).toLowerCase();
  let ours = false;
  try {
    await fs5.stat(path5.join(gitDir, AGENT_REPO_MARKER));
    ours = true;
  } catch {
    const first = await git(["log", "--max-parents=0", "--format=%ae", "HEAD"], root2);
    ours = first.code === 0 && first.stdout.trim().split("\n").pop() === "lca-agent@localhost";
  }
  return { mode: ours && sameRoot ? "branch" : "ref", gitDir };
}
async function stage(root2, gitDir, env) {
  const updated = await git(["add", "-u", "--", "."], root2, env);
  if (updated.code !== 0 && !/did not match any file\(s\) known to git/i.test(updated.stderr)) {
    lastFailure.set(path5.resolve(root2).toLowerCase(), `git add -u failed: ${updated.stderr.trim().slice(0, 300)}`);
    return false;
  }
  const others = await git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."], root2, env);
  const add = [];
  for (const rel of others.stdout.split("\0").filter(Boolean)) {
    if (NEVER_SNAPSHOT.test(rel.replace(/\\/g, "/"))) continue;
    try {
      if ((await fs5.stat(path5.join(root2, rel))).size <= MAX_CHECKPOINT_FILE_BYTES) add.push(rel);
    } catch {
    }
  }
  if (!add.length) return true;
  const listFile = path5.join(gitDir, "lca-add-list");
  await fs5.writeFile(listFile, add.join("\0"), "utf8");
  const r = await git(["add", "--pathspec-from-file=" + listFile, "--pathspec-file-nul"], root2, env);
  if (r.code !== 0) fail(root2, "git add of new files failed", r);
  return r.code === 0;
}
function parseNameStatus(out) {
  return out.split("\n").filter(Boolean).map((line) => {
    const parts = line.split("	");
    return { status: parts[0].charAt(0), path: parts[parts.length - 1] };
  });
}
async function doCheckpoint(root2, message) {
  const key = path5.resolve(root2).toLowerCase();
  let pending = modes.get(key);
  if (!pending) {
    pending = detectMode(root2).catch(() => void 0);
    modes.set(key, pending);
  }
  const info = await pending;
  if (!info) return fail(root2, unsafeReasons.get(key) ?? "git could not find the repository");
  const { mode, gitDir } = info;
  if (mode === "branch") {
    if (!await stage(root2, gitDir)) return void 0;
    const diff = await git(["diff", "--cached", "--name-status", "--relative"], root2);
    const changed2 = parseNameStatus(diff.stdout);
    if (!changed2.length) return void 0;
    const commit2 = await git([...AUTHOR, "commit", "--no-verify", "-q", "-m", message], root2);
    if (commit2.code !== 0) return fail(root2, "git commit failed", commit2);
    const sha2 = (await git(["rev-parse", "--short", "HEAD"], root2)).stdout.trim();
    return { commit: sha2, changed: changed2, mode };
  }
  const env = { GIT_INDEX_FILE: path5.join(gitDir, "lca-index") };
  const prevRef = await git(["rev-parse", "-q", "--verify", CHECKPOINT_REF], root2);
  const head = await git(["rev-parse", "-q", "--verify", "HEAD"], root2);
  const parent = prevRef.code === 0 ? prevRef.stdout.trim() : head.code === 0 ? head.stdout.trim() : "";
  try {
    await fs5.stat(env.GIT_INDEX_FILE);
  } catch {
    if (parent) await git(["read-tree", parent], root2, env);
  }
  if (!await stage(root2, gitDir, env)) return void 0;
  const tree = await git(["write-tree"], root2, env);
  if (tree.code !== 0) return fail(root2, "git write-tree failed", tree);
  const treeId = tree.stdout.trim();
  if (parent) {
    const parentTree = (await git(["rev-parse", parent + "^{tree}"], root2)).stdout.trim();
    if (parentTree === treeId) return void 0;
  }
  const commit = await git([...AUTHOR, "commit-tree", treeId, ...parent ? ["-p", parent] : [], "-m", message], root2);
  if (commit.code !== 0) return fail(root2, "git commit-tree failed", commit);
  const sha = commit.stdout.trim();
  await git(["update-ref", CHECKPOINT_REF, sha], root2);
  const changed = parent ? parseNameStatus((await git(["diff-tree", "-r", "--name-status", "--relative", parent, sha], root2)).stdout) : (await git(["ls-tree", "-r", "--name-only", sha], root2)).stdout.split("\n").filter(Boolean).map((p) => ({ status: "A", path: p }));
  return { commit: sha.slice(0, 9), changed, mode };
}
function checkpoint(root2, message) {
  const key = path5.resolve(root2).toLowerCase();
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(() => {
    lastFailure.delete(key);
    return doCheckpoint(root2, message.slice(0, 500)).catch((err) => fail(root2, `checkpoint failed: ${err?.message || err}`));
  });
  queues.set(key, next);
  return next;
}
async function checkpointTip(root2) {
  const key = path5.resolve(root2).toLowerCase();
  let pending = modes.get(key);
  if (!pending) {
    pending = detectMode(root2).catch(() => void 0);
    modes.set(key, pending);
  }
  const info = await pending;
  if (!info) return void 0;
  await (queues.get(key) ?? Promise.resolve());
  for (const ref of info.mode === "ref" ? [CHECKPOINT_REF, "HEAD"] : ["HEAD"]) {
    const r = await git(["rev-parse", "-q", "--verify", ref], root2);
    if (r.code === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return void 0;
}
async function diffBetween(root2, from, to, exclude = []) {
  const end = to ?? await checkpointTip(root2);
  if (!end) return void 0;
  const spec = ["--", ".", ...exclude.map((d) => `:(exclude)${d}`)];
  const base = ["diff", "--no-color", "--no-ext-diff", "--relative", from, end];
  const numstat = await git([...base, "--numstat", ...spec], root2);
  if (numstat.code !== 0) return void 0;
  let changedLines = 0;
  const files = [];
  for (const line of numstat.stdout.split("\n").filter(Boolean)) {
    const [added, removed, ...rest] = line.split("	");
    changedLines += (Number(added) || 0) + (Number(removed) || 0);
    files.push(rest.join("	"));
  }
  const diff = await git([...base, "-U5", ...spec], root2);
  return { diff: diff.stdout, changedLines, files };
}
function restoreHint(mode) {
  return mode === "branch" ? "List checkpoints with `git log --oneline -- <file>`; restore a file with `git restore --source=<commit> -- <file>`." : `List checkpoints with \`git log --oneline ${CHECKPOINT_REF} -- <file>\`; restore a file with \`git restore --source=<commit> -- <file>\` (your own branch and staging area are not touched).`;
}
var import_child_process3, fs5, os2, path5, DEFAULT_EXCLUDES, MAX_SNAPSHOT_FILE_BYTES, GIT_TIMEOUT_MS, AUTHOR, checked, AGENT_REPO_MARKER, NO_REPO_COMMANDS, COMMAND_CONFIG, unsafeReasons, CHECKPOINT_REF, NEVER_SNAPSHOT, MAX_CHECKPOINT_FILE_BYTES, modes, lastFailure, queues;
var init_gitBaseline = __esm({
  "src/gitBaseline.ts"() {
    "use strict";
    import_child_process3 = require("child_process");
    fs5 = __toESM(require("fs/promises"));
    os2 = __toESM(require("os"));
    path5 = __toESM(require("path"));
    DEFAULT_EXCLUDES = [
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
    MAX_SNAPSHOT_FILE_BYTES = 5e7;
    GIT_TIMEOUT_MS = 12e4;
    AUTHOR = ["-c", "user.name=LCA Code Agent", "-c", "user.email=lca-agent@localhost"];
    checked = /* @__PURE__ */ new Map();
    AGENT_REPO_MARKER = "lca-agent-repo";
    NO_REPO_COMMANDS = [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=lca-no-hooks-here",
      "-c",
      "commit.gpgsign=false"
    ];
    COMMAND_CONFIG = "^(filter|diff)\\..*\\.(clean|smudge|process|textconv|command)$";
    unsafeReasons = /* @__PURE__ */ new Map();
    CHECKPOINT_REF = "refs/lca/checkpoints";
    NEVER_SNAPSHOT = /(^|\/)(\.env(\.(?!example$)[^/]*)?|[^/]*\.(pem|key|pfx|p12))$|(^|\/)(node_modules|\.venv[^/]*|venv[^/]*|__pycache__|\.git)\//i;
    MAX_CHECKPOINT_FILE_BYTES = 2e7;
    modes = /* @__PURE__ */ new Map();
    lastFailure = /* @__PURE__ */ new Map();
    queues = /* @__PURE__ */ new Map();
  }
});

// src/test/tools.test.ts
var import_node_test = require("node:test");
var assert = __toESM(require("node:assert/strict"));
var fs6 = __toESM(require("fs"));
var os3 = __toESM(require("os"));
var path6 = __toESM(require("path"));

// src/tools.ts
var fs3 = __toESM(require("fs/promises"));
var import_fs = require("fs");
var path4 = __toESM(require("path"));
var import_child_process2 = require("child_process");

// src/pathGuard.ts
var path = __toESM(require("path"));
var fsp = __toESM(require("fs/promises"));

// src/test/vscodeStub.ts
var listeners = /* @__PURE__ */ new Set();
var fakeDiagnostics = /* @__PURE__ */ new Map();
var Uri = class _Uri {
  constructor(fsPath) {
    this.fsPath = fsPath;
  }
  static file(p) {
    return new _Uri(p);
  }
  toString() {
    return "file:///" + this.fsPath.replace(/\\/g, "/");
  }
};
var workspace = {
  get workspaceFolders() {
    return [{ uri: { fsPath: process.env.LCA_TEST_ROOT || "" } }];
  },
  getConfiguration: () => ({ get: () => void 0 }),
  openTextDocument: async (uri) => {
    setTimeout(() => listeners.forEach((l) => l({ uris: [uri] })), 0);
    return {};
  }
};
var languages = {
  getDiagnostics: (uri) => fakeDiagnostics.get(uri.fsPath.toLowerCase()) || [],
  onDidChangeDiagnostics: (l) => {
    listeners.add(l);
    return { dispose: () => listeners.delete(l) };
  }
};

// src/pathGuard.ts
var PathGuardError = class extends Error {
};
function getWorkspaceRoot() {
  const folders = workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    throw new PathGuardError(
      "No project folder is open in VS Code. Open a folder (File > Open Folder...) before using OpenAI Agent."
    );
  }
  return path.normalize(folders[0].uri.fsPath);
}
function isContained(root2, candidate) {
  const relative3 = path.relative(root2, candidate);
  if (relative3 === "") return true;
  return !(relative3.startsWith(".." + path.sep) || relative3 === ".." || path.isAbsolute(relative3));
}
function resolveSafePath(inputPath) {
  if (typeof inputPath !== "string" || inputPath.length === 0) {
    throw new PathGuardError("A file path is required.");
  }
  const root2 = getWorkspaceRoot();
  let candidate = path.isAbsolute(inputPath) ? path.normalize(inputPath) : path.normalize(path.join(root2, inputPath));
  const rootedWithoutDrive = /^[\\/](?![\\/])/.test(inputPath);
  if (rootedWithoutDrive && !isContained(root2, candidate)) {
    candidate = path.normalize(path.join(root2, inputPath.replace(/^[\\/]+/, "")));
  }
  if (!isContained(root2, candidate)) {
    throw new PathGuardError(
      `Access denied: "${inputPath}" resolves outside the project root (${root2}). This extension can only read, write, or delete files inside the current project folder.`
    );
  }
  return candidate;
}
async function getWorkspaceRootReal() {
  const root2 = getWorkspaceRoot();
  try {
    return await fsp.realpath(root2);
  } catch {
    return root2;
  }
}
async function resolveSafePathReal(inputPath) {
  const candidate = resolveSafePath(inputPath);
  const root2 = getWorkspaceRoot();
  let realRoot;
  try {
    realRoot = await fsp.realpath(root2);
  } catch (err) {
    throw new PathGuardError(`Could not resolve the project root (${root2}): ${err.message}`);
  }
  let current = candidate;
  let remainder = "";
  for (let i = 0; i < 64; i++) {
    try {
      const real = await fsp.realpath(current);
      const finalReal = remainder ? path.join(real, remainder) : real;
      if (!isContained(realRoot, finalReal)) {
        throw new PathGuardError(
          `Access denied: "${inputPath}" resolves through a symlink to outside the project root (${root2}). This extension can only read, write, or delete files inside the current project folder.`
        );
      }
      return finalReal;
    } catch (err) {
      if (err instanceof PathGuardError) throw err;
      if (err.code === "ENOENT") {
        const isLink = await fsp.lstat(current).then((s) => s.isSymbolicLink(), () => false);
        if (isLink) {
          throw new PathGuardError(
            `Access denied: "${inputPath}" is (or goes through) a symlink whose target does not exist, so where it leads cannot be checked.`
          );
        }
        const parent = path.dirname(current);
        if (parent === current) {
          return candidate;
        }
        remainder = remainder ? path.join(path.basename(current), remainder) : path.basename(current);
        current = parent;
        continue;
      }
      throw err;
    }
  }
  throw new PathGuardError(`Access denied: "${inputPath}" could not be safely resolved (too many path segments).`);
}

// src/platform.ts
var fs = __toESM(require("fs"));
var path2 = __toESM(require("path"));
var import_child_process = require("child_process");
var cached;
function findVscodeTerminalBash() {
  try {
    const config = workspace.getConfiguration("terminal.integrated");
    const defaultProfileName = config.get("defaultProfile.windows");
    if (!defaultProfileName) return void 0;
    const profiles = config.get("profiles.windows") || {};
    const profile = profiles[defaultProfileName];
    if (!profile) return void 0;
    const rawPath = Array.isArray(profile.path) ? profile.path[0] : profile.path;
    if (typeof rawPath === "string" && /bash\.exe$/i.test(rawPath) && fs.existsSync(rawPath)) {
      return rawPath;
    }
  } catch {
  }
  return void 0;
}
function findGitBash() {
  const candidates = [];
  const add = (base) => {
    if (base) candidates.push(path2.join(base, "Git", "bin", "bash.exe"));
  };
  add(process.env["ProgramFiles"]);
  add(process.env["ProgramFiles(x86)"]);
  add(process.env["ProgramW6432"]);
  if (process.env["LocalAppData"]) {
    candidates.push(path2.join(process.env["LocalAppData"], "Programs", "Git", "bin", "bash.exe"));
    candidates.push(path2.join(process.env["LocalAppData"], "GitHubDesktop", "app-*", "resources", "app", "git", "bin", "bash.exe"));
  }
  for (const candidate of candidates) {
    try {
      if (candidate.includes("*")) continue;
      if (fs.existsSync(candidate)) return candidate;
    } catch {
    }
  }
  return void 0;
}
function findBashOnPath() {
  try {
    const output = (0, import_child_process.execSync)("where bash", { timeout: 3e3, windowsHide: true }).toString();
    const first = output.split(/\r?\n/).find((line) => line.trim());
    if (first && fs.existsSync(first.trim())) return first.trim();
  } catch {
  }
  return void 0;
}
function detectShell() {
  if (cached) return cached;
  if (process.platform !== "win32") {
    cached = {
      shellPath: void 0,
      isPosix: true,
      label: process.platform === "darwin" ? "macOS (bash/zsh) \u2014 standard Unix tools (ls, grep, cat, rm, head, tail, wc, find, sed, awk, etc.) are available." : "Linux (bash/sh) \u2014 standard Unix tools (ls, grep, cat, rm, head, tail, wc, find, sed, awk, etc.) are available."
    };
    return cached;
  }
  const bash = findVscodeTerminalBash() || findGitBash() || findBashOnPath();
  if (bash) {
    cached = {
      shellPath: bash,
      isPosix: true,
      label: `Windows \u2014 execute_command runs through a real POSIX shell (${bash}), so standard Unix tools (head, tail, wc, find, grep, cat, ls, sed, awk, cut, sort, uniq, xargs, etc.) all work normally, the same as on macOS/Linux. Windows-only commands (dir, findstr, type, copy, del) are NOT available here \u2014 use their Unix equivalents instead (ls, grep, cat, cp, rm).`
    };
    return cached;
  }
  cached = {
    shellPath: void 0,
    isPosix: false,
    label: `Windows (cmd.exe \u2014 no POSIX shell was found, so Unix tools like head, tail, wc, find, grep, cat, ls, sed, awk are NOT available and will fail with "is not recognized"). Use native cmd commands (dir, type, copy, del, findstr) or PowerShell one-liners for anything more advanced, e.g.: count lines -> powershell -Command "(Get-Content file).Count"; list files by extension -> powershell -Command "Get-ChildItem -Recurse -Filter *.js | Select-Object -First 20 FullName"; search text in files -> powershell -Command "Select-String -Path *.js -Pattern 'text'"; show first N lines -> powershell -Command "Get-Content file -TotalCount 20".`
  };
  return cached;
}

// src/editMatcher.ts
var CHAR_NORMALIZE_MAP = {
  "\u2018": "'",
  "\u2019": "'",
  "\u201C": '"',
  "\u201D": '"',
  "\u2013": "-",
  "\u2014": "-",
  "\xA0": " "
};
function normalizeChars(s) {
  let out = "";
  for (const ch of s) out += CHAR_NORMALIZE_MAP[ch] ?? ch;
  return out;
}
var LINE_NUMBER_PREFIX = /^ *\d+\t/;
function stripLineNumberPrefixes(text) {
  const lines = text.split("\n");
  const nonEmpty = lines.filter((l) => l.trim() !== "");
  if (!nonEmpty.length || !nonEmpty.every((l) => LINE_NUMBER_PREFIX.test(l))) return void 0;
  return lines.map((l) => l.replace(LINE_NUMBER_PREFIX, "")).join("\n");
}
function formatWithLineNumbers(lines, firstLineNumber) {
  return lines.map((l, i) => `${String(firstLineNumber + i).padStart(6)}	${l}`).join("\n");
}
function lineNumberAt(content, index) {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) if (content.charCodeAt(i) === 10) line++;
  return line;
}
function findAll(haystack, needle) {
  const out = [];
  if (!needle) return out;
  let from = 0;
  for (; ; ) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) break;
    out.push(i);
    from = i + needle.length;
  }
  return out;
}
function literalHits(content, search, replace) {
  const exact = findAll(content, search);
  if (exact.length) return { hits: exact.map((s) => ({ start: s, end: s + search.length, replacement: replace })), strategy: "exact" };
  const norm = findAll(normalizeChars(content), normalizeChars(search));
  if (norm.length) {
    return { hits: norm.map((s) => ({ start: s, end: s + search.length, replacement: replace })), strategy: "normalized-chars" };
  }
  return void 0;
}
function leadingWhitespace(s) {
  return s.match(/^[ \t]*/)[0];
}
function trimBlankEdges(lines) {
  let a = 0;
  let b = lines.length;
  while (a < b && lines[a].trim() === "") a++;
  while (b > a && lines[b - 1].trim() === "") b--;
  return lines.slice(a, b);
}
function whitespaceTolerantHits(content, search, replace) {
  const searchLines = trimBlankEdges(normalizeChars(search).split("\n"));
  if (!searchLines.length) return [];
  const want = searchLines.map((l) => l.trim());
  const fileLines = content.split("\n");
  const fileNorm = fileLines.map((l) => normalizeChars(l).trim());
  const lineStarts = [];
  let pos = 0;
  for (const l of fileLines) {
    lineStarts.push(pos);
    pos += l.length + 1;
  }
  const replaceLines = trimBlankEdges(replace.split("\n"));
  const searchIndent = leadingWhitespace(searchLines[0]);
  const hits = [];
  for (let i = 0; i + want.length <= fileLines.length; i++) {
    let match2 = true;
    for (let k = 0; k < want.length; k++) {
      if (fileNorm[i + k] !== want[k]) {
        match2 = false;
        break;
      }
    }
    if (!match2) continue;
    const fileIndent = leadingWhitespace(fileLines[i]);
    const reindented = replaceLines.map((l) => l.trim() === "" ? "" : l.startsWith(searchIndent) ? fileIndent + l.slice(searchIndent.length) : l).join("\n");
    const last = i + want.length - 1;
    hits.push({ start: lineStarts[i], end: lineStarts[last] + fileLines[last].length, replacement: reindented });
    i = last;
  }
  return hits;
}
function bigrams(s) {
  const m = /* @__PURE__ */ new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    m.set(g, (m.get(g) || 0) + 1);
  }
  return m;
}
function similarity(a, b, A, B) {
  if (a === b) return 1;
  if (!A.size || !B.size) return 0;
  let overlap = 0;
  let total = 0;
  for (const [g, n] of A) {
    overlap += Math.min(n, B.get(g) || 0);
    total += n;
  }
  for (const n of B.values()) total += n;
  return total ? 2 * overlap / total : 0;
}
function closestMatchHint(content, search) {
  const want = trimBlankEdges(normalizeChars(search).split("\n")).map((l) => l.trim());
  if (!want.length) return "";
  const fileLines = content.split("\n");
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
    return "No similar region was found \u2014 the code you are looking for may not exist in this file (check the path, or use search_files).";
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
  let hint = `The closest region in the file (${Math.round(bestScore * 100)}% similar) is lines ${bestStart + 1}-${bestStart + window}:
` + formatWithLineNumbers(fileLines.slice(from, to), from + 1);
  if (firstDiff >= 0) {
    hint += `
First difference is at line ${bestStart + firstDiff + 1}:
  your search has: ${JSON.stringify(want[firstDiff]).slice(0, 200)}
  the file has:    ${JSON.stringify(fileNorm[bestStart + firstDiff]).slice(0, 200)}`;
  }
  return hint;
}
function planEdit(content, search, replace, replaceAll = false) {
  if (!search) return { ok: false, error: '"search" must not be empty. To create or fully rewrite a file, use write_file.' };
  if (search === replace) return { ok: false, error: '"search" and "replace" are identical, so this edit would change nothing.' };
  let found = literalHits(content, search, replace);
  if (!found) {
    const strippedSearch = stripLineNumberPrefixes(search);
    if (strippedSearch !== void 0) {
      const strippedReplace = stripLineNumberPrefixes(replace) ?? replace;
      const again = literalHits(content, strippedSearch, strippedReplace);
      if (again) found = { hits: again.hits, strategy: "line-numbers-stripped" };
      else search = strippedSearch;
      replace = strippedReplace;
    }
  }
  if (!found) {
    const ws = whitespaceTolerantHits(content, search, replace);
    if (ws.length) found = { hits: ws, strategy: "whitespace-tolerant" };
  }
  if (!found) {
    return {
      ok: false,
      error: 'The "search" text was not found in the file (also tried ignoring line endings, smart quotes/dashes, read_file line-number prefixes, and indentation).\n' + closestMatchHint(content, search) + "\nCopy the search text exactly from the current file content above (without the line-number prefixes) and try again."
    };
  }
  const { hits, strategy } = found;
  if (hits.length > 1 && !replaceAll) {
    const lines = hits.map((h) => lineNumberAt(content, h.start));
    return {
      ok: false,
      error: `The "search" text matches ${hits.length} places (lines ${lines.join(", ")}), so the edit is ambiguous and nothing was changed. Include more surrounding lines to make it unique, or set "replace_all": true to change every occurrence.`
    };
  }
  let updated = content;
  for (let i = hits.length - 1; i >= 0; i--) {
    const h = hits[i];
    updated = updated.slice(0, h.start) + h.replacement + updated.slice(h.end);
  }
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
    lastLine: lineNumberAt(updated, Math.max(firstStart, lastEnd))
  };
}
function excerpt(content, firstLine, lastLine, context = 3, maxLines = 60) {
  const lines = content.split("\n");
  const from = Math.max(1, firstLine - context);
  let to = Math.min(lines.length, lastLine + context);
  let note = "";
  if (to - from + 1 > maxLines) {
    to = from + maxLines - 1;
    note = `
\u2026 (excerpt cut at ${maxLines} lines; read_file with offset=${to + 1} to see the rest)`;
  }
  return formatWithLineNumbers(lines.slice(from - 1, to), from) + note;
}

// src/setupConfig.ts
var fs2 = __toESM(require("fs"));
var path3 = __toESM(require("path"));
var os = __toESM(require("os"));
var DEFAULT_SETUP_CONFIG = {
  provider: "openai",
  baseUrl: "",
  apiKey: "",
  model: "gpt-4o-mini",
  temperature: 0.2,
  maxTokens: 4096,
  autoApprove: false,
  toolsEnabled: true,
  toolCallStyle: "native",
  executeCommandEnabled: true,
  blockRiskyCommands: false,
  allowNetworkCommands: false,
  autoGitSnapshot: true,
  gitCheckpoints: true,
  autoApproveChecks: true,
  codeOnlyScope: true,
  maxAgentSteps: 60,
  requestTimeoutSec: 300,
  maxRetries: 6,
  contextBudgetChars: 24e4,
  contextWindowTokens: 0,
  autoContinue: true,
  editDiagnostics: true,
  mcpServers: {},
  extraBody: {},
  reviewMode: "off",
  reviewerModel: "",
  maxReviewRounds: 3,
  reviewMinChangedLines: 5,
  reviewMinSeverity: "medium",
  reviewMaxSteps: 30,
  securityScanners: true,
  verifyCommand: "",
  verifyTimeoutSec: 300,
  verifyFixAttempts: 1,
  autoCompact: true,
  compactAtPercent: 70,
  taskMode: "auto",
  anthropicBaseUrl: "",
  anthropicApiKey: "",
  anthropicAuthToken: "",
  anthropicModel: ""
};
function getSetupDir() {
  return path3.join(os.homedir(), ".lca");
}
function getSetupFilePath() {
  return path3.join(getSetupDir(), "setup.json");
}
function readSetupConfig() {
  const filePath = getSetupFilePath();
  try {
    const raw = fs2.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return {
      provider: parsed.provider === "anthropic" ? "anthropic" : "openai",
      baseUrl: typeof parsed.baseUrl === "string" ? parsed.baseUrl.trim().replace(/\/+$/, "") : DEFAULT_SETUP_CONFIG.baseUrl,
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : DEFAULT_SETUP_CONFIG.apiKey,
      model: typeof parsed.model === "string" && parsed.model ? parsed.model : DEFAULT_SETUP_CONFIG.model,
      temperature: typeof parsed.temperature === "number" ? parsed.temperature : DEFAULT_SETUP_CONFIG.temperature,
      maxTokens: typeof parsed.maxTokens === "number" ? parsed.maxTokens : DEFAULT_SETUP_CONFIG.maxTokens,
      autoApprove: typeof parsed.autoApprove === "boolean" ? parsed.autoApprove : DEFAULT_SETUP_CONFIG.autoApprove,
      toolsEnabled: typeof parsed.toolsEnabled === "boolean" ? parsed.toolsEnabled : DEFAULT_SETUP_CONFIG.toolsEnabled,
      toolCallStyle: parsed.toolCallStyle === "prompt" ? "prompt" : DEFAULT_SETUP_CONFIG.toolCallStyle,
      executeCommandEnabled: typeof parsed.executeCommandEnabled === "boolean" ? parsed.executeCommandEnabled : DEFAULT_SETUP_CONFIG.executeCommandEnabled,
      blockRiskyCommands: typeof parsed.blockRiskyCommands === "boolean" ? parsed.blockRiskyCommands : DEFAULT_SETUP_CONFIG.blockRiskyCommands,
      allowNetworkCommands: typeof parsed.allowNetworkCommands === "boolean" ? parsed.allowNetworkCommands : DEFAULT_SETUP_CONFIG.allowNetworkCommands,
      autoGitSnapshot: typeof parsed.autoGitSnapshot === "boolean" ? parsed.autoGitSnapshot : DEFAULT_SETUP_CONFIG.autoGitSnapshot,
      gitCheckpoints: typeof parsed.gitCheckpoints === "boolean" ? parsed.gitCheckpoints : DEFAULT_SETUP_CONFIG.gitCheckpoints,
      autoApproveChecks: typeof parsed.autoApproveChecks === "boolean" ? parsed.autoApproveChecks : DEFAULT_SETUP_CONFIG.autoApproveChecks,
      codeOnlyScope: typeof parsed.codeOnlyScope === "boolean" ? parsed.codeOnlyScope : DEFAULT_SETUP_CONFIG.codeOnlyScope,
      maxAgentSteps: typeof parsed.maxAgentSteps === "number" && parsed.maxAgentSteps > 0 ? parsed.maxAgentSteps : DEFAULT_SETUP_CONFIG.maxAgentSteps,
      requestTimeoutSec: positiveNumber(parsed.requestTimeoutSec, DEFAULT_SETUP_CONFIG.requestTimeoutSec),
      maxRetries: typeof parsed.maxRetries === "number" && parsed.maxRetries >= 0 ? Math.min(Math.floor(parsed.maxRetries), 20) : DEFAULT_SETUP_CONFIG.maxRetries,
      contextBudgetChars: typeof parsed.contextBudgetChars === "number" && parsed.contextBudgetChars >= 0 ? parsed.contextBudgetChars : DEFAULT_SETUP_CONFIG.contextBudgetChars,
      contextWindowTokens: typeof parsed.contextWindowTokens === "number" && parsed.contextWindowTokens >= 0 ? Math.floor(parsed.contextWindowTokens) : DEFAULT_SETUP_CONFIG.contextWindowTokens,
      autoContinue: typeof parsed.autoContinue === "boolean" ? parsed.autoContinue : DEFAULT_SETUP_CONFIG.autoContinue,
      editDiagnostics: typeof parsed.editDiagnostics === "boolean" ? parsed.editDiagnostics : DEFAULT_SETUP_CONFIG.editDiagnostics,
      mcpServers: parsed.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : DEFAULT_SETUP_CONFIG.mcpServers,
      extraBody: parsed.extraBody && typeof parsed.extraBody === "object" && !Array.isArray(parsed.extraBody) ? parsed.extraBody : DEFAULT_SETUP_CONFIG.extraBody,
      reviewMode: ["off", "on-finish", "always"].includes(parsed.reviewMode) ? parsed.reviewMode : DEFAULT_SETUP_CONFIG.reviewMode,
      reviewerModel: typeof parsed.reviewerModel === "string" ? parsed.reviewerModel.trim() : DEFAULT_SETUP_CONFIG.reviewerModel,
      maxReviewRounds: typeof parsed.maxReviewRounds === "number" && parsed.maxReviewRounds >= 1 ? Math.min(Math.floor(parsed.maxReviewRounds), 10) : DEFAULT_SETUP_CONFIG.maxReviewRounds,
      reviewMinChangedLines: typeof parsed.reviewMinChangedLines === "number" && parsed.reviewMinChangedLines >= 0 ? Math.floor(parsed.reviewMinChangedLines) : DEFAULT_SETUP_CONFIG.reviewMinChangedLines,
      reviewMinSeverity: ["low", "medium", "high", "critical"].includes(parsed.reviewMinSeverity) ? parsed.reviewMinSeverity : DEFAULT_SETUP_CONFIG.reviewMinSeverity,
      reviewMaxSteps: positiveNumber(parsed.reviewMaxSteps, DEFAULT_SETUP_CONFIG.reviewMaxSteps),
      securityScanners: typeof parsed.securityScanners === "boolean" ? parsed.securityScanners : DEFAULT_SETUP_CONFIG.securityScanners,
      verifyCommand: typeof parsed.verifyCommand === "string" ? parsed.verifyCommand.trim() : DEFAULT_SETUP_CONFIG.verifyCommand,
      verifyTimeoutSec: Math.min(positiveNumber(parsed.verifyTimeoutSec, DEFAULT_SETUP_CONFIG.verifyTimeoutSec), 600),
      verifyFixAttempts: typeof parsed.verifyFixAttempts === "number" && parsed.verifyFixAttempts >= 0 ? Math.min(Math.floor(parsed.verifyFixAttempts), 5) : DEFAULT_SETUP_CONFIG.verifyFixAttempts,
      autoCompact: typeof parsed.autoCompact === "boolean" ? parsed.autoCompact : DEFAULT_SETUP_CONFIG.autoCompact,
      compactAtPercent: typeof parsed.compactAtPercent === "number" && parsed.compactAtPercent >= 30 && parsed.compactAtPercent <= 95 ? parsed.compactAtPercent : DEFAULT_SETUP_CONFIG.compactAtPercent,
      taskMode: ["auto", "command", "off"].includes(parsed.taskMode) ? parsed.taskMode : DEFAULT_SETUP_CONFIG.taskMode,
      // Anthropic fields: setup.json value wins, then the matching env var
      // (same names Claude Code/the Anthropic SDKs use), then empty.
      anthropicBaseUrl: pickString(parsed.anthropicBaseUrl, process.env.ANTHROPIC_BASE_URL).trim().replace(/\/+$/, ""),
      anthropicApiKey: pickString(parsed.anthropicApiKey, process.env.ANTHROPIC_API_KEY),
      anthropicAuthToken: pickString(parsed.anthropicAuthToken, process.env.ANTHROPIC_AUTH_TOKEN),
      anthropicModel: pickString(parsed.anthropicModel, process.env.ANTHROPIC_MODEL)
    };
  } catch {
    return { ...DEFAULT_SETUP_CONFIG };
  }
}
function positiveNumber(value, fallback) {
  return typeof value === "number" && value > 0 ? value : fallback;
}
function pickString(...candidates) {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c;
  }
  return "";
}

// src/diagnostics.ts
function errorMessages(uri) {
  const counts = /* @__PURE__ */ new Map();
  for (const d of languages.getDiagnostics(uri)) {
    if (d.severity !== 0 /* Error */) continue;
    counts.set(d.message, (counts.get(d.message) || 0) + 1);
  }
  return counts;
}
function snapshotErrors(absPath) {
  try {
    return errorMessages(Uri.file(absPath));
  } catch {
    return /* @__PURE__ */ new Map();
  }
}
function waitForDiagnostics(uri, timeoutMs) {
  return new Promise((resolve2) => {
    const key = uri.toString().toLowerCase();
    let settleTimer;
    const done = () => {
      sub.dispose();
      clearTimeout(hardTimer);
      if (settleTimer) clearTimeout(settleTimer);
      resolve2();
    };
    const sub = languages.onDidChangeDiagnostics((e) => {
      if (!e.uris.some((u) => u.toString().toLowerCase() === key)) return;
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(done, 400);
    });
    const hardTimer = setTimeout(done, timeoutMs);
  });
}
async function newErrorsReport(absPath, before2, timeoutMs = 2500) {
  if (!readSetupConfig().editDiagnostics) return "";
  try {
    const uri = Uri.file(absPath);
    await workspace.openTextDocument(uri);
    await waitForDiagnostics(uri, timeoutMs);
    const remaining = new Map(before2);
    const fresh = [];
    for (const d of languages.getDiagnostics(uri)) {
      if (d.severity !== 0 /* Error */) continue;
      const n = remaining.get(d.message) || 0;
      if (n > 0) remaining.set(d.message, n - 1);
      else fresh.push(d);
    }
    if (!fresh.length) return "";
    const lines = fresh.slice(0, 10).map((d) => `  line ${d.range.start.line + 1}: ${d.message.split("\n")[0]}${d.source ? ` (${d.source})` : ""}`);
    const more = fresh.length > 10 ? `
  \u2026and ${fresh.length - 10} more` : "";
    return `
VS Code reports new errors in this file after the edit \u2014 fix them before moving on:
${lines.join("\n")}${more}`;
  } catch {
    return "";
  }
}

// src/tools.ts
var DEFAULT_IGNORE = /* @__PURE__ */ new Set(["node_modules", ".git", "out", "dist", ".vscode-test", ".venv", "__pycache__"]);
var MAX_FILE_BYTES = 2e6;
var MAX_LIST_DEPTH = 8;
var DEFAULT_READ_LIMIT = 2e3;
var MAX_LINE_CHARS = 2e3;
function looksBinary(buf) {
  const n = Math.min(buf.length, 8e3);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}
function toLF(s) {
  return s.replace(/\r\n/g, "\n");
}
async function scanLines(absPath, maxPiece, onPiece) {
  const stream = (0, import_fs.createReadStream)(absPath, { encoding: "utf8", highWaterMark: 1 << 20 });
  let lineNo = 1;
  let current = "";
  let continued = false;
  const emit = (text) => onPiece(text.endsWith("\r") ? text.slice(0, -1) : text, lineNo, continued) !== false;
  try {
    for await (const chunk of stream) {
      let start = 0;
      for (let nl = chunk.indexOf("\n"); nl !== -1; nl = chunk.indexOf("\n", start)) {
        current += chunk.slice(start, nl);
        start = nl + 1;
        if (!emit(current)) return;
        lineNo++;
        current = "";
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
async function readHead(absPath, bytes) {
  const handle = await fs3.open(absPath, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}
var LARGE_READ_DEFAULT_LIMIT = 500;
var LARGE_READ_MAX_CHARS = 1e5;
async function readLargeFileWindow(filePath, relPath, size, offset, limit) {
  const sizeMb = (size / 1e6).toFixed(1);
  if (looksBinary(await readHead(filePath, 8e3))) {
    return {
      ok: false,
      output: `Error: ${relPath} looks like a binary file (${sizeMb} MB), so it can't be shown as text. Inspect it with a script via execute_command instead.`
    };
  }
  const first = Math.max(1, Math.floor(Number(offset) || 1));
  const count = Math.max(1, Math.floor(Number(limit) || LARGE_READ_DEFAULT_LIMIT));
  const shown = [];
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
    const line = text.length >= MAX_LINE_CHARS ? text + " \u2026(line truncated)" : text;
    shown.push(line);
    chars += line.length;
    last = lineNo;
  });
  if (!shown.length) {
    return { ok: false, output: `Error: offset ${first} is past the end of ${relPath}, which has ${lineCount} lines.` };
  }
  let output = formatWithLineNumbers(shown, first);
  output += `
[${relPath} is large (${sizeMb} MB), so only part of it is shown: lines ${first}-${last}` + (reachedEnd ? ` of ${lineCount}.` : hitCharCap ? ` (stopped at ~${LARGE_READ_MAX_CHARS} characters).` : ".") + (reachedEnd ? "" : ` Call read_file with offset=${last + 1} for more, or use search_files with this file as the path to jump to what you need.`) + ` Files over ${MAX_FILE_BYTES / 1e6} MB are read-only: the edit tools can't change them; use a script via execute_command for that.]`;
  return { ok: true, output };
}
async function fileExists(absPath) {
  try {
    return (await fs3.stat(absPath)).isFile();
  } catch {
    return false;
  }
}
async function readFile2(relPath, tracker, offset, limit) {
  try {
    const filePath = await resolveSafePathReal(relPath);
    const stat4 = await fs3.stat(filePath);
    if (stat4.isDirectory()) {
      return { ok: false, output: `Error: "${relPath}" is a directory, not a file. Use list_files instead.` };
    }
    if (stat4.size > MAX_FILE_BYTES) {
      return await readLargeFileWindow(filePath, relPath, stat4.size, offset, limit);
    }
    const buf = await fs3.readFile(filePath);
    if (looksBinary(buf)) {
      return {
        ok: false,
        output: `Error: ${relPath} looks like a binary file (${stat4.size} bytes), so it can't be shown as text. Inspect it with a script via execute_command instead.`
      };
    }
    await tracker.record(filePath);
    const content = toLF(buf.toString("utf8"));
    if (content === "") return { ok: true, output: `(${relPath} is empty)` };
    const lines = (content.endsWith("\n") ? content.slice(0, -1) : content).split("\n");
    const total = lines.length;
    const first = Math.max(1, Math.floor(Number(offset) || 1));
    const count = Math.max(1, Math.floor(Number(limit) || DEFAULT_READ_LIMIT));
    if (first > total) {
      return { ok: false, output: `Error: offset ${first} is past the end of ${relPath}, which has ${total} lines.` };
    }
    const last = Math.min(total, first + count - 1);
    const shown = lines.slice(first - 1, last).map((l) => l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) + " \u2026(line truncated)" : l);
    let output = formatWithLineNumbers(shown, first);
    if (first > 1 || last < total) {
      output += `
[Showing lines ${first}-${last} of ${total}.` + (last < total ? ` Call read_file with offset=${last + 1} to read more.]` : "]");
    }
    return { ok: true, output };
  } catch (err) {
    return { ok: false, output: `Error: ${err.message}` };
  }
}
async function planReplace(relPath, search, replace, replaceAll) {
  const filePath = await resolveSafePathReal(relPath);
  if (!await fileExists(filePath)) {
    return { ok: false, error: `${relPath} does not exist. Use write_file to create a new file.` };
  }
  const raw = await fs3.readFile(filePath, "utf8");
  const usesCRLF = raw.includes("\r\n");
  const plan = planEdit(toLF(raw), toLF(search || ""), toLF(replace ?? ""), replaceAll);
  if (!plan.ok) return { ok: false, error: `${relPath}: ${plan.error}` };
  const updated = usesCRLF ? plan.updated.replace(/\n/g, "\r\n") : plan.updated;
  return { ok: true, value: { filePath, raw, updated, plan } };
}
async function precheckEdit(name, args, tracker) {
  try {
    if (!args?.path) return 'Error: "path" is required.';
    const filePath = await resolveSafePathReal(args.path);
    if (name === "write_file" && !await fileExists(filePath)) return void 0;
    const stale = await tracker.checkBeforeEdit(filePath, args.path);
    if (stale) return `Error: ${stale}`;
    if (name === "replace_in_file") {
      const r = await planReplace(args.path, args.search, args.replace, !!args.replace_all);
      if (!r.ok) return `Error: ${r.error}`;
    }
    return void 0;
  } catch (err) {
    return `Error: ${err.message}`;
  }
}
async function writeFile2(relPath, content, tracker) {
  try {
    const filePath = await resolveSafePathReal(relPath);
    const existed = await fileExists(filePath);
    const before2 = existed ? snapshotErrors(filePath) : /* @__PURE__ */ new Map();
    await fs3.mkdir(path4.dirname(filePath), { recursive: true });
    await fs3.writeFile(filePath, content ?? "", "utf8");
    await tracker.record(filePath);
    if (!existed) tracker.markCreated(filePath);
    const lineCount = (content ?? "").split("\n").length;
    const problems = await newErrorsReport(filePath, before2);
    return { ok: true, output: `${existed ? "Overwrote" : "Created"} ${relPath} (${lineCount} lines).${problems}` };
  } catch (err) {
    return { ok: false, output: `Error: ${err.message}` };
  }
}
async function replaceInFile(relPath, search, replace, replaceAll, tracker) {
  try {
    const filePath = await resolveSafePathReal(relPath);
    const stale = await tracker.checkBeforeEdit(filePath, relPath);
    if (stale) return { ok: false, output: `Error: ${stale}` };
    const r = await planReplace(relPath, search, replace, replaceAll);
    if (!r.ok) return { ok: false, output: `Error: ${r.error}` };
    const { updated, plan } = r.value;
    const before2 = snapshotErrors(filePath);
    await fs3.writeFile(filePath, updated, "utf8");
    await tracker.record(filePath);
    const how = plan.strategy === "exact" ? "" : plan.strategy === "whitespace-tolerant" ? " (matched ignoring indentation differences; the replacement was re-indented to fit)" : plan.strategy === "line-numbers-stripped" ? " (your search text included read_file line-number prefixes; they were ignored)" : " (matched after normalizing quotes/dashes)";
    const what = plan.count > 1 ? `${plan.count} occurrences` : `lines ${plan.firstLine}-${plan.lastLine}`;
    const problems = await newErrorsReport(filePath, before2);
    return {
      ok: true,
      output: `Edited ${relPath}: ${what}${how}. Current content of that region:
` + excerpt(plan.updated, plan.firstLine, plan.lastLine) + problems
    };
  } catch (err) {
    return { ok: false, output: `Error: ${err.message}` };
  }
}
function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") re += "(?:";
    else if (c === "}") re += ")";
    else if (c === ",") re += "|";
    else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}
var MAX_SEARCH_FILE_BYTES = 1e6;
var MAX_SEARCH_PIECE_CHARS = 1e6;
async function searchFiles(pattern, relDir = ".", glob, ignoreCase = false, maxResults = 100) {
  try {
    if (!pattern) return { ok: false, output: 'Error: "pattern" is required.' };
    let regex;
    let note = "";
    try {
      regex = new RegExp(pattern, ignoreCase ? "i" : "");
    } catch {
      regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), ignoreCase ? "i" : "");
      note = "(pattern was not a valid regular expression, so it was searched as plain text)\n";
    }
    const normGlob = glob ? glob.replace(/\\/g, "/") : void 0;
    const globRe = normGlob ? globToRegExp(normGlob) : void 0;
    const globOnName = !!normGlob && !normGlob.includes("/");
    const limit = Math.min(Math.max(1, Math.floor(Number(maxResults) || 100)), 500);
    const target = await resolveSafePathReal(relDir);
    const root2 = await getWorkspaceRootReal();
    const results = [];
    const skippedLarge = [];
    let filesScanned = 0;
    let truncated = false;
    const addMatch = (rel, lineNo, line) => {
      let text = line;
      if (line.length > 300) {
        const at = Math.max(0, (line.search(regex) || 0) - 100);
        text = (at > 0 ? "\u2026 " : "") + line.slice(at, at + 300) + " \u2026";
      }
      results.push(`${rel}:${lineNo}: ${text}`);
      if (results.length >= limit) truncated = true;
      return !truncated;
    };
    const scanFile = async (full, name, explicit = false) => {
      const rel = path4.relative(root2, full).split(path4.sep).join("/");
      if (globRe && !globRe.test(globOnName ? name : rel)) return;
      let size;
      try {
        size = (await fs3.stat(full)).size;
      } catch {
        return;
      }
      if (size > MAX_SEARCH_FILE_BYTES) {
        if (!explicit) {
          skippedLarge.push(`${rel} (${(size / 1e6).toFixed(1)} MB)`);
          return;
        }
        try {
          if (looksBinary(await readHead(full, 8e3))) return;
          filesScanned++;
          await scanLines(full, MAX_SEARCH_PIECE_CHARS, (piece, lineNo) => !regex.test(piece) || addMatch(rel, lineNo, piece));
        } catch {
        }
        return;
      }
      let buf;
      try {
        buf = await fs3.readFile(full);
      } catch {
        return;
      }
      if (looksBinary(buf)) return;
      filesScanned++;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i]) && !addMatch(rel, i + 1, lines[i])) return;
      }
    };
    const walk = async (current, depth) => {
      if (truncated || depth > MAX_LIST_DEPTH + 4) return;
      let entries;
      try {
        entries = await fs3.readdir(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (truncated) return;
        if (DEFAULT_IGNORE.has(entry.name)) continue;
        const full = path4.join(current, entry.name);
        if (entry.isDirectory()) {
          if (entry.name.startsWith(".") && entry.name !== ".github") continue;
          await walk(full, depth + 1);
        } else if (entry.isFile()) {
          await scanFile(full, entry.name);
        }
      }
    };
    if ((await fs3.stat(target)).isFile()) await scanFile(target, path4.basename(target), true);
    else await walk(target, 0);
    const skippedNote = skippedLarge.length ? `
[Skipped ${skippedLarge.length} large file(s) over ${MAX_SEARCH_FILE_BYTES / 1e6} MB: ${skippedLarge.slice(0, 10).join(", ")}${skippedLarge.length > 10 ? ", \u2026" : ""}. To search one, pass its path as "path".]` : "";
    if (!results.length) {
      return { ok: true, output: `${note}No matches for /${pattern}/ in ${filesScanned} files searched.${skippedNote}` };
    }
    const tail = truncated ? `
[Stopped at ${limit} matches; narrow the pattern, path, or glob to see others.]` : "";
    return { ok: true, output: note + results.join("\n") + tail + skippedNote };
  } catch (err) {
    return { ok: false, output: `Error: ${err.message}` };
  }
}
var MAX_COMMAND_OUTPUT_CHARS = 3e4;
var DEFAULT_COMMAND_TIMEOUT_MS = 12e4;
var MAX_COMMAND_TIMEOUT_MS = 6e5;
var MAX_COMMAND_LINE_CHARS = 1e3;
function clipLongLines(text) {
  let clipped = 0;
  const out = text.split("\n").map((line) => {
    if (line.length <= MAX_COMMAND_LINE_CHARS) return line;
    clipped++;
    return `${line.slice(0, MAX_COMMAND_LINE_CHARS)} \u2026[line cut: ${line.length - MAX_COMMAND_LINE_CHARS} more characters]`;
  }).join("\n");
  return clipped ? `${out}
[Note from the extension: ${clipped} very long line(s) were cut (likely minified code). To find something inside such a file, use search_files with that file as "path": it shows a short window around each match.]` : out;
}
function clipOutput(raw) {
  const text = clipLongLines(raw);
  if (text.length <= MAX_COMMAND_OUTPUT_CHARS) return text;
  const head = text.slice(0, 8e3);
  const tail = text.slice(-2e4);
  return `${head}

\u2026 [${text.length - head.length - tail.length} characters of output omitted] \u2026

${tail}`;
}
function executeCommand(command, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
  const root2 = getWorkspaceRoot();
  const { shellPath } = detectShell();
  const timeout = Math.min(Math.max(1e3, Number(timeoutMs) || DEFAULT_COMMAND_TIMEOUT_MS), MAX_COMMAND_TIMEOUT_MS);
  return new Promise((resolve2) => {
    (0, import_child_process2.exec)(command, { cwd: root2, timeout, maxBuffer: 20 * 1024 * 1024, shell: shellPath }, (error, stdout, stderr) => {
      const combined = clipOutput([stdout, stderr].filter((s) => s && s.trim()).join("\n").trim());
      if (error) {
        const reason = error.killed ? `Timed out after ${timeout / 1e3}s and was stopped. If it legitimately needs longer, pass a larger "timeout_ms" (max ${MAX_COMMAND_TIMEOUT_MS}).` : `Exit code ${error.code ?? "unknown"}.`;
        resolve2({ ok: false, output: `${combined}
Error: ${reason}`.trim() });
      } else {
        resolve2({ ok: true, output: combined || "(command succeeded with no output)" });
      }
    });
  });
}

// src/fileState.ts
var fs4 = __toESM(require("fs/promises"));
var FileStateTracker = class _FileStateTracker {
  constructor() {
    this.seen = /* @__PURE__ */ new Map();
    // Files the agent itself created in this chat (scratch scripts and the
    // like). Changing, running or deleting them needs no approval.
    this.created = /* @__PURE__ */ new Set();
  }
  key(absPath) {
    return process.platform === "win32" ? absPath.toLowerCase() : absPath;
  }
  markCreated(absPath) {
    this.created.add(this.key(absPath));
  }
  isCreated(absPath) {
    return this.created.has(this.key(absPath));
  }
  forgetCreated(absPath) {
    this.created.delete(this.key(absPath));
  }
  /**
   * A tracker for a turn that starts from a fresh conversation: it knows which files the agent created, but
   * not what was read - the reads are not in that conversation, so edits must read the file again first.
   */
  forkCreated() {
    const t = new _FileStateTracker();
    for (const k of this.created) t.created.add(k);
    return t;
  }
  /** Forgets every read: after the conversation is compacted the model no longer has their content. */
  forgetSeen() {
    this.seen.clear();
  }
  /** Takes over the files another tracker's turn created. */
  adoptCreated(other) {
    for (const k of other.created) this.created.add(k);
  }
  /** Agent-created files, for reporting leftovers. */
  createdFiles() {
    return [...this.created];
  }
  async record(absPath) {
    try {
      const stat4 = await fs4.stat(absPath);
      this.seen.set(this.key(absPath), stat4.mtimeMs);
    } catch {
      this.seen.delete(this.key(absPath));
    }
  }
  /** Returns an error message if editing this existing file now would be blind, otherwise undefined. */
  async checkBeforeEdit(absPath, relPath) {
    const seenMtime = this.seen.get(this.key(absPath));
    if (seenMtime === void 0) {
      return `You have not read ${relPath} in this conversation yet. Call read_file on it first so your edit is based on its actual current content, then retry.`;
    }
    try {
      const stat4 = await fs4.stat(absPath);
      if (stat4.mtimeMs !== seenMtime) {
        return `${relPath} has changed on disk since you last read or edited it (by a command, a formatter, or the user). Read it again (read_file) before editing so you work from the current content.`;
      }
    } catch {
    }
    return void 0;
  }
};

// src/test/tools.test.ts
var root = fs6.mkdtempSync(path6.join(os3.tmpdir(), "lca-tools-test-"));
process.env.LCA_TEST_ROOT = root;
var CRLF_SOURCE = ["def a():", "    x = load()", "    return x", "", "def b():", "    x = load()", "    return x", ""].join("\r\n");
(0, import_node_test.before)(() => {
  fs6.mkdirSync(path6.join(root, "core"));
  fs6.writeFileSync(path6.join(root, "core", "mod.py"), CRLF_SOURCE);
});
(0, import_node_test.after)(() => {
  try {
    fs6.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
  }
});
(0, import_node_test.test)("editing a file that was never read is refused", async () => {
  const tracker = new FileStateTracker();
  const r = await replaceInFile("core/mod.py", "def a():", "def a2():", false, tracker);
  assert.equal(r.ok, false);
  assert.match(r.output, /have not read core\/mod.py/);
});
(0, import_node_test.test)("read_file numbers lines and pages with offset/limit", async () => {
  const tracker = new FileStateTracker();
  const r = await readFile2("core/mod.py", tracker, 5, 2);
  assert.ok(r.ok);
  assert.equal(r.output.split("\n")[0], "     5	def b():");
  assert.match(r.output, /Showing lines 5-6 of 7\. Call read_file with offset=7/);
});
(0, import_node_test.test)("a file over the size limit is read in a streamed window and searched when targeted directly", async () => {
  const normal = Array.from({ length: 3e4 }, (_, i) => `<div id="row${i + 1}">row ${i + 1} padding padding padding padding</div>`);
  const minified = "x".repeat(15e4) + '<span id="needle">found</span>' + "y".repeat(5e4);
  fs6.writeFileSync(path6.join(root, "big.html"), [...normal, minified, "</html>", ""].join("\r\n"));
  const tracker = new FileStateTracker();
  const r = await readFile2("big.html", tracker, 29999, 3);
  assert.ok(r.ok, r.output);
  const lines = r.output.split("\n");
  assert.equal(lines[0], ' 29999	<div id="row29999">row 29999 padding padding padding padding</div>');
  assert.match(lines[2], /^ 30001\tx{2000} …\(line truncated\)$/);
  assert.match(r.output, /is large .* lines 29999-30001\. Call read_file with offset=30002/);
  const edit = await replaceInFile("big.html", "</html>", "</HTML>", false, tracker);
  assert.equal(edit.ok, false);
  const tail = await readFile2("big.html", tracker, 30002);
  assert.match(tail.output, /lines 30002-30002 of 30002\./);
  const folder = await searchFiles("needle", ".", void 0, false, 100);
  assert.match(folder.output, /No matches .*Skipped 1 large file\(s\) over 1 MB: big\.html/s);
  const direct = await searchFiles('needle|row12345"', "big.html", void 0, false, 100);
  assert.match(direct.output, /^big\.html:12345: <div id="row12345">/m);
  assert.match(direct.output, /^big\.html:30001: … x+<span id="needle">found<\/span>y+ …$/m);
  fs6.rmSync(path6.join(root, "big.html"));
});
(0, import_node_test.test)("read -> edit keeps CRLF, returns the edited region, and a stale file is refused", async () => {
  const tracker = new FileStateTracker();
  await readFile2("core/mod.py", tracker);
  const ambiguous = await replaceInFile("core/mod.py", "    x = load()", "    x = load2()", false, tracker);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.output, /matches 2 places \(lines 2, 6\)/);
  const r = await replaceInFile("core/mod.py", "def b():\n    x = load()", "def b():\n    x = load(fast=True)", false, tracker);
  assert.ok(r.ok, r.output);
  assert.match(r.output, /Edited core\/mod.py: lines 5-6/);
  assert.match(r.output, /     6\t    x = load\(fast=True\)/);
  const onDisk = fs6.readFileSync(path6.join(root, "core", "mod.py"), "utf8");
  assert.ok(onDisk.includes("load(fast=True)\r\n"), "CRLF line endings preserved");
  assert.ok(!/[^\r]\n/.test(onDisk), "no bare LF introduced");
  const r2 = await replaceInFile("core/mod.py", "def a():", "def first():", false, tracker);
  assert.ok(r2.ok, r2.output);
  const file = path6.join(root, "core", "mod.py");
  fs6.appendFileSync(file, "# touched\r\n");
  const later = new Date(Date.now() + 5e3);
  fs6.utimesSync(file, later, later);
  const stale = await replaceInFile("core/mod.py", "def first():", "def a():", false, tracker);
  assert.equal(stale.ok, false);
  assert.match(stale.output, /changed on disk since you last read/);
});
(0, import_node_test.test)("precheck refuses a doomed edit before approval would be requested", async () => {
  const tracker = new FileStateTracker();
  await readFile2("core/mod.py", tracker);
  const problem = await precheckEdit("replace_in_file", { path: "core/mod.py", search: "nope()", replace: "x" }, tracker);
  assert.match(problem || "", /not found/);
  assert.equal(await precheckEdit("write_file", { path: "core/new.py", content: "x" }, tracker), void 0);
});
(0, import_node_test.test)("new VS Code errors after an edit are reported in the result", async () => {
  const tracker = new FileStateTracker();
  const file = path6.join(root, "core", "mod.py");
  await readFile2("core/mod.py", tracker);
  let calls = 0;
  const realGet = fakeDiagnostics.get.bind(fakeDiagnostics);
  fakeDiagnostics.get = (k) => k === file.toLowerCase() && calls++ > 0 ? [{ severity: 0 /* Error */, message: '"span_info" is not defined', range: { start: { line: 1 } }, source: "Pylance" }] : realGet(k);
  const r = await replaceInFile("core/mod.py", "def b():", "def b2():", false, tracker);
  fakeDiagnostics.get = realGet;
  assert.ok(r.ok, r.output);
  assert.match(r.output, /new errors[\s\S]*line 2: "span_info" is not defined \(Pylance\)/);
});
(0, import_node_test.test)("search_files finds matches with line numbers and honours a glob", async () => {
  fs6.writeFileSync(path6.join(root, "notes.md"), "load() mentioned here\n");
  const all = await searchFiles("load\\(", ".", void 0, false, 100);
  assert.match(all.output, /core\/mod.py:2: /);
  assert.match(all.output, /notes.md:1: /);
  const py = await searchFiles("load\\(", ".", "*.py", false, 100);
  assert.doesNotMatch(py.output, /notes.md/);
});
(0, import_node_test.test)("a leading slash means the project root, but escapes are still refused", async () => {
  const tracker = new FileStateTracker();
  const a = await writeFile2("/app.py.fixed", "x = 1\n", tracker);
  assert.ok(a.ok, a.output);
  assert.ok(fs6.existsSync(path6.join(root, "app.py.fixed")));
  const b = await writeFile2("\\sub\\b.txt", "y\n", tracker);
  assert.ok(b.ok, b.output);
  assert.ok(fs6.existsSync(path6.join(root, "sub", "b.txt")));
  const up = await writeFile2("/../escape.txt", "no", tracker);
  assert.equal(up.ok, false);
  assert.match(up.output, /outside the project root/);
  const outside = await writeFile2(path6.join(path6.dirname(root), "escape.txt"), "no", tracker);
  assert.equal(outside.ok, false);
  assert.match(outside.output, /outside the project root/);
});
(0, import_node_test.test)("execute_command reports exit codes and honours the timeout", async () => {
  const fail2 = await executeCommand('node -e "console.log(1); process.exit(3)"', 2e4);
  assert.equal(fail2.ok, false);
  assert.match(fail2.output, /Exit code 3/);
  const slow = await executeCommand('node -e "setTimeout(()=>{}, 10000)"', 1e3);
  assert.equal(slow.ok, false);
  assert.match(slow.output, /Timed out after 1s/);
});
(0, import_node_test.test)("a project without git gets a baseline snapshot that leaves out secrets and environments", async () => {
  const { ensureGitBaseline: ensureGitBaseline2 } = await Promise.resolve().then(() => (init_gitBaseline(), gitBaseline_exports));
  const { execFileSync } = await import("child_process");
  const proj = fs6.mkdtempSync(path6.join(os3.tmpdir(), "lca-git-test-"));
  try {
    fs6.writeFileSync(path6.join(proj, "main.py"), 'print("hi")\n');
    fs6.writeFileSync(path6.join(proj, ".env"), "API_KEY=secret\n");
    fs6.writeFileSync(path6.join(proj, ".env.example"), "API_KEY=your_key\n");
    fs6.mkdirSync(path6.join(proj, ".venv", "Lib"), { recursive: true });
    fs6.writeFileSync(path6.join(proj, ".venv", "Lib", "x.py"), "x = 1\n");
    fs6.mkdirSync(path6.join(proj, "logs"));
    fs6.writeFileSync(path6.join(proj, "logs", "app.log"), "log\n");
    const r = await ensureGitBaseline2(proj);
    assert.equal(r.status, "created");
    if (r.status === "created") assert.match(r.message, /2 file\(s\) were committed/);
    const files = execFileSync("git", ["ls-files"], { cwd: proj, encoding: "utf8" }).trim().split("\n").sort();
    assert.deepEqual(files, [".env.example", "main.py"]);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: proj, encoding: "utf8" }).trim(), "");
    assert.equal(fs6.existsSync(path6.join(proj, ".gitignore")), false);
    fs6.writeFileSync(path6.join(proj, "main.py"), 'print("broken")\n');
    execFileSync("git", ["checkout", "--", "main.py"], { cwd: proj });
    assert.equal(fs6.readFileSync(path6.join(proj, "main.py"), "utf8"), 'print("hi")\n');
    assert.equal(await ensureGitBaseline2(proj), r);
    const other = fs6.mkdtempSync(path6.join(os3.tmpdir(), "lca-git-test-"));
    execFileSync("git", ["init", "-q"], { cwd: other });
    assert.equal((await ensureGitBaseline2(other)).status, "exists");
    fs6.rmSync(other, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } finally {
    fs6.rmSync(proj, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
(0, import_node_test.test)("writing through a dangling symlink is refused, so nothing is created outside the project", async (t) => {
  const outside = fs6.mkdtempSync(path6.join(os3.tmpdir(), "lca-dangling-"));
  const target = path6.join(outside, "planted.txt");
  try {
    try {
      fs6.symlinkSync(target, path6.join(root, "innocent.txt"), "file");
    } catch {
      t.skip("creating symlinks needs Developer Mode or admin rights here");
      return;
    }
    const r = await writeFile2("innocent.txt", "payload", new FileStateTracker());
    assert.equal(r.ok, false);
    assert.match(r.output, /symlink whose target does not exist/);
    assert.ok(!fs6.existsSync(target), "nothing was written outside the project");
  } finally {
    fs6.rmSync(path6.join(root, "innocent.txt"), { force: true });
    fs6.rmSync(outside, { recursive: true, force: true });
  }
});
(0, import_node_test.test)("writing into a dangling junction (directory link) is refused too", async (t) => {
  const outside = fs6.mkdtempSync(path6.join(os3.tmpdir(), "lca-dangling-dir-"));
  const targetDir = path6.join(outside, "not-yet");
  try {
    try {
      fs6.symlinkSync(targetDir, path6.join(root, "linkdir"), "junction");
    } catch {
      t.skip("junctions/symlinks are not available here");
      return;
    }
    const r = await writeFile2("linkdir/evil.txt", "payload", new FileStateTracker());
    assert.equal(r.ok, false);
    assert.match(r.output, /symlink whose target does not exist/);
    assert.ok(!fs6.existsSync(targetDir), "nothing was created outside the project");
  } finally {
    fs6.rmSync(path6.join(root, "linkdir"), { force: true, recursive: false });
    fs6.rmSync(outside, { recursive: true, force: true });
  }
});
(0, import_node_test.test)("command output: very long (minified) lines are cut, short lines are untouched", () => {
  const long = "x".repeat(5e4);
  const out = clipLongLines(`short line
${long}
end`);
  assert.ok(out.length < 2e3, `got ${out.length} chars`);
  assert.ok(out.startsWith("short line\n"));
  assert.match(out, /line cut: 49000 more characters/);
  assert.match(out, /search_files/);
  assert.equal(clipLongLines("a\nb"), "a\nb");
});
