import { readSetupConfig, getSetupFilePath, SetupConfig } from './setupConfig';
import { log, logError } from './logger';
import { anthropicChatCompletion } from './anthropicClient';
import {
  ChatMessage,
  ImageAttachment,
  ToolDefinition,
  CompletionResult,
  TransientApiError,
  StoppedError,
  isTransientStatus,
  parseRetryAfter,
  linkAbort,
} from './types';

export type { ChatMessage, ToolDefinition, CompletionResult } from './types';

// Waits before each retry of a transient failure (502, 503, 429, dropped connection);
// the last value repeats. With the default 6 retries that's ~2 minutes in all,
// enough to ride out a gateway whose upstream model is restarting.
const RETRY_DELAYS_SEC = [2, 5, 10, 20, 30];
const MAX_RETRY_AFTER_SEC = 60;

/** Called before each retry wait so the UI can show that the request is being retried, not stuck. */
export type RetryNotifier = (info: { attempt: number; maxRetries: number; waitSec: number; reason: string }) => void;


/**
 * Sends a single chat completion request. This is the ONLY network call this
 * extension ever makes (aside from any MCP servers you've configured, and the
 * model list in modelList.ts, which asks the same server), and it only ever
 * goes to the base URL read from ~/.lca/setup.json. No
 * telemetry, no update checks, no other endpoints of any kind.
 *
 * Routes to the OpenAI-compatible or Anthropic implementation based on
 * "provider" in setup.json — the rest of the extension (agentLoop, tool
 * dispatch, UI) works with the same ChatMessage/ToolDefinition shape
 * regardless of which provider is active.
 */
export async function chatCompletion(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  opts: {
    onRetry?: RetryNotifier;
    maxTokens?: number;
    /** Another model on the same server (e.g. the reviewer's). */
    model?: string;
    /** The user's Stop: aborts the request in flight and any retry wait. */
    signal?: AbortSignal;
  } = {}
): Promise<CompletionResult> {
  const { onRetry } = opts;
  const baseCfg = readSetupConfig();
  // A one-off larger output budget (e.g. after a thinking model ran out) without touching setup.json.
  let cfg = opts.maxTokens ? { ...baseCfg, maxTokens: opts.maxTokens } : baseCfg;
  if (opts.model) cfg = cfg.provider === 'anthropic' ? { ...cfg, anthropicModel: opts.model } : { ...cfg, model: opts.model };
  const effectiveTools = cfg.toolsEnabled ? tools : [];
  const startedAt = Date.now();

  for (let attempt = 0; ; attempt++) {
    try {
      if (opts.signal?.aborted) throw new StoppedError();
      if (cfg.provider === 'anthropic') {
        return await anthropicChatCompletion(messages, effectiveTools, cfg, opts.signal);
      }
      return await openaiCompatibleChatCompletion(messages, effectiveTools, cfg, opts.signal);
    } catch (err) {
      if (!(err instanceof TransientApiError)) throw err;
      if (attempt >= cfg.maxRetries) {
        if (attempt === 0) throw err;
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        throw new TransientApiError(
          `${err.message}\n\nThe server kept failing for ${elapsedSec}s (${attempt + 1} attempts), so it looks down ` +
            'or overloaded rather than briefly unavailable - this is a server-side problem, not your request. Your ' +
            'conversation is kept: send "continue" once the server is back. To wait longer automatically, raise ' +
            `"maxRetries" (now ${cfg.maxRetries}) in ${getSetupFilePath()}.`
        );
      }
      const waitSec = Math.min(err.retryAfterSec ?? RETRY_DELAYS_SEC[Math.min(attempt, RETRY_DELAYS_SEC.length - 1)], MAX_RETRY_AFTER_SEC);
      const reason = err.message.split('\n')[0].slice(0, 200);
      log(`Transient API failure (${reason}); retry ${attempt + 1}/${cfg.maxRetries} in ${waitSec}s.`);
      onRetry?.({ attempt: attempt + 1, maxRetries: cfg.maxRetries, waitSec, reason });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitSec * 1000);
        opts.signal?.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
      });
    }
  }
}

