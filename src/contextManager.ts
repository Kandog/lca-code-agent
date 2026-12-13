import { ChatMessage } from './types';
import { isCompactionMessage } from './compaction';

/**
 * Builds the message list actually sent to the API from the stored history.
 * The stored history is never modified, so saved sessions keep everything.
 *
 * 1. Only standard fields are sent. Extension-only markers (`synthetic`) and
 *    server extras echoed back on assistant messages (e.g.
 *    `reasoning_content`) are dropped; some servers reject them.
 * 2. Stale reads are hidden. Once a file is edited, every earlier read_file
 *    result for it is out of date. Left in place, the model copies text from
 *    those old reads into its next edit, which then fails with "search text
 *    not found". They're replaced with a short note.
 * 3. Duplicate reads are collapsed: when the same read output appears more
 *    than once, only the latest copy is kept.
 * 4. A size budget is applied. When the conversation gets too long, the
 *    oldest large tool outputs are cut down (the most recent ones are kept),
 *    then the long arguments of older tool calls (file contents, inline
 *    scripts) and older replies, and as a last resort the oldest steps are
 *    dropped whole. Otherwise a local server may truncate the start of the
 *    prompt without saying so, return an empty response, or refuse it.
 */

const EDIT_TOOLS = new Set(['write_file', 'replace_in_file']);
const KEEP_RECENT_TOOL_RESULTS = 8;
// Steps (an assistant message and its tool results) never dropped by the last-resort pass.
const KEEP_RECENT_STEPS = 6;
const FILE_CHANGE_TOOLS = new Set(['write_file', 'replace_in_file', 'delete_file']);
const DEDUPE_TOOLS = new Set(['read_file', 'search_files', 'list_files']);
// Start of the note the agent loop appends to a repeated call's output.
const REPEAT_NOTE_MARKER = '\n\n[Note from the extension: you already made this exact call';

function normPath(p: unknown): string {
  return typeof p === 'string' ? p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase() : '';
}

function clean(m: ChatMessage): ChatMessage {
  const out: ChatMessage = { role: m.role, content: m.content };
  if (m.tool_calls) out.tool_calls = m.tool_calls;
  if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
  if (m.name) out.name = m.name;
  if (m.images?.length) out.images = [...m.images];
  return out;
}

// What one attached picture costs in the context budget, in characters (~1,500 tokens: a page picture of
// about 1568 px, as vision models count it).
export const IMAGE_CHARS = 6000;

function size(m: ChatMessage): number {
  let n = (m.content || '').length;
  if (m.tool_calls) for (const c of m.tool_calls) n += (c.function?.arguments || '').length;
  if (m.images) n += m.images.length * IMAGE_CHARS;
  return n;
}

/**
 * Pictures are sent only with the latest message that has them (older ones would fill the context with pages
 * the model has already seen), and not at all when the model does not take images. Each one taken away leaves
 * a note, so the model knows to ask again.
 */
function limitImages(messages: ChatMessage[], allowed: boolean): void {
  let keep = -1;
  if (allowed) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].images?.length) {
        keep = i;
        break;
      }
    }
  }
  messages.forEach((m, i) => {
    if (!m.images?.length || i === keep) return;
    const count = m.images.length;
    m.content =
      (m.content || '') +
      `\n\n[Note from the extension: ${count} picture(s) came with this result and are not shown here ` +
      (allowed
        ? '(only the latest pictures are kept, to save context). Call the tool again to see them.]'
        : '(pictures are not sent to this model). Work from the text.]');
    delete m.images;
  });
}

/** What an older tool call's long argument (file content, script) is replaced with in the request. */
export function argumentPlaceholder(length: number): string {
  return `[Note from the extension: ${length} characters not shown here to save context. This call ran with its full text; nothing was cut off.]`;
}

// Any of the notes this file leaves in older messages, as a model would copy them into a new call: the
// argument note above, the tool-output note below, and the "… N characters removed to save context" form
// earlier versions used.
const PLACEHOLDER_RE =
  /\[Note from the extension: \d+ characters not shown here|\d+ characters (?:of this [\w ]+ )?(?:removed|not shown)[^\]\n]{0,60}to save context/;

/**
 * Whether a tool call's arguments contain one of the placeholders above. Such a call would write the
 * placeholder into a file or a command instead of real text, so it must not run.
 */
export function containsContextPlaceholder(argumentsJson: string): boolean {
  return PLACEHOLDER_RE.test(argumentsJson);
}

/**
 * What the model still sees: after a hand-off note (compaction.ts) only the system message and the
 * messages from the latest note on; everything before it is summarized in the note.
 */
