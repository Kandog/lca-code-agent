import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export type Provider = 'openai' | 'anthropic';
export type ToolCallStyle = 'native' | 'prompt';
/** When the independent reviewer tests the main agent's code changes. */
export type ReviewMode = 'off' | 'on-finish' | 'always';
export type ReviewSeverity = 'low' | 'medium' | 'high' | 'critical';
/** Whether a big request is split into tasks that each run in a fresh conversation (taskRunner.ts). */
export type TaskMode = 'auto' | 'command' | 'off';
export type ImageInput = 'auto' | 'on' | 'off';

export interface SetupConfig {
  provider: Provider;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  autoApprove: boolean;
  toolsEnabled: boolean;
  toolCallStyle: ToolCallStyle;
  executeCommandEnabled: boolean;
  blockRiskyCommands: boolean;
  /** false (default): commands that look like they reach the network are refused outright. true: they need approval instead. */
  allowNetworkCommands: boolean;
  /** Before the first change in a project with no git repository, create one and commit the current files as a baseline. */
  autoGitSnapshot: boolean;
  /** After every change the agent makes (edit, delete, or a command that changed files), commit it to local git. */
  gitCheckpoints: boolean;
  /**
   * Run without asking: read-only commands, the agent's own scratch files and scripts, and the project's
   * programs/tests. Edits to the user's files and commands that change them still ask.
   */
  autoApproveChecks: boolean;
  codeOnlyScope: boolean;
  maxAgentSteps: number;
  requestTimeoutSec: number;
  /** How many times to resend a request that failed transiently (502/503/504/429, dropped connection). 0 = never. */
  maxRetries: number;
  contextBudgetChars: number;
  /** The model's total context window in tokens (prompt + output). 0 = unknown: learned from the server's first "too big" error. */
  contextWindowTokens: number;
  autoContinue: boolean;
  editDiagnostics: boolean;
  mcpServers: Record<string, McpServerConfig>;
  /** Extra top-level fields merged into every API request body, for server-specific options (e.g. turning off a model's thinking). */
  extraBody: Record<string, any>;
  /**
   * 'on-finish': after a turn that finished with a non-trivial code change, a separate reviewer agent tests it
   * and bugs it can prove (a reproduction that fails) go back to the main agent to fix. 'always': also small
   * changes. 'off': never.
   */
  reviewMode: ReviewMode;
  /** Model for the reviewer; '' = the same model as the main agent. A different model misses different things. */
  reviewerModel: string;
  /** Review passes (and fix turns) per task before the remaining bugs are reported to the user. */
  maxReviewRounds: number;
  /** 'on-finish' skips changes smaller than this many added+removed lines. */
  reviewMinChangedLines: number;
  /** Findings below this severity are listed for the user but never sent to the main agent to fix. */
  reviewMinSeverity: ReviewSeverity;
  /** Model calls the reviewer may make per pass. */
  reviewMaxSteps: number;
  /** Run installed offline security scanners (bandit; semgrep with a local rules file) and a secret scan of the diff. */
  securityScanners: boolean;
  /** The project's own check (e.g. "pytest -q", "npm test"), run after a turn or task that changed code. '' = none. */
  verifyCommand: string;
  verifyTimeoutSec: number;
  /** How many times a failing verifyCommand is sent back to the agent to fix. 0 = only report it. */
  verifyFixAttempts: number;
  /** Summarize the conversation into a hand-off note when it nears the context window, then continue from the note. */
  autoCompact: boolean;
  /** How full the context budget may get, in percent, before compacting. */
  compactAtPercent: number;
  /**
   * 'auto': the agent may hand a big request to the task runner (each task in its own fresh conversation).
   * 'command': only when the user types /tasks. 'off': never.
   */
  taskMode: TaskMode;
  /**
   * Pictures for the model (inspect_pdf's page images). 'auto': send them, and stop for this model if the server
   * rejects them. 'on': always send. 'off': never; tools describe pages as text only.
   */
  imageInput: ImageInput;
  /** The "browser" tool: a headless Edge/Chrome the agent uses to test web apps. */
  browserEnabled: boolean;
  /** Program file of the browser; empty = find Edge, Chrome or Chromium. */
  browserPath: string;
  anthropicBaseUrl: string;
  anthropicApiKey: string;
  anthropicAuthToken: string;
  anthropicModel: string;
}