const PICTURES_NOTE =
  '[Pictures that came with the tool result(s) above, attached by the extension - not a message from the user.]';

function imageParts(images: ImageAttachment[]): any[] {
  return images.flatMap((im) => [
    { type: 'text', text: im.caption },
    { type: 'image_url', image_url: { url: `data:${im.mediaType};base64,${im.data}` } },
  ]);
}

/**
 * The request's messages as OpenAI-compatible servers take them. Tool messages there can only carry text, so
 * pictures that came with tool results go in a user message right after the last of those results (joined to
 * the next user message if there is one). Fields of our own (images, synthetic, compaction) are left out.
 */
export function toOpenAIWire(messages: ChatMessage[]): any[] {
  const out: any[] = [];
  let pending: ImageAttachment[] = [];
  for (const m of messages) {
    const { images, synthetic, compaction, ...rest } = m;
    void synthetic;
    void compaction;
    if (m.role !== 'tool' && pending.length) {
      const parts = [{ type: 'text', text: PICTURES_NOTE }, ...imageParts(pending)];
      pending = [];
      if (m.role === 'user') {
        out.push({ ...rest, content: [...parts, { type: 'text', text: m.content || '' }, ...imageParts(images || [])] });
        continue;
      }
      out.push({ role: 'user', content: parts });
    }
    if (m.role === 'tool' && images?.length) pending.push(...images);
    if (m.role === 'user' && images?.length) {
      out.push({ ...rest, content: [{ type: 'text', text: m.content || '' }, ...imageParts(images)] });
      continue;
    }
    out.push(rest);
  }
  if (pending.length) out.push({ role: 'user', content: [{ type: 'text', text: PICTURES_NOTE }, ...imageParts(pending)] });
  return out;
}