export function liveMessages(history: ChatMessage[]): ChatMessage[] {
  for (let i = history.length - 1; i > 0; i--) {
    if (isCompactionMessage(history[i])) {
      return history[0].role === 'system' ? [history[0], ...history.slice(i)] : history.slice(i);
    }
  }
  return history;
}

export function prepareMessagesForApi(
  history: ChatMessage[],
  budgetChars: number,
  opts: {
    /** Send pictures (the latest ones); off for models that do not take images, and for hand-off summaries. */
    images?: boolean;
  } = {}
): ChatMessage[] {
  const messages = liveMessages(history).map(clean);
  limitImages(messages, !!opts.images);

  // tool_call_id -> {name, path}
  const calls = new Map<string, { name: string; path: string }>();
  for (const m of messages) {
    for (const c of m.tool_calls || []) {
      let args: any = {};
      try {
        args = c.function?.arguments ? JSON.parse(c.function.arguments) : {};
      } catch {
        /* ignore */
      }
      calls.set(c.id, { name: c.function?.name || '', path: normPath(args?.path) });
    }
  }

  // Stale reads: walk backwards remembering files edited later on.
  const editedLater = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'tool' || !m.tool_call_id) continue;
    const call = calls.get(m.tool_call_id);
    if (!call || !call.path) continue;
    const succeeded = !(m.content || '').startsWith('Error:');
    if (EDIT_TOOLS.has(call.name) && succeeded) {
      editedLater.add(call.path);
    } else if (call.name === 'read_file' && succeeded && editedLater.has(call.path) && (m.content || '').length > 300) {
      m.content =
        `[Output of this earlier read of ${call.path} removed: the file was edited afterwards, so this content is ` +
        'out of date. Use the result of the latest edit, or read_file again.]';
    }
  }

  // Duplicate reads: a model that re-reads the same lines over and over
  // fills its context with copies, pushing out what it actually needs. Keep
  // only the latest copy of identical read output.
  const seenOutputs = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'tool' || !m.tool_call_id) continue;
    const call = calls.get(m.tool_call_id);
    if (!call || !DEDUPE_TOOLS.has(call.name) || (m.content || '').length <= 300) continue;
    const key = `${call.name}\u0000${(m.content || '').split(REPEAT_NOTE_MARKER)[0]}`;
    if (seenOutputs.has(key)) {
      m.content = `[Identical to a later ${call.name} result below; this copy was removed to save context.]`;
    } else {
      seenOutputs.add(key);
    }
  }

  // Size budget, in passes from least to most harmful; each stops as soon as it fits.
  let total = messages.reduce((n, m) => n + size(m), 0);
  if (budgetChars > 0 && total > budgetChars) {
    const toolIdx = messages.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0);
    const assistantIdx = messages.map((m, i) => (m.role === 'assistant' ? i : -1)).filter((i) => i >= 0);
    const shrinkTool = (i: number, keepHead: number, keepTail: number, why: string) => {
      const m = messages[i];
      const text = m.content || '';
      if (text.length < keepHead + keepTail + 300) return;
      const removed = text.length - keepHead - keepTail;
      m.content =
        text.slice(0, keepHead) +
        `\n[… ${removed} characters of this ${why} tool output removed to save context. Run the tool again if you need it.]\n` +
        (keepTail ? text.slice(-keepTail) : '');
      total -= text.length - m.content.length;
    };

    // 1. Older tool outputs (all but the most recent few) down to their first lines.
    for (const i of toolIdx.slice(0, Math.max(0, toolIdx.length - KEEP_RECENT_TOOL_RESULTS))) {
      if (total <= budgetChars) break;
      shrinkTool(i, 300, 0, 'older');
    }
    // 2. Long arguments of older tool calls - whole-file contents sent to write_file/replace_in_file, inline
    //    scripts sent to execute_command - and the text of older replies. Only the call is shortened: what it
    //    did is in its result.
    for (const i of assistantIdx.slice(0, Math.max(0, assistantIdx.length - 2))) {
      if (total <= budgetChars) break;
      const m = messages[i];
      for (const c of m.tool_calls || []) {
        const raw = c.function?.arguments || '';
        if (raw.length < 1000) continue;
        let args: any;
        try {
          args = JSON.parse(raw);
        } catch {
          continue;
        }
        // The whole value is replaced, not cut: a cut-off value looks like a write that went wrong, and
        // models then "repair" it by writing short files that end in the same note.
        for (const k of Object.keys(args ?? {})) {
          if (typeof args[k] === 'string' && args[k].length > 500) {
            args[k] = argumentPlaceholder(args[k].length);
          }
        }
        const shorter = JSON.stringify(args);
        c.function = { ...c.function, arguments: shorter };
        total -= raw.length - shorter.length;
      }
      const text = m.content || '';
      if (text.length > 1500) {
        m.content = text.slice(0, 600) + `\n[Note from the extension: the rest of this earlier reply (${text.length - 600} characters) is not shown, to save context.]`;
        total -= text.length - m.content.length;
      }
    }
    // 3. Recent tool outputs too (except the latest two): keep their start and end, where errors and results are.
    for (const i of toolIdx.slice(0, Math.max(0, toolIdx.length - 2))) {
      if (total <= budgetChars) break;
      shrinkTool(i, 1500, 1500, 'earlier');
    }
    // 4. Everything but the latest tool output down to its first lines.
    for (const i of toolIdx.slice(0, Math.max(0, toolIdx.length - 1))) {
      if (total <= budgetChars) break;
      shrinkTool(i, 300, 0, 'earlier');
    }
    // 5. Last resort: a long task leaves hundreds of steps, and even shortened they outgrow the window.
    if (total > budgetChars) return dropOldestSteps(messages, budgetChars, calls);
  }

  return messages;
}