export const DEFAULT_SETUP_CONFIG: SetupConfig = {
  provider: 'openai',
  baseUrl: '',
  apiKey: '',
  model: 'gpt-4o-mini',
  temperature: 0.2,
  maxTokens: 4096,
  autoApprove: false,
  toolsEnabled: true,
  toolCallStyle: 'native',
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
  contextBudgetChars: 240000,
  contextWindowTokens: 0,
  autoContinue: true,
  editDiagnostics: true,
  mcpServers: {},
  extraBody: {},
  reviewMode: 'off',
  reviewerModel: '',
  maxReviewRounds: 3,
  reviewMinChangedLines: 5,
  reviewMinSeverity: 'medium',
  reviewMaxSteps: 30,
  securityScanners: true,
  verifyCommand: '',
  verifyTimeoutSec: 300,
  verifyFixAttempts: 1,
  autoCompact: true,
  compactAtPercent: 70,
  taskMode: 'auto',
  imageInput: 'auto',
  browserEnabled: true,
  browserPath: '',
  anthropicBaseUrl: '',
  anthropicApiKey: '',
  anthropicAuthToken: '',
  anthropicModel: '',
};

export function getSetupDir(): string {
  return path.join(os.homedir(), '.lca');
}

export function getSetupFilePath(): string {
  return path.join(getSetupDir(), 'setup.json');
}

/**
 * Creates ~/.lca/setup.json with default values the first time the
 * extension activates, if it doesn't already exist. Never overwrites an
 * existing file, so user edits persist across updates/reinstalls.
 *
 * The directory and file are locked down to owner-only permissions (0700 /
 * 0600) every time this runs, since setup.json holds API credentials in
 * plaintext — this matters on shared/multi-user machines where other local
 * accounts could otherwise read it. This is applied unconditionally (not
 * just on first creation) so it also retroactively tightens permissions for
 * installs from before this existed. It's a best-effort call: on Windows,
 * fs.chmod only has limited effect (no real POSIX-style ACL), so it's not a
 * hard guarantee there, but it's harmless to attempt.
 */
export function ensureSetupFile(): string {
  const dir = getSetupDir();
  const filePath = getSetupFilePath();

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // best effort - e.g. unsupported on this platform/filesystem
  }

  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify(DEFAULT_SETUP_CONFIG, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // best effort - e.g. unsupported on this platform/filesystem
  }

  return filePath;
}

/**
 * Reads ~/.lca/setup.json fresh every time (cheap, small file) so edits the
 * user makes take effect on the next request without needing a reload.
 * Missing fields fall back to defaults; a missing/corrupt file falls back
 * to defaults entirely.
 */
export function readSetupConfig(): SetupConfig {
  const cfg = readSetupConfigFromFile();
  if (!modelOverride) return cfg;
  return cfg.provider === 'anthropic' ? { ...cfg, anthropicModel: modelOverride } : { ...cfg, model: modelOverride };
}

// ---------- model chosen in the chat panel ----------

/**
 * The model picked in the chat panel's model menu, for this VS Code window only. It replaces "model" (or
 * "anthropicModel") from setup.json in every request until it is cleared; the file itself is not changed.
 */
let modelOverride: string | undefined;

export function getModelOverride(): string | undefined {
  return modelOverride;
}

export function setModelOverride(model: string | undefined): void {
  modelOverride = model && model.trim() ? model.trim() : undefined;
}

/** The model setup.json names for the active provider (ignoring the chat panel's choice). */
export function defaultModelOf(cfg: SetupConfig): string {
  return cfg.provider === 'anthropic' ? cfg.anthropicModel : cfg.model;
}