async function openaiCompatibleChatCompletion(
  messages: ChatMessage[],
  effectiveTools: ToolDefinition[],
  cfg: SetupConfig,
  signal?: AbortSignal
): Promise<CompletionResult> {
  const { baseUrl, apiKey, model, temperature, maxTokens, toolsEnabled } = cfg;

  if (!baseUrl) {
    const message = `No API base URL configured. Edit ${getSetupFilePath()} and set "baseUrl" to your OpenAI-compatible endpoint, e.g. http://localhost:1234/v1 for a local server.`;
    logError(message);
    throw new Error(message);
  }

  const url = `${baseUrl}/chat/completions`;

  if (maxTokens > 100000) {
    log(
      `Warning: "maxTokens" is ${maxTokens}, which is unusually high for a max OUTPUT token limit - most servers ` +
        'cap this far lower and will reject the request outright if exceeded. If this request fails, try lowering ' +
        '"maxTokens" in setup.json (e.g. to 4096 or 8192).'
    );
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }

  const body = {
    model,
    messages: toOpenAIWire(messages),
    tools: effectiveTools.length ? effectiveTools : undefined,
    tool_choice: effectiveTools.length ? 'auto' : undefined,
    temperature,
    max_tokens: maxTokens,
    stream: false,
    ...cfg.extraBody,
  };

  log(
    `POST ${url} | model=${model} | messages=${messages.length} | tools=${effectiveTools.length}${toolsEnabled ? '' : ' (tools disabled in setup.json)'} | provider=openai`
  );
  const bodyText = JSON.stringify(body);
  const logged = bodyText.replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g, (u) => `[picture, ${u.length} chars]`);
  log(`Request body: ${logged.slice(0, 4000)}${logged.length > 4000 ? ' ...(truncated)' : ''}`);

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), cfg.requestTimeoutSec * 1000);
  linkAbort(signal, controller);

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: bodyText,
      signal: controller.signal,
    });
  } catch (err: any) {
    if (signal?.aborted) throw new StoppedError();
    const isTimeout = err?.name === 'AbortError';
    const message = isTimeout
      ? `Request to ${url} timed out after ${cfg.requestTimeoutSec}s with no response from the server. Large prompts on a local model can be slow; raise "requestTimeoutSec" in ${getSetupFilePath()} if needed.`
      : `Could not reach ${url}. Check that "baseUrl" in ${getSetupFilePath()} is correct and the server is running. (${err.message})`;
    logError('chatCompletion: fetch failed', err);
    // A timeout already waited the full requestTimeoutSec, so don't repeat it; a dropped connection is worth a retry.
    throw isTimeout ? new Error(message) : new TransientApiError(message);
  } finally {
    clearTimeout(timeoutHandle);
  }

  let rawText: string;
  try {
    rawText = await response.text();
  } catch (err) {
    if (signal?.aborted) throw new StoppedError();
    throw err;
  }
  log(`Response: ${response.status} ${response.statusText}, ${rawText.length} bytes`);
  log(`Response body: ${rawText.slice(0, 4000)}${rawText.length > 4000 ? ' ...(truncated)' : ''}`);

  if (!response.ok) {
    logError(`API request failed (${response.status} ${response.statusText})`, rawText.slice(0, 2000));
    const message = `API request failed (${response.status} ${response.statusText}): ${rawText.slice(0, 800)}`;
    throw isTransientStatus(response.status)
      ? new TransientApiError(message, parseRetryAfter(response.headers.get('retry-after')))
      : new Error(message);
  }

  let data: any;
  try {
    data = JSON.parse(rawText);
  } catch {
    // Some OpenAI-compatible servers stream Server-Sent Events even when
    // "stream": false is requested. Fall back to parsing that format instead
    // of failing outright.
    if (rawText.trim().startsWith('data:')) {
      log('Response was SSE-formatted despite stream:false; reassembling.');
      return { message: parseSSEToMessage(rawText) };
    }
    logError('Response body was not valid JSON', rawText.slice(0, 2000));
    throw new Error(`API returned a response that isn't valid JSON: ${rawText.slice(0, 300)}`);
  }

  const choice = data.choices?.[0];
  if (!choice || !choice.message) {
    logError('Response JSON had no choices[0].message', rawText.slice(0, 2000));
    throw new Error('API response did not contain a valid choice/message.');
  }
  return {
    message: choice.message,
    finishReason: choice.finish_reason || undefined,
    servedModel: typeof data.model === 'string' ? data.model : undefined,
  };
}

/**
 * Reconstructs a full chat message from a stream of SSE "data: {...}" chunks
 * in the standard OpenAI chat.completion.chunk shape, accumulating streamed
 * content and (possibly fragmented) tool_calls into one final message.
 */
function parseSSEToMessage(text: string): ChatMessage {
  let content = '';
  let role = 'assistant';
  const toolCalls = new Map<number, { id?: string; type?: string; name: string; args: string }>();

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;

    let json: any;
    try {
      json = JSON.parse(payload);
    } catch {
      continue;
    }

    const delta = json.choices?.[0]?.delta;
    if (!delta) continue;

    if (delta.role) role = delta.role;
    if (typeof delta.content === 'string') content += delta.content;

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === 'number' ? tc.index : 0;
        const existing = toolCalls.get(idx) || { name: '', args: '' };
        if (tc.id) existing.id = tc.id;
        if (tc.type) existing.type = tc.type;
        if (tc.function?.name) existing.name += tc.function.name;
        if (tc.function?.arguments) existing.args += tc.function.arguments;
        toolCalls.set(idx, existing);
      }
    }
  }

  const tool_calls = toolCalls.size
    ? Array.from(toolCalls.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => ({
          id: v.id || '',
          type: v.type || 'function',
          function: { name: v.name, arguments: v.args },
        }))
    : undefined;

  return { role: role as ChatMessage['role'], content: content || null, tool_calls };
}
