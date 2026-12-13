import { log, logError } from './logger';

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const LIST_TIMEOUT_MS = 15000;

/** What the models request needs: the connection fields of setup.json (possibly not saved yet). */
export interface ModelListConnection {
  provider: 'openai' | 'anthropic';
  baseUrl?: string;
  apiKey?: string;
  anthropicBaseUrl?: string;
  anthropicApiKey?: string;
  anthropicAuthToken?: string;
}

/**
 * Asks the configured endpoint which models it serves: GET {baseUrl}/models for an OpenAI-compatible server,
 * GET {anthropicBaseUrl}/v1/models for Anthropic. It goes to the same server as the chat requests, nowhere else.
 * Returns the model ids, sorted; throws with a readable message when the server can't be asked or refuses.
 */
export async function listAvailableModels(conn: ModelListConnection): Promise<string[]> {
  let url: string;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (conn.provider === 'anthropic') {
    const base = (conn.anthropicBaseUrl || DEFAULT_ANTHROPIC_BASE_URL).trim().replace(/\/+$/, '');
    url = `${base}/v1/models?limit=1000`;
    headers['anthropic-version'] = ANTHROPIC_VERSION;
    if (conn.anthropicAuthToken) headers['authorization'] = `Bearer ${conn.anthropicAuthToken}`;
    else if (conn.anthropicApiKey) headers['x-api-key'] = conn.anthropicApiKey;
    else throw new Error('Set an Anthropic API key or auth token first.');
  } else {
    const base = (conn.baseUrl || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('Set the API base URL first (e.g. http://localhost:1234/v1).');
    url = `${base}/models`;
    if (conn.apiKey) headers['Authorization'] = `Bearer ${conn.apiKey}`;
  }

  log(`GET ${url} (list models)`);
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  } catch (err: any) {
    const reason = err?.name === 'TimeoutError' ? `no answer within ${LIST_TIMEOUT_MS / 1000}s` : err?.cause?.message || err?.message || String(err);
    logError(`Listing models failed: ${reason}`);
    throw new Error(`Could not reach ${url}: ${reason}`);
  }
  const text = await res.text();
  if (!res.ok) {
    logError(`Listing models failed: HTTP ${res.status} ${text.slice(0, 500)}`);
    throw new Error(`${url} answered HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  }
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${url} did not return JSON.`);
  }
  // OpenAI and Anthropic: { data: [{ id }] }. Some local servers (e.g. Ollama's /api/tags style): { models: [{ name }] }.
  const items: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : [];
  const ids = items
    .map((m) => (typeof m === 'string' ? m : m?.id ?? m?.name ?? m?.model))
    .filter((id): id is string => typeof id === 'string' && id.trim() !== '');
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}