/** setup.json as written, without the chat panel's model choice. */
export function readSetupConfigFromFile(): SetupConfig {
  const filePath = getSetupFilePath();
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      provider: parsed.provider === 'anthropic' ? 'anthropic' : 'openai',
      baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl.trim().replace(/\/+$/, '') : DEFAULT_SETUP_CONFIG.baseUrl,
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : DEFAULT_SETUP_CONFIG.apiKey,
      model: typeof parsed.model === 'string' && parsed.model ? parsed.model : DEFAULT_SETUP_CONFIG.model,
      temperature: typeof parsed.temperature === 'number' ? parsed.temperature : DEFAULT_SETUP_CONFIG.temperature,
      maxTokens: typeof parsed.maxTokens === 'number' ? parsed.maxTokens : DEFAULT_SETUP_CONFIG.maxTokens,
      autoApprove: typeof parsed.autoApprove === 'boolean' ? parsed.autoApprove : DEFAULT_SETUP_CONFIG.autoApprove,
      toolsEnabled: typeof parsed.toolsEnabled === 'boolean' ? parsed.toolsEnabled : DEFAULT_SETUP_CONFIG.toolsEnabled,
      toolCallStyle: parsed.toolCallStyle === 'prompt' ? 'prompt' : DEFAULT_SETUP_CONFIG.toolCallStyle,
      executeCommandEnabled:
        typeof parsed.executeCommandEnabled === 'boolean' ? parsed.executeCommandEnabled : DEFAULT_SETUP_CONFIG.executeCommandEnabled,
      blockRiskyCommands:
        typeof parsed.blockRiskyCommands === 'boolean' ? parsed.blockRiskyCommands : DEFAULT_SETUP_CONFIG.blockRiskyCommands,
      allowNetworkCommands:
        typeof parsed.allowNetworkCommands === 'boolean' ? parsed.allowNetworkCommands : DEFAULT_SETUP_CONFIG.allowNetworkCommands,
      autoGitSnapshot: typeof parsed.autoGitSnapshot === 'boolean' ? parsed.autoGitSnapshot : DEFAULT_SETUP_CONFIG.autoGitSnapshot,
      gitCheckpoints: typeof parsed.gitCheckpoints === 'boolean' ? parsed.gitCheckpoints : DEFAULT_SETUP_CONFIG.gitCheckpoints,
      autoApproveChecks:
        typeof parsed.autoApproveChecks === 'boolean' ? parsed.autoApproveChecks : DEFAULT_SETUP_CONFIG.autoApproveChecks,
      codeOnlyScope: typeof parsed.codeOnlyScope === 'boolean' ? parsed.codeOnlyScope : DEFAULT_SETUP_CONFIG.codeOnlyScope,
      maxAgentSteps:
        typeof parsed.maxAgentSteps === 'number' && parsed.maxAgentSteps > 0
          ? parsed.maxAgentSteps
          : DEFAULT_SETUP_CONFIG.maxAgentSteps,
      requestTimeoutSec: positiveNumber(parsed.requestTimeoutSec, DEFAULT_SETUP_CONFIG.requestTimeoutSec),
      maxRetries:
        typeof parsed.maxRetries === 'number' && parsed.maxRetries >= 0
          ? Math.min(Math.floor(parsed.maxRetries), 20)
          : DEFAULT_SETUP_CONFIG.maxRetries,
      contextBudgetChars:
        typeof parsed.contextBudgetChars === 'number' && parsed.contextBudgetChars >= 0
          ? parsed.contextBudgetChars
          : DEFAULT_SETUP_CONFIG.contextBudgetChars,
      contextWindowTokens:
        typeof parsed.contextWindowTokens === 'number' && parsed.contextWindowTokens >= 0
          ? Math.floor(parsed.contextWindowTokens)
          : DEFAULT_SETUP_CONFIG.contextWindowTokens,
      autoContinue: typeof parsed.autoContinue === 'boolean' ? parsed.autoContinue : DEFAULT_SETUP_CONFIG.autoContinue,
      editDiagnostics:
        typeof parsed.editDiagnostics === 'boolean' ? parsed.editDiagnostics : DEFAULT_SETUP_CONFIG.editDiagnostics,
      mcpServers: parsed.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : DEFAULT_SETUP_CONFIG.mcpServers,
      extraBody:
        parsed.extraBody && typeof parsed.extraBody === 'object' && !Array.isArray(parsed.extraBody)
          ? parsed.extraBody
          : DEFAULT_SETUP_CONFIG.extraBody,
      reviewMode: (['off', 'on-finish', 'always'] as const).includes(parsed.reviewMode)
        ? parsed.reviewMode
        : DEFAULT_SETUP_CONFIG.reviewMode,
      reviewerModel: typeof parsed.reviewerModel === 'string' ? parsed.reviewerModel.trim() : DEFAULT_SETUP_CONFIG.reviewerModel,
      maxReviewRounds:
        typeof parsed.maxReviewRounds === 'number' && parsed.maxReviewRounds >= 1
          ? Math.min(Math.floor(parsed.maxReviewRounds), 10)
          : DEFAULT_SETUP_CONFIG.maxReviewRounds,
      reviewMinChangedLines:
        typeof parsed.reviewMinChangedLines === 'number' && parsed.reviewMinChangedLines >= 0
          ? Math.floor(parsed.reviewMinChangedLines)
          : DEFAULT_SETUP_CONFIG.reviewMinChangedLines,
      reviewMinSeverity: (['low', 'medium', 'high', 'critical'] as const).includes(parsed.reviewMinSeverity)
        ? parsed.reviewMinSeverity
        : DEFAULT_SETUP_CONFIG.reviewMinSeverity,
      reviewMaxSteps: positiveNumber(parsed.reviewMaxSteps, DEFAULT_SETUP_CONFIG.reviewMaxSteps),
      securityScanners:
        typeof parsed.securityScanners === 'boolean' ? parsed.securityScanners : DEFAULT_SETUP_CONFIG.securityScanners,
      verifyCommand: typeof parsed.verifyCommand === 'string' ? parsed.verifyCommand.trim() : DEFAULT_SETUP_CONFIG.verifyCommand,
      verifyTimeoutSec: Math.min(positiveNumber(parsed.verifyTimeoutSec, DEFAULT_SETUP_CONFIG.verifyTimeoutSec), 600),
      verifyFixAttempts:
        typeof parsed.verifyFixAttempts === 'number' && parsed.verifyFixAttempts >= 0
          ? Math.min(Math.floor(parsed.verifyFixAttempts), 5)
          : DEFAULT_SETUP_CONFIG.verifyFixAttempts,
      autoCompact: typeof parsed.autoCompact === 'boolean' ? parsed.autoCompact : DEFAULT_SETUP_CONFIG.autoCompact,
      compactAtPercent:
        typeof parsed.compactAtPercent === 'number' && parsed.compactAtPercent >= 30 && parsed.compactAtPercent <= 95
          ? parsed.compactAtPercent
          : DEFAULT_SETUP_CONFIG.compactAtPercent,
      taskMode: (['auto', 'command', 'off'] as const).includes(parsed.taskMode) ? parsed.taskMode : DEFAULT_SETUP_CONFIG.taskMode,
      imageInput: (['auto', 'on', 'off'] as const).includes(parsed.imageInput) ? parsed.imageInput : DEFAULT_SETUP_CONFIG.imageInput,
      browserEnabled: typeof parsed.browserEnabled === 'boolean' ? parsed.browserEnabled : DEFAULT_SETUP_CONFIG.browserEnabled,
      browserPath: typeof parsed.browserPath === 'string' ? parsed.browserPath.trim() : DEFAULT_SETUP_CONFIG.browserPath,
      // Anthropic fields: setup.json value wins, then the matching env var
      // (same names Claude Code/the Anthropic SDKs use), then empty.
      anthropicBaseUrl: pickString(parsed.anthropicBaseUrl, process.env.ANTHROPIC_BASE_URL).trim().replace(/\/+$/, ''),
      anthropicApiKey: pickString(parsed.anthropicApiKey, process.env.ANTHROPIC_API_KEY),
      anthropicAuthToken: pickString(parsed.anthropicAuthToken, process.env.ANTHROPIC_AUTH_TOKEN),
      anthropicModel: pickString(parsed.anthropicModel, process.env.ANTHROPIC_MODEL),
    };
  } catch {
    return { ...DEFAULT_SETUP_CONFIG };
  }
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && value > 0 ? value : fallback;
}