/**
 * Removes whole steps from the start of the conversation until it fits:
 * the system message and the latest request from the user are kept, and so
 * are the last few steps. Only whole steps go (an assistant message with all
 * of its tool results), so every tool result still follows its call. A note
 * in their place says what was removed and which files those steps changed.
 */
function dropOldestSteps(
  messages: ChatMessage[],
  budgetChars: number,
  calls: Map<string, { name: string; path: string }>
): ChatMessage[] {
  const head = messages[0]?.role === 'system' ? 1 : 0;
  // The request being worked on: the latest user message that isn't one of the extension's "continue" nudges
  // (a review's fix request counts: it says what to do).
  let task = -1;
  for (let i = messages.length - 1; i >= head; i--) {
    if (messages[i].role === 'user' && !/^\[Automatic message from the extension, not the user\]/.test(messages[i].content || '')) {
      task = i;
      break;
    }
  }
  // Where each step starts; the tail kept whole starts at one of these.
  const starts: number[] = [];
  for (let i = head; i < messages.length; i++) if (messages[i].role !== 'tool') starts.push(i);
  const minTail = starts.length > KEEP_RECENT_STEPS ? starts[starts.length - KEEP_RECENT_STEPS] : starts[0] ?? messages.length;

  let total = messages.reduce((n, m) => n + size(m), 0);
  let cut = head;
  for (const s of starts) {
    if (s > minTail || total <= budgetChars) break;
    for (let i = cut; i < s; i++) if (i !== task) total -= size(messages[i]);
    cut = s;
  }
  if (cut === head) return messages;

  const changed = new Set<string>();
  for (let i = head; i < cut; i++) {
    for (const c of messages[i].tool_calls || []) {
      const call = calls.get(c.id);
      if (call && FILE_CHANGE_TOOLS.has(call.name) && call.path) changed.add(call.path);
    }
  }
  const note =
    `[Note from the extension: ${cut - head} earlier message(s) of this conversation were removed so the rest fits ` +
    "the model's context window." +
    (changed.size ? ` Those steps changed: ${[...changed].slice(0, 30).join(', ')}.` : '') +
    ' Read a file again before editing it; do not rely on remembering earlier output.]';
  const out = messages.slice(0, head);
  if (task >= head && task < cut) {
    out.push({ ...messages[task], content: `${messages[task].content || ''}\n\n${note}` });
  } else {
    out.push({ role: 'user', content: note });
  }
  out.push(...messages.slice(cut));
  return mergeAdjacentUserMessages(out);
}

/** Two plain user messages in a row (a note next to the request) become one; some servers reject the pair. */
function mergeAdjacentUserMessages(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    const prev = out[out.length - 1];
    if (prev && prev.role === 'user' && m.role === 'user') {
      out[out.length - 1] = { ...prev, content: `${prev.content || ''}\n\n${m.content || ''}` };
    } else {
      out.push(m);
    }
  }
  return out;
}

/** Characters the request will carry: messages plus tool definitions. */
export function requestChars(messages: ChatMessage[], tools: unknown[] = []): number {
  return messages.reduce((n, m) => n + size(m) + 20, 0) + (tools.length ? JSON.stringify(tools).length : 0);
}

// ---------------------------------------------------------------------------
// Fitting the model's context window
// ---------------------------------------------------------------------------

/**
 * What has been learned about a model's context window. Servers count
 * tokens, the extension counts characters; the ratio between them depends on
 * the text (code and non-English text use far more tokens per character than
 * English prose), so it is measured from the server's own error messages.
 */
export interface ContextLimits {
  /** Total context window in tokens (prompt + output), if known. */
  window?: number;
  /** Characters per token measured for this model (conservative). */
  charsPerToken: number;
  /** After an overflow with no window given: the prompt size (in tokens) to stay under. */
  maxPromptTokens?: number;
}

