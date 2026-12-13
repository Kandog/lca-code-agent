/** A picture attached to a message (e.g. a PDF page from inspect_pdf), sent only to models that accept images. */
export interface ImageAttachment {
  mediaType: 'image/png' | 'image/jpeg';
  /** Base64, without a data: prefix. */
  data: string;
  /** What the picture is, e.g. "orgchart.pdf page 1 (1188 x 918 px)". */
  caption: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  /**
   * Pictures that go with this message (a tool result). Kept out of saved sessions; only the most recent ones are
   * sent, and only when the model takes images (see vision.ts).
   */
  images?: ImageAttachment[];
  tool_calls?: any[];
  tool_call_id?: string;
  name?: string;
  /** Extension-generated message (e.g. an automatic "continue" nudge). Never sent as-is and hidden when replaying a chat. */
  synthetic?: boolean;
  /**
   * A hand-off note that replaced everything before it (compaction.ts): only the system message and the
   * messages from the latest such note on are sent to the model. The full history is still kept.
   */
  compaction?: boolean;
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, any>;
  };
}

/** A failed API call that may succeed if simply sent again (429, 5xx gateway errors, a dropped connection). */
export class TransientApiError extends Error {
  constructor(message: string, readonly retryAfterSec?: number) {
    super(message);
    this.name = 'TransientApiError';
  }
}

/** The user pressed Stop while a request was in flight. */
export class StoppedError extends Error {
  constructor() {
    super('Stopped by the user.');
    this.name = 'StoppedError';
  }
}

/** Aborts `controller` when `signal` does (the user's Stop), and says whether it already has. */
export function linkAbort(signal: AbortSignal | undefined, controller: AbortController): void {
  if (!signal) return;
  if (signal.aborted) controller.abort();
  else signal.addEventListener('abort', () => controller.abort(), { once: true });
}

/** HTTP statuses worth retrying: rate limiting and temporary server/gateway failures. */
export function isTransientStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/** Seconds from a numeric Retry-After header, if present and sane. */
export function parseRetryAfter(header: string | null): number | undefined {
  const sec = header ? Number(header) : NaN;
  return Number.isFinite(sec) && sec >= 0 ? sec : undefined;
}

export interface CompletionResult {
  message: ChatMessage;
  /** Why generation stopped, as reported by the server ("stop", "length", "tool_calls", "max_tokens", ...), if known. */
  finishReason?: string;
  /** The model that actually served the reply, as reported by the server (differs from the requested one behind routers like "openrouter/free"). */
  servedModel?: string;
}
