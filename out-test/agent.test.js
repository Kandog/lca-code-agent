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

// src/test/agent.test.ts
var import_node_test = require("node:test");
var assert = __toESM(require("node:assert/strict"));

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

// src/compaction.ts
var path = __toESM(require("path"));
var HANDOFF_FILE = path.join(".lca", "handoff.md");
var NOTE_HEADER = "[Hand-off note from the extension: the earlier part of this conversation was summarized";
function isCompactionMessage(m) {
  return !!m.compaction || m.role === "user" && (m.content || "").startsWith(NOTE_HEADER);
}

// src/contextManager.ts
var EDIT_TOOLS = /* @__PURE__ */ new Set(["write_file", "replace_in_file"]);
var KEEP_RECENT_TOOL_RESULTS = 8;
var KEEP_RECENT_STEPS = 6;
var FILE_CHANGE_TOOLS = /* @__PURE__ */ new Set(["write_file", "replace_in_file", "delete_file"]);
var DEDUPE_TOOLS = /* @__PURE__ */ new Set(["read_file", "search_files", "list_files"]);
var REPEAT_NOTE_MARKER = "\n\n[Note from the extension: you already made this exact call";
function normPath(p) {
  return typeof p === "string" ? p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase() : "";
}
function clean(m) {
  const out = { role: m.role, content: m.content };
  if (m.tool_calls) out.tool_calls = m.tool_calls;
  if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
  if (m.name) out.name = m.name;
  return out;
}
function size(m) {
  let n = (m.content || "").length;
  if (m.tool_calls) for (const c of m.tool_calls) n += (c.function?.arguments || "").length;
  return n;
}
function argumentPlaceholder(length) {
  return `[Note from the extension: ${length} characters not shown here to save context. This call ran with its full text; nothing was cut off.]`;
}
var PLACEHOLDER_RE = /\[Note from the extension: \d+ characters not shown here|\d+ characters (?:of this [\w ]+ )?(?:removed|not shown)[^\]\n]{0,60}to save context/;
function containsContextPlaceholder(argumentsJson) {
  return PLACEHOLDER_RE.test(argumentsJson);
}
function liveMessages(history) {
  for (let i = history.length - 1; i > 0; i--) {
    if (isCompactionMessage(history[i])) {
      return history[0].role === "system" ? [history[0], ...history.slice(i)] : history.slice(i);
    }
  }
  return history;
}
function prepareMessagesForApi(history, budgetChars) {
  const messages = liveMessages(history).map(clean);
  const calls = /* @__PURE__ */ new Map();
  for (const m of messages) {
    for (const c of m.tool_calls || []) {
      let args = {};
      try {
        args = c.function?.arguments ? JSON.parse(c.function.arguments) : {};
      } catch {
      }
      calls.set(c.id, { name: c.function?.name || "", path: normPath(args?.path) });
    }
  }
  const editedLater = /* @__PURE__ */ new Set();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "tool" || !m.tool_call_id) continue;
    const call2 = calls.get(m.tool_call_id);
    if (!call2 || !call2.path) continue;
    const succeeded = !(m.content || "").startsWith("Error:");
    if (EDIT_TOOLS.has(call2.name) && succeeded) {
      editedLater.add(call2.path);
    } else if (call2.name === "read_file" && succeeded && editedLater.has(call2.path) && (m.content || "").length > 300) {
      m.content = `[Output of this earlier read of ${call2.path} removed: the file was edited afterwards, so this content is out of date. Use the result of the latest edit, or read_file again.]`;
    }
  }
  const seenOutputs = /* @__PURE__ */ new Set();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "tool" || !m.tool_call_id) continue;
    const call2 = calls.get(m.tool_call_id);
    if (!call2 || !DEDUPE_TOOLS.has(call2.name) || (m.content || "").length <= 300) continue;
    const key = `${call2.name}\0${(m.content || "").split(REPEAT_NOTE_MARKER)[0]}`;
    if (seenOutputs.has(key)) {
      m.content = `[Identical to a later ${call2.name} result below; this copy was removed to save context.]`;
    } else {
      seenOutputs.add(key);
    }
  }
  let total = messages.reduce((n, m) => n + size(m), 0);
  if (budgetChars > 0 && total > budgetChars) {
    const toolIdx = messages.map((m, i) => m.role === "tool" ? i : -1).filter((i) => i >= 0);
    const assistantIdx = messages.map((m, i) => m.role === "assistant" ? i : -1).filter((i) => i >= 0);
    const shrinkTool = (i, keepHead, keepTail, why) => {
      const m = messages[i];
      const text = m.content || "";
      if (text.length < keepHead + keepTail + 300) return;
      const removed = text.length - keepHead - keepTail;
      m.content = text.slice(0, keepHead) + `
[\u2026 ${removed} characters of this ${why} tool output removed to save context. Run the tool again if you need it.]
` + (keepTail ? text.slice(-keepTail) : "");
      total -= text.length - m.content.length;
    };
    for (const i of toolIdx.slice(0, Math.max(0, toolIdx.length - KEEP_RECENT_TOOL_RESULTS))) {
      if (total <= budgetChars) break;
      shrinkTool(i, 300, 0, "older");
    }
    for (const i of assistantIdx.slice(0, Math.max(0, assistantIdx.length - 2))) {
      if (total <= budgetChars) break;
      const m = messages[i];
      for (const c of m.tool_calls || []) {
        const raw = c.function?.arguments || "";
        if (raw.length < 1e3) continue;
        let args;
        try {
          args = JSON.parse(raw);
        } catch {
          continue;
        }
        for (const k of Object.keys(args ?? {})) {
          if (typeof args[k] === "string" && args[k].length > 500) {
            args[k] = argumentPlaceholder(args[k].length);
          }
        }
        const shorter = JSON.stringify(args);
        c.function = { ...c.function, arguments: shorter };
        total -= raw.length - shorter.length;
      }
      const text = m.content || "";
      if (text.length > 1500) {
        m.content = text.slice(0, 600) + `
[Note from the extension: the rest of this earlier reply (${text.length - 600} characters) is not shown, to save context.]`;
        total -= text.length - m.content.length;
      }
    }
    for (const i of toolIdx.slice(0, Math.max(0, toolIdx.length - 2))) {
      if (total <= budgetChars) break;
      shrinkTool(i, 1500, 1500, "earlier");
    }
    for (const i of toolIdx.slice(0, Math.max(0, toolIdx.length - 1))) {
      if (total <= budgetChars) break;
      shrinkTool(i, 300, 0, "earlier");
    }
    if (total > budgetChars) return dropOldestSteps(messages, budgetChars, calls);
  }
  return messages;
}
function dropOldestSteps(messages, budgetChars, calls) {
  const head = messages[0]?.role === "system" ? 1 : 0;
  let task = -1;
  for (let i = messages.length - 1; i >= head; i--) {
    if (messages[i].role === "user" && !/^\[Automatic message from the extension, not the user\]/.test(messages[i].content || "")) {
      task = i;
      break;
    }
  }
  const starts = [];
  for (let i = head; i < messages.length; i++) if (messages[i].role !== "tool") starts.push(i);
  const minTail = starts.length > KEEP_RECENT_STEPS ? starts[starts.length - KEEP_RECENT_STEPS] : starts[0] ?? messages.length;
  let total = messages.reduce((n, m) => n + size(m), 0);
  let cut = head;
  for (const s of starts) {
    if (s > minTail || total <= budgetChars) break;
    for (let i = cut; i < s; i++) if (i !== task) total -= size(messages[i]);
    cut = s;
  }
  if (cut === head) return messages;
  const changed = /* @__PURE__ */ new Set();
  for (let i = head; i < cut; i++) {
    for (const c of messages[i].tool_calls || []) {
      const call2 = calls.get(c.id);
      if (call2 && FILE_CHANGE_TOOLS.has(call2.name) && call2.path) changed.add(call2.path);
    }
  }
  const note = `[Note from the extension: ${cut - head} earlier message(s) of this conversation were removed so the rest fits the model's context window.` + (changed.size ? ` Those steps changed: ${[...changed].slice(0, 30).join(", ")}.` : "") + " Read a file again before editing it; do not rely on remembering earlier output.]";
  const out = messages.slice(0, head);
  if (task >= head && task < cut) {
    out.push({ ...messages[task], content: `${messages[task].content || ""}

${note}` });
  } else {
    out.push({ role: "user", content: note });
  }
  out.push(...messages.slice(cut));
  return mergeAdjacentUserMessages(out);
}
function mergeAdjacentUserMessages(messages) {
  const out = [];
  for (const m of messages) {
    const prev = out[out.length - 1];
    if (prev && prev.role === "user" && m.role === "user") {
      out[out.length - 1] = { ...prev, content: `${prev.content || ""}

${m.content || ""}` };
    } else {
      out.push(m);
    }
  }
  return out;
}
function requestChars(messages, tools = []) {
  return messages.reduce((n, m) => n + size(m) + 20, 0) + (tools.length ? JSON.stringify(tools).length : 0);
}
var DEFAULT_CHARS_PER_TOKEN = 2.8;
var SAFETY_TOKENS = 1024;
var MIN_OUTPUT_TOKENS = 1024;
var limitsByModel = /* @__PURE__ */ new Map();
function getContextLimits(modelKey, configuredWindow) {
  const learned = limitsByModel.get(modelKey) ?? { charsPerToken: DEFAULT_CHARS_PER_TOKEN };
  return { ...learned, window: learned.window ?? (configuredWindow > 0 ? configuredWindow : void 0) };
}
function parseContextOverflow(message) {
  if (!/context (window|length|size)|maximum context|n_ctx|exceed[^.]{0,40}context|prompt is too long|too many tokens|context_length_exceeded/i.test(
    message
  )) {
    return void 0;
  }
  const num = (re) => {
    const m = message.match(re);
    return m ? Number(m.slice(1).find((g) => g !== void 0)) : void 0;
  };
  return {
    window: num(
      /exceeds the context \((\d+)\)|maximum context length is (\d+)|"n_ctx"\s*:\s*(\d+)|n_ctx[ =:]+(\d+)|context (?:window|length|size) (?:of|is) (\d+)|>\s*(\d+) maximum/i
    ),
    promptTokens: num(
      /prompt \((\d+) tokens\)|\((\d+) in the messages|"n_prompt_tokens"\s*:\s*(\d+)|prompt is too long: (\d+) tokens|has (\d+) input tokens|messages resulted in (\d+) tokens/i
    )
  };
}
function learnFromOverflow(modelKey, overflow, sentChars, configuredWindow) {
  const limits = getContextLimits(modelKey, configuredWindow);
  if (overflow.window) limits.window = overflow.window;
  if (overflow.promptTokens && sentChars > 0) {
    limits.charsPerToken = Math.min(6, Math.max(0.8, sentChars / overflow.promptTokens * 0.9));
  } else {
    limits.charsPerToken = Math.max(0.8, limits.charsPerToken * 0.75);
  }
  if (!limits.window) {
    const sentTokens = overflow.promptTokens ?? sentChars / limits.charsPerToken;
    limits.maxPromptTokens = Math.floor(sentTokens * 0.7);
  }
  limitsByModel.set(modelKey, limits);
  return limits;
}
function fitRequest(limits, maxTokens, fixedChars, userBudgetChars) {
  const cap = (n) => userBudgetChars > 0 ? Math.min(userBudgetChars, n) : n;
  let promptTokens;
  if (limits.window) promptTokens = limits.window - maxTokens - SAFETY_TOKENS;
  if (limits.maxPromptTokens) promptTokens = Math.min(promptTokens ?? Infinity, limits.maxPromptTokens);
  if (promptTokens === void 0) return { budgetChars: userBudgetChars, maxTokens };
  if (limits.window && promptTokens < limits.window / 2) {
    promptTokens = Math.floor(limits.window / 2);
    maxTokens = Math.max(MIN_OUTPUT_TOKENS, limits.window - promptTokens - SAFETY_TOKENS);
  }
  return { budgetChars: cap(Math.max(4e3, Math.floor(promptTokens * limits.charsPerToken) - fixedChars)), maxTokens };
}
function outputRoom(limits, promptChars, maxTokens) {
  if (!limits.window) return maxTokens;
  const room = limits.window - Math.ceil(promptChars / limits.charsPerToken) - SAFETY_TOKENS;
  if (room >= maxTokens) return maxTokens;
  return room >= MIN_OUTPUT_TOKENS ? room : void 0;
}

// src/promptToolCalling.ts
var TOOL_CALL_REGEX = /<tool_call\s+name="([^"]+)"\s*>([\s\S]*?)<\/tool_call>/g;
var HERMES_TOOL_CALL_REGEX = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g;
var XML_TOOL_CALL_REGEX = /(?:<tool_call>\s*)?<function=([^>\s]+)\s*>([\s\S]*?)<\/function>(?:\s*<\/tool_call>)?/g;
var XML_PARAM_REGEX = /<parameter=([^>\s]+)\s*>([\s\S]*?)<\/parameter>/g;
var counter = 0;
function coerceXmlParam(raw, schema) {
  const value = raw.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
  const type = schema?.type;
  if (!type || type === "string") return value;
  try {
    return JSON.parse(value.trim());
  } catch {
    return value;
  }
}
function parsePromptToolCalls(text, tools = []) {
  const toolCalls = [];
  for (const match2 of text.matchAll(TOOL_CALL_REGEX)) {
    const name = match2[1];
    const rawArgs = match2[2].trim();
    let argsJson = "{}";
    try {
      argsJson = JSON.stringify(rawArgs ? JSON.parse(rawArgs) : {});
    } catch {
      argsJson = rawArgs || "{}";
    }
    counter++;
    toolCalls.push({
      id: `prompt_call_${Date.now()}_${counter}`,
      type: "function",
      function: { name, arguments: argsJson }
    });
  }
  for (const match2 of text.matchAll(HERMES_TOOL_CALL_REGEX)) {
    let parsed;
    try {
      parsed = JSON.parse(match2[1]);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed.name !== "string") continue;
    const rawArgs = parsed.arguments ?? parsed.parameters ?? {};
    counter++;
    toolCalls.push({
      id: `prompt_call_${Date.now()}_${counter}`,
      type: "function",
      function: { name: parsed.name, arguments: typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs) }
    });
  }
  for (const match2 of text.matchAll(XML_TOOL_CALL_REGEX)) {
    const name = match2[1];
    const props = tools.find((t) => t.function.name === name)?.function.parameters?.properties || {};
    const args = {};
    for (const param of match2[2].matchAll(XML_PARAM_REGEX)) {
      args[param[1]] = coerceXmlParam(param[2], props[param[1]]);
    }
    counter++;
    toolCalls.push({
      id: `prompt_call_${Date.now()}_${counter}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) }
    });
  }
  const cleanText = text.replace(TOOL_CALL_REGEX, "").replace(HERMES_TOOL_CALL_REGEX, "").replace(XML_TOOL_CALL_REGEX, "").trim();
  return { cleanText: cleanText || null, toolCalls };
}

// src/turnHeuristics.ts
function announcesUnfinishedAction(text) {
  const paragraphs = text.trim().split(/\n\s*\n/);
  const last = (paragraphs[paragraphs.length - 1] || "").trim();
  if (!last || last.endsWith("?")) return false;
  if (/:\s*$/.test(last)) return true;
  const sentences = last.split(/(?<=[.!])\s+/).filter((x) => x.trim());
  const sentence = (sentences[sentences.length - 1] || "").slice(-300);
  if (/\blet me know\b/i.test(sentence)) return false;
  return /^\W*(let me|let's|i'll|i will|i'm going to|i am going to|now,? (i|let)|next,? (i|let)|i need to|i should now)\b/i.test(
    sentence.trim()
  );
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
var SCRIPT_IN_COMMAND = /[\w.\-/\\:]+\.(pyw?|m?js|cjs|m?ts|ps1|sh|bash|bat|cmd|rb|php)\b/gi;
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
function commandSegments(command) {
  return command.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
}
function onlyChecksWithoutRunning(command) {
  const segments = commandSegments(command);
  return segments.length > 0 && segments.every((s) => NON_EXECUTING_SEGMENT.test(s));
}
function scriptPathsInCommand(command) {
  const paths = commandSegments(command).filter((s) => !NON_EXECUTING_SEGMENT.test(s)).flatMap((s) => s.match(SCRIPT_IN_COMMAND) || []);
  return [...new Set(paths)];
}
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

// src/test/agent.test.ts
var PY = [
  "def draw(page, text):",
  "    span_info = _get_span_positions(page, text)",
  "    for s in span_info:",
  "        paint(s)",
  "",
  "def font(page, text):",
  "    span_info = _get_span_positions(page, text)",
  "    return pick(span_info)",
  ""
].join("\n");
(0, import_node_test.test)("exact unique match is replaced", () => {
  const r = planEdit(PY, "    for s in span_info:\n        paint(s)", "    for s in span_info:\n        paint(s, fill=True)");
  assert.ok(r.ok);
  if (r.ok) {
    assert.match(r.updated, /paint\(s, fill=True\)/);
    assert.equal(r.strategy, "exact");
    assert.equal(r.firstLine, 3);
  }
});
(0, import_node_test.test)("ambiguous match is refused with the line numbers, not applied to the first one", () => {
  const r = planEdit(PY, "    span_info = _get_span_positions(page, text)", "    span_info = X");
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /matches 2 places \(lines 2, 7\)/);
});
(0, import_node_test.test)("replace_all changes every occurrence", () => {
  const r = planEdit(PY, "span_info", "spans", true);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.count, 4);
    assert.doesNotMatch(r.updated, /span_info/);
  }
});
(0, import_node_test.test)("search text copied with read_file line-number prefixes still matches", () => {
  const search = "     3	    for s in span_info:\n     4	        paint(s)";
  const replace = "     3	    for s in span_info:\n     4	        paint(s, 1)";
  assert.equal(stripLineNumberPrefixes(search), "    for s in span_info:\n        paint(s)");
  const r = planEdit(PY, search, replace);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.strategy, "line-numbers-stripped");
    assert.match(r.updated, /\n {8}paint\(s, 1\)\n/);
  }
});
(0, import_node_test.test)("wrong indentation is matched and the replacement is re-indented", () => {
  const search = "for s in span_info:\n    paint(s)";
  const replace = "for s in span_info:\n    if s:\n        paint(s)";
  const r = planEdit(PY, search, replace);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.strategy, "whitespace-tolerant");
    assert.match(r.updated, /\n {4}for s in span_info:\n {8}if s:\n {12}paint\(s\)\n/);
  }
});
(0, import_node_test.test)("smart quotes in the search text still match", () => {
  const content = `msg = 'it\\'s done'
x = "a"
`;
  const r = planEdit(content, "x = \u201Ca\u201D", 'x = "b"');
  assert.ok(r.ok);
  if (r.ok) assert.equal(r.strategy, "normalized-chars");
});
(0, import_node_test.test)("a miss reports the closest region and the first differing line", () => {
  const r = planEdit(PY, "    for s in span_infos:\n        paint(s)", "x");
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.error, /closest region/);
    assert.match(r.error, /First difference is at line 3/);
    assert.match(r.error, /     3\t    for s in span_info:/);
  }
});
(0, import_node_test.test)("a search for code that does not exist says so", () => {
  assert.match(closestMatchHint(PY, "completely unrelated content here\nand more of it"), /No similar region/);
});
(0, import_node_test.test)("identical search and replace is rejected", () => {
  const r = planEdit(PY, "paint(s)", "paint(s)");
  assert.equal(r.ok, false);
});
function call(id, name, args) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}
(0, import_node_test.test)("reads made stale by a later edit are hidden; extension-only fields are dropped", () => {
  const big = "x".repeat(1e3);
  const history = [
    { role: "system", content: "sys" },
    { role: "user", content: "fix it" },
    { role: "assistant", content: null, tool_calls: [call("1", "read_file", { path: "core/redactor.py" })] },
    { role: "tool", tool_call_id: "1", name: "read_file", content: big },
    { role: "assistant", content: null, tool_calls: [call("2", "replace_in_file", { path: "core\\redactor.py" })] },
    { role: "tool", tool_call_id: "2", name: "replace_in_file", content: "Edited core/redactor.py" },
    { role: "user", content: "nudge", synthetic: true },
    { role: "assistant", content: null, tool_calls: [call("3", "read_file", { path: "core/redactor.py" })] },
    { role: "tool", tool_call_id: "3", name: "read_file", content: big }
  ];
  const out = prepareMessagesForApi(history, 0);
  assert.match(out[3].content, /out of date/);
  assert.equal(out[8].content, big, "the read after the edit is kept");
  assert.equal(out[6].synthetic, void 0);
  assert.equal(history[3].content, big, "stored history is not modified");
});
(0, import_node_test.test)("a failed edit does not make earlier reads stale", () => {
  const big = "y".repeat(1e3);
  const history = [
    { role: "assistant", content: null, tool_calls: [call("1", "read_file", { path: "a.py" })] },
    { role: "tool", tool_call_id: "1", name: "read_file", content: big },
    { role: "assistant", content: null, tool_calls: [call("2", "replace_in_file", { path: "a.py" })] },
    { role: "tool", tool_call_id: "2", name: "replace_in_file", content: "Error: not found" }
  ];
  assert.equal(prepareMessagesForApi(history, 0)[1].content, big);
});
(0, import_node_test.test)("the size budget shrinks old tool outputs but keeps the most recent ones", () => {
  const history = [{ role: "system", content: "sys" }];
  for (let i = 0; i < 12; i++) {
    history.push({ role: "assistant", content: null, tool_calls: [call(String(i), "execute_command", { command: "x" })] });
    history.push({ role: "tool", tool_call_id: String(i), name: "execute_command", content: "z".repeat(5e3) });
  }
  const out = prepareMessagesForApi(history, 3e4);
  const total = out.reduce((n, m) => n + (m.content || "").length, 0);
  assert.ok(total <= 45e3, `total ${total}`);
  assert.equal(out[out.length - 1].content.length, 5e3);
  assert.match(out[2].content, /removed to save context/);
});
(0, import_node_test.test)("Qwen/Hermes-style tool calls written as text are recovered", () => {
  const text = 'I will read it.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "core/redactor.py"}}\n</tool_call>';
  const r = parsePromptToolCalls(text);
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].function.name, "read_file");
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { path: "core/redactor.py" });
  assert.equal(r.cleanText, "I will read it.");
});
(0, import_node_test.test)("Qwen3.5/3.6 XML-style tool calls are recovered, with values typed by the tool schema", () => {
  const readFile = {
    type: "function",
    function: {
      name: "read_file",
      description: "",
      parameters: { type: "object", properties: { path: { type: "string" }, limit: { type: "integer" }, offset: { type: "integer" } } }
    }
  };
  const text = "Now let me update the window title:\n\n<tool_call>\n<function=read_file>\n<parameter=path>\nmain.py\n</parameter>\n<parameter=limit>\n50\n</parameter>\n<parameter=offset>\n145\n</parameter>\n</function>\n</tool_call>";
  const r = parsePromptToolCalls(text, [readFile]);
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].function.name, "read_file");
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { path: "main.py", limit: 50, offset: 145 });
  assert.equal(r.cleanText, "Now let me update the window title:");
  const r2 = parsePromptToolCalls("<function=write_file>\n<parameter=path>\n42\n</parameter>\n<parameter=content>\na\nb\n</parameter>\n</function>");
  assert.deepEqual(JSON.parse(r2.toolCalls[0].function.arguments), { path: "42", content: "a\nb" });
});
(0, import_node_test.test)("network commands are flagged, but this machine and the model API are not the internet", () => {
  const api = ["http://192.168.1.50:8000/v1"];
  const fetch = assessCommandRisk(
    `powershell -Command "Invoke-WebRequest -Uri 'https://www.kitchener.ca' -UseBasicParsing | Select-Object -ExpandProperty StatusCode"`,
    api
  );
  assert.ok(fetch.categories.includes("network"));
  assert.ok(assessCommandRisk("python scrape.py https://www.kitchener.ca", api).categories.includes("network"));
  assert.equal(assessCommandRisk("python test_client.py http://localhost:5000/table", api).flagged, false);
  assert.equal(assessCommandRisk("python check.py http://127.0.0.1:8080", api).flagged, false);
  assert.equal(assessCommandRisk("python ask.py http://192.168.1.50:8000/v1/models", api).flagged, false);
  assert.ok(assessCommandRisk("python t.py http://localhost:5000 https://example.com", api).flagged);
});
(0, import_node_test.test)("scripts a command runs are checked for network calls", () => {
  assert.deepEqual(scriptPathsInCommand("cd tools && python fetch_site.py --out page.html"), ["fetch_site.py"]);
  assert.deepEqual(scriptPathsInCommand("powershell -File .\\scripts\\get.ps1"), [".\\scripts\\get.ps1"]);
  const py = 'import urllib.request\nhtml = urllib.request.urlopen("https://www.kitchener.ca").read()';
  const r = assessScriptContent("fetch_site.py", py);
  assert.deepEqual(r.categories, ["network"]);
  assert.match(r.reasons[0], /fetch_site\.py.*urllib\.request/);
  assert.ok(assessScriptContent("get.ps1", "Invoke-WebRequest -Uri $url -OutFile site.html").flagged);
  assert.ok(assessScriptContent("dl.js", "const res = await fetch(process.argv[2]);").flagged);
  const flask = `from flask import Flask, request
@app.route("/")
def i():
  q = request.args.get("q")
  return '<a href="https://www.kitchener.ca">x</a>'`;
  assert.equal(assessScriptContent("app.py", flask).flagged, false);
  assert.equal(assessScriptContent("smoke.py", 'import requests\nrequests.get("http://localhost:5000/table")').flagged, false);
});
(0, import_node_test.test)("syntax checks are not treated as running a script, nor as verifying a change", () => {
  const check = 'cd /c/Gis/Project/OCR && python -m py_compile main.py && echo "main.py OK" && python -m py_compile ocr_engine.py';
  assert.deepEqual(scriptPathsInCommand(check), []);
  assert.equal(onlyChecksWithoutRunning(check), true);
  assert.equal(onlyChecksWithoutRunning("ruff check main.py | head -20"), true);
  assert.deepEqual(scriptPathsInCommand("cd /c/Gis/Project/OCR && timeout 10 python main.py 2>&1"), ["main.py"]);
  assert.equal(onlyChecksWithoutRunning("timeout 10 python main.py"), false);
  assert.equal(onlyChecksWithoutRunning('python -c "import main; app = main.OCRApp(); app.root.update()"'), false);
});
(0, import_node_test.test)("repeated identical reads keep only the latest copy in what is sent", () => {
  const big = "x".repeat(5e3);
  const read = (id) => ({ role: "assistant", content: null, tool_calls: [call(id, "read_file", { path: "main.py", offset: 265 })] });
  const history = [
    { role: "user", content: "fix it" },
    read("1"),
    { role: "tool", tool_call_id: "1", name: "read_file", content: big },
    read("2"),
    { role: "tool", tool_call_id: "2", name: "read_file", content: big + "\n\n[Note from the extension: you already made this exact call earlier" }
  ];
  const out = prepareMessagesForApi(history, 0);
  assert.match(out[2].content, /Identical to a later read_file result/);
  assert.ok(out[4].content.startsWith(big));
});
(0, import_node_test.test)("the extension prompt-mode tool call format still parses", () => {
  const r = parsePromptToolCalls('<tool_call name="list_files">\n{"path": "."}\n</tool_call>');
  assert.equal(r.toolCalls[0].function.name, "list_files");
});
(0, import_node_test.test)("replies that announce a step and stop are detected; finished replies are not", () => {
  assert.ok(announcesUnfinishedAction("I see the problem now. Let me implement a completely different approach for scanned images!"));
  assert.ok(announcesUnfinishedAction("Now I need to update the call site:"));
  assert.ok(announcesUnfinishedAction("Both fixes are in. I'll now run the redactor on page 2 to confirm."));
  assert.ok(!announcesUnfinishedAction("Done. The output PDF now has the names replaced on pages 2 and 29."));
  assert.ok(!announcesUnfinishedAction("Let me know if you want the rules changed."));
  assert.ok(!announcesUnfinishedAction("Should I also strip the metadata?"));
});
(0, import_node_test.test)("context overflow errors from common servers are recognised with their numbers", () => {
  const strata = 'API request failed (400 BAD REQUEST): {"error": {"type": "invalid_request_error", "message": "request exceeds the context window: prompt (116481 tokens) + max tokens (14589) exceeds the context (131072); requests are never truncated."}}';
  assert.deepEqual(parseContextOverflow(strata), { window: 131072, promptTokens: 116481 });
  assert.deepEqual(
    parseContextOverflow(
      "This model's maximum context length is 32768 tokens. However, you requested 33000 tokens (30000 in the messages, 3000 in the completion)."
    ),
    { window: 32768, promptTokens: 3e4 }
  );
  assert.deepEqual(
    parseContextOverflow('{"error":{"code":400,"message":"the request exceeds the available context size","n_prompt_tokens":9000,"n_ctx":8192}}'),
    { window: 8192, promptTokens: 9e3 }
  );
  assert.deepEqual(parseContextOverflow("prompt is too long: 210000 tokens > 200000 maximum"), { window: 2e5, promptTokens: 21e4 });
  assert.equal(parseContextOverflow("API request failed (400 BAD REQUEST): invalid tool schema"), void 0);
});
(0, import_node_test.test)("after an overflow, the next request is sized to fit the window", () => {
  const key = "test|fit";
  const limits = learnFromOverflow(key, { window: 131072, promptTokens: 116481 }, 3e5, 0);
  assert.equal(limits.window, 131072);
  const fit = fitRequest(getContextLimits(key, 0), 14589, 1e4, 24e4);
  assert.equal(fit.maxTokens, 14589);
  const estPromptTokens = (fit.budgetChars + 1e4) / (3e5 / 116481);
  assert.ok(estPromptTokens + 14589 < 131072, `estimated ${estPromptTokens}`);
});
(0, import_node_test.test)("a configured window is used before any error, and a huge maxTokens gives way in a small window", () => {
  const limits = getContextLimits("test|small", 8192);
  const fit = fitRequest(limits, 16384, 0, 24e4);
  assert.ok(fit.maxTokens < 8192 && fit.maxTokens >= 1024);
  assert.ok(fit.budgetChars > 0 && fit.budgetChars < 24e4);
  assert.equal(outputRoom(limits, 2.8 * 5e3, 4096), 8192 - 5e3 - 1024);
  assert.equal(outputRoom(limits, 2.8 * 7800, 4096), void 0);
});
(0, import_node_test.test)("the size budget also trims old write_file contents and recent outputs when it has to", () => {
  const bigFile = "x = 1\n".repeat(2e4);
  const history = [
    { role: "system", content: "sys" },
    { role: "user", content: "go" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "w1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "a.py", content: bigFile }) } }]
    },
    { role: "tool", tool_call_id: "w1", name: "write_file", content: "Created a.py" },
    ...[1, 2, 3].flatMap((n) => [
      { role: "assistant", content: null, tool_calls: [{ id: `c${n}`, type: "function", function: { name: "execute_command", arguments: '{"command":"python t.py"}' } }] },
      { role: "tool", tool_call_id: `c${n}`, name: "execute_command", content: `run ${n}
` + "y".repeat(4e4) }
    ])
  ];
  const out = prepareMessagesForApi(history, 6e4);
  assert.ok(requestChars(out) < 7e4, `still ${requestChars(out)}`);
  const args = JSON.parse(out[2].tool_calls[0].function.arguments);
  assert.equal(args.path, "a.py");
  assert.match(args.content, /^\[Note from the extension: \d+ characters not shown here.*ran with its full text/);
  assert.doesNotMatch(args.content, /x = 1/);
  assert.equal(out[out.length - 1].content, history[history.length - 1].content);
});
function longTask(steps) {
  const h = [
    { role: "system", content: "You are a coding assistant." },
    { role: "user", content: "Fix the hourglass flip." }
  ];
  for (let i = 0; i < steps; i++) {
    const id = `call_${i}`;
    const name = i % 3 === 0 ? "write_file" : "execute_command";
    const args = name === "write_file" ? { path: `f${i % 7}.js`, content: "x".repeat(3e3) } : { command: `node - <<'EOF'
${"y".repeat(3e3)}
EOF` };
    h.push({ role: "assistant", content: `Step ${i}: ` + "reasoning ".repeat(20), tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
    h.push({ role: "tool", tool_call_id: id, name, content: "out ".repeat(1500) });
  }
  return h;
}
function checkPairs(msgs) {
  const open = /* @__PURE__ */ new Set();
  for (const m of msgs) {
    if (m.role === "assistant") for (const c of m.tool_calls || []) open.add(c.id);
    if (m.role === "tool") assert.ok(open.has(m.tool_call_id), `tool result ${m.tool_call_id} has no call before it`);
  }
}
(0, import_node_test.test)("old inline scripts sent to execute_command are shortened like old file contents", () => {
  const out = prepareMessagesForApi(longTask(30), 6e4);
  const firstCmd = out.find((m) => m.tool_calls?.[0]?.function.name === "execute_command");
  assert.match(firstCmd.tool_calls[0].function.arguments, /characters not shown here to save context/);
  const last = out.filter((m) => m.role === "assistant").pop();
  assert.doesNotMatch(last.tool_calls[0].function.arguments, /not shown here/);
});
(0, import_node_test.test)("a task too long to fit even shortened drops its oldest steps whole and keeps the request", () => {
  const history = longTask(300);
  const budget = 1e5;
  const out = prepareMessagesForApi(history, budget);
  const total = out.reduce((n, m) => n + (m.content || "").length + (m.tool_calls || []).reduce((k, c) => k + c.function.arguments.length, 0), 0);
  assert.ok(total <= budget, `still ${total} chars`);
  assert.equal(out[0].role, "system");
  assert.equal(out[1].role, "user");
  assert.match(out[1].content, /^Fix the hourglass flip\./);
  assert.match(out[1].content, /earlier message\(s\) of this conversation were removed/);
  assert.match(out[1].content, /Those steps changed: f0\.js/);
  checkPairs(out);
  assert.equal(out[out.length - 1].tool_call_id, "call_299");
  assert.equal(history.length, 602, "the stored history is untouched");
});
(0, import_node_test.test)("a fix request from the review counts as the task, not as a nudge", () => {
  const history = longTask(200);
  history.push({ role: "user", content: "[Automatic message from the extension's review, not the user - round 1] Fix these." });
  history.push(...longTask(200).slice(2).map((m) => ({ ...m, tool_call_id: m.tool_call_id && "b" + m.tool_call_id, tool_calls: m.tool_calls?.map((c) => ({ ...c, id: "b" + c.id })) })));
  const out = prepareMessagesForApi(history, 1e5);
  assert.match(out[1].content, /^\[Automatic message from the extension's review/);
  checkPairs(out);
});
(0, import_node_test.test)("a tool call that copies a context placeholder is recognised, so it is never run", () => {
  const copiedFile = JSON.stringify({ path: "_probe.js", content: "const fs = require('fs');\n[\u2026 2351 characters removed to save context]" });
  const copiedCommand = JSON.stringify({ command: "node - <<'EOF'\nconst a = 1;\n[\u2026 1494 characters removed to save context]\nEOF" });
  const copiedNew = JSON.stringify({ path: "a.js", content: argumentPlaceholder(3e3) });
  const copiedOutputNote = JSON.stringify({ content: "x\n[\u2026 900 characters of this older tool output removed to save context. Run the tool again if you need it.]" });
  for (const a of [copiedFile, copiedCommand, copiedNew, copiedOutputNote]) assert.ok(containsContextPlaceholder(a), a);
  const real = JSON.stringify({
    path: "src/contextManager.ts",
    content: "m.content = `[\u2026 ${removed} characters of this ${why} tool output removed to save context.]`;\nconst n = 12;"
  });
  assert.ok(!containsContextPlaceholder(real));
  assert.ok(!containsContextPlaceholder(JSON.stringify({ command: "python t.py" })));
});
(0, import_node_test.test)("every placeholder the history trimming writes is one the guard catches", () => {
  const history = longTask(300);
  const out = prepareMessagesForApi(history, 1e5);
  const notes = out.flatMap((m) => [m.content || "", ...(m.tool_calls || []).map((c) => c.function.arguments)]).filter((t) => /not shown|to save context/.test(t));
  assert.ok(notes.length > 0);
  for (const t of notes) assert.ok(containsContextPlaceholder(t) || /earlier message\(s\) of this conversation were removed|this copy was removed|reply \(\d+ characters\) is not shown/.test(t), t.slice(0, 200));
});
