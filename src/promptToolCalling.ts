import { ToolDefinition } from './types';

export interface PromptToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ParsedPromptResponse {
  cleanText: string | null;
  toolCalls: PromptToolCall[];
}

const TOOL_CALL_REGEX = /<tool_call\s+name="([^"]+)"\s*>([\s\S]*?)<\/tool_call>/g;
// Hermes/Qwen-style: <tool_call>{"name": "...", "arguments": {...}}</tool_call>. Models trained on
// this format sometimes emit it as plain text when the server fails to parse it into a native call.
const HERMES_TOOL_CALL_REGEX = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g;
// Qwen3-Coder / Qwen3.5+ XML style:
//   <tool_call><function=read_file><parameter=path>main.py</parameter></function></tool_call>
// The outer <tool_call> tags are sometimes dropped, so they're optional here.
const XML_TOOL_CALL_REGEX = /(?:<tool_call>\s*)?<function=([^>\s]+)\s*>([\s\S]*?)<\/function>(?:\s*<\/tool_call>)?/g;
const XML_PARAM_REGEX = /<parameter=([^>\s]+)\s*>([\s\S]*?)<\/parameter>/g;

let counter = 0;

/**
 * JSON.parse, but forgiving the slips models make when they write a call as text: text after the first complete
 * object (seen: GPT-5.2 writing `{"name":...,"arguments":{...}}}` with one brace too many). The object itself
 * must still be valid JSON. Returns undefined when it is not.
 */
export function parseLooseJsonObject(text: string): any {
  const s = text.trim();
  try {
    return JSON.parse(s);
  } catch {
    /* try the first complete object below */
  }
  const start = s.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      // Only stray closing braces or brackets may follow.
      if (!/^[\s}\]]*$/.test(s.slice(i + 1))) return undefined;
      try {
        return JSON.parse(s.slice(start, i + 1));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** True when a reply contains what looks like a tool call written as text (whether or not it could be read). */
export function looksLikeTextToolCall(text: string | null | undefined): boolean {
  return !!text && /<tool_call\b|<function=[^>\s]+>/.test(text);
}

/**
 * XML-style parameter values are raw text, so convert each one to the type
 * the tool's schema declares (e.g. "50" -> 50 for an integer). Values for
 * string parameters, or unknown ones, stay strings.
 */
function coerceXmlParam(raw: string, schema: any): any {
  // The model puts each value on its own line(s); drop just that one wrapping newline.
  const value = raw.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
  const type = schema?.type;
  if (!type || type === 'string') return value;
  try {
    return JSON.parse(value.trim());
  } catch {
    return value;
  }
}

/**
 * Extracts <tool_call name="..."> ... </tool_call> blocks from a model's
 * plain-text reply and converts them into the same {id, type, function}
 * shape native tool_calls use, so the rest of the agent loop (approval,
 * diff preview, MCP dispatch, plan tracking) doesn't need to know or care
 * whether a call came from native function-calling or this text fallback.
 */
export function parsePromptToolCalls(text: string, tools: ToolDefinition[] = []): ParsedPromptResponse {
  const toolCalls: PromptToolCall[] = [];

  for (const match of text.matchAll(TOOL_CALL_REGEX)) {
    const name = match[1];
    const rawArgs = match[2].trim();
    let argsJson = '{}';
    const loose = rawArgs ? parseLooseJsonObject(rawArgs) : {};
    if (loose !== undefined) {
      argsJson = JSON.stringify(loose);
    } else {
      // Keep the raw text as a best-effort fallback; downstream JSON.parse
      // will fail gracefully and the tool will just report empty args
      // rather than the whole turn crashing.
      argsJson = rawArgs || '{}';
    }
    counter++;
    toolCalls.push({
      id: `prompt_call_${Date.now()}_${counter}`,
      type: 'function',
      function: { name, arguments: argsJson },
    });
  }

  for (const match of text.matchAll(HERMES_TOOL_CALL_REGEX)) {
    const parsed = parseLooseJsonObject(match[1]);
    if (!parsed || typeof parsed.name !== 'string') continue;
    const rawArgs = parsed.arguments ?? parsed.parameters ?? {};
    counter++;
    toolCalls.push({
      id: `prompt_call_${Date.now()}_${counter}`,
      type: 'function',
      function: { name: parsed.name, arguments: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs) },
    });
  }

  for (const match of text.matchAll(XML_TOOL_CALL_REGEX)) {
    const name = match[1];
    const props = tools.find((t) => t.function.name === name)?.function.parameters?.properties || {};
    const args: Record<string, any> = {};
    for (const param of match[2].matchAll(XML_PARAM_REGEX)) {
      args[param[1]] = coerceXmlParam(param[2], props[param[1]]);
    }
    counter++;
    toolCalls.push({
      id: `prompt_call_${Date.now()}_${counter}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    });
  }

  const cleanText = text
    .replace(TOOL_CALL_REGEX, '')
    .replace(HERMES_TOOL_CALL_REGEX, '')
    .replace(XML_TOOL_CALL_REGEX, '')
    .trim();
  return { cleanText: cleanText || null, toolCalls };
}

/**
 * Describes the available tools and the exact text format to use for
 * calling them, appended to the system prompt for this turn only (never
 * persisted into the saved conversation history).
 */
export function buildPromptToolInstructions(tools: ToolDefinition[]): string {
  if (!tools.length) return '';

  const toolDocs = tools
    .map((t) => `- ${t.function.name}: ${t.function.description}\n  Parameters (JSON Schema): ${JSON.stringify(t.function.parameters)}`)
    .join('\n');

  return (
    '\n\n## Tool calling (text format)\n' +
    "This server doesn't reliably support native function-calling, so tools must be invoked using this exact " +
    'text format instead of any API-level tool mechanism:\n\n' +
    '<tool_call name="TOOL_NAME">\n{"param1": "value1", "param2": "value2"}\n</tool_call>\n\n' +
    'Rules:\n' +
    "- The content between the tags must be a single valid JSON object matching that tool's parameters exactly.\n" +
    '- You can include multiple <tool_call> blocks in one reply to call several tools at once.\n' +
    '- Only use this format when you actually want to call a tool — for a normal reply, just write plain text ' +
    'with no <tool_call> tags at all.\n' +
    '- Never invent a tool name that is not listed below, and never wrap the JSON in markdown code fences.\n\n' +
    `Available tools:\n${toolDocs}`
  );
}