// Code averages ~3 characters per token; start lower to stay on the safe side until measured.
const DEFAULT_CHARS_PER_TOKEN = 2.8;
// Room left for the server's chat template and counting differences.
const SAFETY_TOKENS = 1024;
const MIN_OUTPUT_TOKENS = 1024;

const limitsByModel = new Map<string, ContextLimits>();

export function getContextLimits(modelKey: string, configuredWindow: number): ContextLimits {
  const learned = limitsByModel.get(modelKey) ?? { charsPerToken: DEFAULT_CHARS_PER_TOKEN };
  return { ...learned, window: learned.window ?? (configuredWindow > 0 ? configuredWindow : undefined) };
}

export interface ContextOverflow {
  window?: number;
  promptTokens?: number;
}

/**
 * Recognises a "request is larger than the context window" error from the
 * common servers (vLLM, llama.cpp, LM Studio, OpenAI, Anthropic, proxies)
 * and pulls out the numbers it gives.
 */
export function parseContextOverflow(message: string): ContextOverflow | undefined {
  if (
    !/context (window|length|size)|maximum context|n_ctx|exceed[^.]{0,40}context|prompt is too long|too many tokens|context_length_exceeded/i.test(
      message
    )
  ) {
    return undefined;
  }
  const num = (re: RegExp) => {
    const m = message.match(re);
    return m ? Number(m.slice(1).find((g) => g !== undefined)) : undefined;
  };
  return {
    window: num(
      /exceeds the context \((\d+)\)|maximum context length is (\d+)|"n_ctx"\s*:\s*(\d+)|n_ctx[ =:]+(\d+)|context (?:window|length|size) (?:of|is) (\d+)|>\s*(\d+) maximum/i
    ),
    promptTokens: num(
      /prompt \((\d+) tokens\)|\((\d+) in the messages|"n_prompt_tokens"\s*:\s*(\d+)|prompt is too long: (\d+) tokens|has (\d+) input tokens|messages resulted in (\d+) tokens/i
    ),
  };
}

/**
 * Learns from an overflow error. `sentChars` is requestChars() of the
 * request that failed. Returns what is now known.
 */
export function learnFromOverflow(modelKey: string, overflow: ContextOverflow, sentChars: number, configuredWindow: number): ContextLimits {
  const limits = getContextLimits(modelKey, configuredWindow);
  if (overflow.window) limits.window = overflow.window;
  if (overflow.promptTokens && sentChars > 0) {
    // Measured, with a 10% margin.
    limits.charsPerToken = Math.min(6, Math.max(0.8, (sentChars / overflow.promptTokens) * 0.9));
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

export interface RequestFit {
  /** Character budget to pass to prepareMessagesForApi (0 = no limit from the window). */
  budgetChars: number;
  /** Output tokens for this request; lower than asked for when the prompt can't shrink enough. */
  maxTokens: number;
}

/**
 * Works out how big the prompt may be so prompt + output fits the window.
 * `fixedChars` is what can't be trimmed (tool definitions).
 */
export function fitRequest(limits: ContextLimits, maxTokens: number, fixedChars: number, userBudgetChars: number): RequestFit {
  const cap = (n: number) => (userBudgetChars > 0 ? Math.min(userBudgetChars, n) : n);
  let promptTokens: number | undefined;
  if (limits.window) promptTokens = limits.window - maxTokens - SAFETY_TOKENS;
  if (limits.maxPromptTokens) promptTokens = Math.min(promptTokens ?? Infinity, limits.maxPromptTokens);
  if (promptTokens === undefined) return { budgetChars: userBudgetChars, maxTokens };
  // A tiny window with a large maxTokens: give the prompt at least half and the output the rest.
  if (limits.window && promptTokens < limits.window / 2) {
    promptTokens = Math.floor(limits.window / 2);
    maxTokens = Math.max(MIN_OUTPUT_TOKENS, limits.window - promptTokens - SAFETY_TOKENS);
  }
  return { budgetChars: cap(Math.max(4000, Math.floor(promptTokens * limits.charsPerToken) - fixedChars)), maxTokens };
}

/**
 * When the trimmed prompt is still too big for the window (it is mostly the
 * latest messages, which are never cut), the output budget has to give
 * instead. Returns the output tokens that fit, or undefined when not even
 * MIN_OUTPUT_TOKENS fit.
 */
export function outputRoom(limits: ContextLimits, promptChars: number, maxTokens: number): number | undefined {
  if (!limits.window) return maxTokens;
  const room = limits.window - Math.ceil(promptChars / limits.charsPerToken) - SAFETY_TOKENS;
  if (room >= maxTokens) return maxTokens;
  return room >= MIN_OUTPUT_TOKENS ? room : undefined;
}