function pickString(...candidates: (string | undefined)[]): string {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c;
  }
  return '';
}

/**
 * The fields of setup.json exactly as written in the file, over the defaults - unlike readSetupConfig, no
 * environment-variable fallbacks, so a settings form that shows and saves these never copies a secret from an
 * environment variable into the file. Fields the extension does not know are kept.
 */
export function readRawSetupFile(): Record<string, any> {
  let parsed: any = {};
  try {
    parsed = JSON.parse(fs.readFileSync(getSetupFilePath(), 'utf8'));
  } catch {
    parsed = {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
  return { ...DEFAULT_SETUP_CONFIG, ...parsed };
}

/**
 * Merges `changes` into setup.json and writes it back (owner-only permissions, like ensureSetupFile). Fields not
 * in `changes` - including ones the extension does not know - are kept as they are. Throws if the existing file
 * is not valid JSON, so a hand-edited file with a typo is never replaced by defaults.
 */
export function writeSetupConfig(changes: Record<string, any>): void {
  const filePath = ensureSetupFile();
  let current: any = {};
  const raw = fs.readFileSync(filePath, 'utf8');
  if (raw.trim()) {
    try {
      current = JSON.parse(raw);
    } catch (err: any) {
      throw new Error(`${filePath} is not valid JSON (${err.message}). Fix it by hand first, then save again.`);
    }
  }
  if (!current || typeof current !== 'object' || Array.isArray(current)) current = {};
  const next = { ...current, ...changes };
  fs.writeFileSync(filePath, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // best effort
  }
}
