import * as vscode from 'vscode';
import { DEFAULT_SETUP_CONFIG, getSetupFilePath, readRawSetupFile, writeSetupConfig } from './setupConfig';
import { listAvailableModels } from './modelList';
import { log, logError } from './logger';

/** One field of the settings form. The webview (media/settings.js) draws the form from this list. */
interface FieldSpec {
  key: string;
  label: string;
  type: 'text' | 'password' | 'number' | 'bool' | 'select' | 'json' | 'model';
  section: string;
  help?: string;
  options?: string[];
  /** Shown only while this provider is selected. */
  provider?: 'openai' | 'anthropic';
  /** For number fields. */
  min?: number;
  max?: number;
  step?: number;
  /** For model fields: an empty value is allowed and means this. */
  emptyLabel?: string;
}

const FIELDS: FieldSpec[] = [
  // Connection
  { key: 'provider', label: 'Provider', type: 'select', section: 'Connection', options: ['openai', 'anthropic'], help: '"openai" for any OpenAI-compatible server (LM Studio, vLLM, llama.cpp, Ollama, OpenAI); "anthropic" for the Anthropic Messages API.' },
  { key: 'baseUrl', label: 'API base URL', type: 'text', section: 'Connection', provider: 'openai', help: 'e.g. http://localhost:1234/v1' },
  { key: 'apiKey', label: 'API key', type: 'password', section: 'Connection', provider: 'openai', help: 'Leave empty for a local server that needs none.' },
  { key: 'model', label: 'Default model', type: 'model', section: 'Connection', provider: 'openai', help: 'The model new chats use. You can switch the model for this window from the chat panel too.' },
  { key: 'anthropicBaseUrl', label: 'Anthropic base URL', type: 'text', section: 'Connection', provider: 'anthropic', help: 'Empty = https://api.anthropic.com (or ANTHROPIC_BASE_URL).' },
  { key: 'anthropicApiKey', label: 'Anthropic API key', type: 'password', section: 'Connection', provider: 'anthropic', help: 'Empty = the ANTHROPIC_API_KEY environment variable.' },
  { key: 'anthropicAuthToken', label: 'Anthropic auth token', type: 'password', section: 'Connection', provider: 'anthropic', help: 'Used instead of the API key when set. Empty = ANTHROPIC_AUTH_TOKEN.' },
  { key: 'anthropicModel', label: 'Default model', type: 'model', section: 'Connection', provider: 'anthropic', help: 'The model new chats use. Empty = ANTHROPIC_MODEL.' },
  { key: 'temperature', label: 'Temperature', type: 'number', section: 'Connection', min: 0, max: 2, step: 0.1 },
  { key: 'maxTokens', label: 'Max output tokens', type: 'number', section: 'Connection', min: 1, step: 1, help: 'The most tokens one reply may have (not the context window).' },
  { key: 'contextWindowTokens', label: 'Context window (tokens)', type: 'number', section: 'Connection', min: 0, step: 1, help: '0 = unknown: learned from the server\'s first "too big" error.' },
  { key: 'contextBudgetChars', label: 'Context budget (characters)', type: 'number', section: 'Connection', min: 0, step: 1000 },
  { key: 'requestTimeoutSec', label: 'Request timeout (seconds)', type: 'number', section: 'Connection', min: 1, step: 1 },
  { key: 'maxRetries', label: 'Retries on server errors', type: 'number', section: 'Connection', min: 0, max: 20, step: 1 },
  { key: 'toolCallStyle', label: 'Tool call style', type: 'select', section: 'Connection', options: ['native', 'prompt'], help: '"prompt" for servers without reliable native function calling.' },

  // Approvals & safety
  { key: 'toolsEnabled', label: 'Tools enabled', type: 'bool', section: 'Approvals & safety', help: 'Off: chat only, the agent cannot read or change files.' },
  { key: 'executeCommandEnabled', label: 'Allow running commands', type: 'bool', section: 'Approvals & safety' },
  { key: 'autoApproveChecks', label: 'Run safe checks without asking', type: 'bool', section: 'Approvals & safety', help: 'Read-only commands, scratch files, the project\'s tests. Edits to your files still ask.' },
  { key: 'autoApprove', label: 'Approve everything automatically', type: 'bool', section: 'Approvals & safety', help: 'Edits and commands run without asking. Use with care.' },
  { key: 'blockRiskyCommands', label: 'Block risky commands', type: 'bool', section: 'Approvals & safety' },
  { key: 'allowNetworkCommands', label: 'Allow network commands (with approval)', type: 'bool', section: 'Approvals & safety', help: 'Off: commands that look like they reach the network are refused.' },
  { key: 'codeOnlyScope', label: 'Code-only scope', type: 'bool', section: 'Approvals & safety' },
  { key: 'autoGitSnapshot', label: 'Git snapshot before first change', type: 'bool', section: 'Approvals & safety' },
  { key: 'gitCheckpoints', label: 'Commit a git checkpoint after each change', type: 'bool', section: 'Approvals & safety' },

  { key: 'browserEnabled', label: 'Browser for testing web apps', type: 'bool', section: 'Approvals & safety', help: 'A headless Edge/Chrome the agent uses to open local pages (localhost, project HTML files), click, type and read console errors. Pages cannot reach the internet unless network commands are allowed.' },
  { key: 'browserPath', label: 'Browser program', type: 'text', section: 'Approvals & safety', help: 'Empty = find Edge, Chrome or Chromium. Or the full path to msedge.exe / chrome.exe.' },

  // Agent
  { key: 'maxAgentSteps', label: 'Max steps per turn', type: 'number', section: 'Agent', min: 1, step: 1 },
  { key: 'autoContinue', label: 'Auto-continue', type: 'bool', section: 'Agent' },
  { key: 'editDiagnostics', label: 'Report VS Code errors after edits', type: 'bool', section: 'Agent' },
  { key: 'autoCompact', label: 'Auto-compact long conversations', type: 'bool', section: 'Agent' },
  { key: 'compactAtPercent', label: 'Compact at (% of budget)', type: 'number', section: 'Agent', min: 30, max: 95, step: 1 },
  { key: 'taskMode', label: 'Task mode', type: 'select', section: 'Agent', options: ['auto', 'command', 'off'], help: '"auto": big requests are split into tasks; "command": only with /tasks.' },

  // Verify & review
  { key: 'verifyCommand', label: 'Verify command', type: 'text', section: 'Verify & review', help: 'e.g. "npm test" or "pytest -q", run after a turn that changed code. Empty = none.' },
  { key: 'verifyTimeoutSec', label: 'Verify timeout (seconds)', type: 'number', section: 'Verify & review', min: 1, max: 600, step: 1 },
  { key: 'verifyFixAttempts', label: 'Verify fix attempts', type: 'number', section: 'Verify & review', min: 0, max: 5, step: 1 },
  { key: 'reviewMode', label: 'Review mode', type: 'select', section: 'Verify & review', options: ['off', 'on-finish', 'always'] },
  { key: 'reviewerModel', label: 'Reviewer model', type: 'model', section: 'Verify & review', emptyLabel: '(same as the agent)' },
  { key: 'maxReviewRounds', label: 'Max review rounds', type: 'number', section: 'Verify & review', min: 1, max: 10, step: 1 },
  { key: 'reviewMinChangedLines', label: 'Review changes of at least (lines)', type: 'number', section: 'Verify & review', min: 0, step: 1 },
  { key: 'reviewMinSeverity', label: 'Minimum severity to fix', type: 'select', section: 'Verify & review', options: ['low', 'medium', 'high', 'critical'] },
  { key: 'reviewMaxSteps', label: 'Reviewer max steps', type: 'number', section: 'Verify & review', min: 1, step: 1 },
  { key: 'securityScanners', label: 'Run offline security scanners', type: 'bool', section: 'Verify & review' },

  // Advanced
  { key: 'extraBody', label: 'Extra request body (JSON)', type: 'json', section: 'Advanced', help: 'Merged into every API request, e.g. {"chat_template_kwargs": {"enable_thinking": false}}' },
  { key: 'mcpServers', label: 'MCP servers (JSON)', type: 'json', section: 'Advanced', help: 'Changes take effect after reloading the window.' },
];

function getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}

/** Checks the values the form sent and turns them into what setup.json stores. Throws on a bad value. */
function validate(values: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const f of FIELDS) {
    if (!(f.key in values)) continue;
    const v = values[f.key];
    switch (f.type) {
      case 'bool':
        out[f.key] = v === true;
        break;
      case 'number': {
        const n = typeof v === 'number' ? v : Number(v);
        if (!Number.isFinite(n)) throw new Error(`"${f.label}" must be a number.`);
        if (f.min !== undefined && n < f.min) throw new Error(`"${f.label}" must be at least ${f.min}.`);
        if (f.max !== undefined && n > f.max) throw new Error(`"${f.label}" must be at most ${f.max}.`);
        out[f.key] = n;
        break;
      }
      case 'select':
        if (!f.options!.includes(v)) throw new Error(`"${f.label}" must be one of ${f.options!.join(', ')}.`);
        out[f.key] = v;
        break;
      case 'json': {
        let parsed: any = v;
        if (typeof v === 'string') {
          try {
            parsed = v.trim() ? JSON.parse(v) : {};
          } catch (err: any) {
            throw new Error(`"${f.label}" is not valid JSON: ${err.message}`);
          }
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`"${f.label}" must be a JSON object.`);
        out[f.key] = parsed;
        break;
      }
      default:
        out[f.key] = typeof v === 'string' ? (f.type === 'password' ? v : v.trim()) : '';
    }
  }
  if (out.provider === 'openai' && 'model' in out && !out.model) throw new Error('Choose a default model.');
  return out;
}

/**
 * The settings page: an editor tab with a form for ~/.lca/setup.json, opened by the gear button. It keeps every
 * field it does not show (and anything the user added by hand) when it saves.
 */
export class SettingsPanel {
  private static current: SettingsPanel | undefined;
  private readonly panel: vscode.WebviewPanel;

  /** Opens the settings page, or brings it to the front if it is already open. */
  static show(context: vscode.ExtensionContext, onSaved: (saved: Record<string, any>) => void): void {
    if (SettingsPanel.current) {
      SettingsPanel.current.panel.reveal();
      SettingsPanel.current.sendConfig();
      return;
    }
    SettingsPanel.current = new SettingsPanel(context, onSaved);
  }

  private constructor(private readonly context: vscode.ExtensionContext, private readonly onSaved: (saved: Record<string, any>) => void) {
    this.panel = vscode.window.createWebviewPanel('lcaSettings', 'LCA Code Agent Settings', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
    });
    this.panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'icon.svg');
    this.panel.webview.html = this.getHtml();
    this.panel.onDidDispose(() => (SettingsPanel.current = undefined));
    this.panel.webview.onDidReceiveMessage((msg) => this.handle(msg).catch((err) => logError('Settings page error', err)));
  }

  private post(msg: any): void {
    this.panel.webview.postMessage(msg);
  }

  private sendConfig(): void {
    const values = readRawSetupFile();
    for (const f of FIELDS) {
      if (f.type === 'json') values[f.key] = JSON.stringify(values[f.key] ?? {}, null, 2);
    }
    this.post({
      type: 'config',
      fields: FIELDS,
      values,
      defaults: DEFAULT_SETUP_CONFIG,
      filePath: getSetupFilePath(),
      env: {
        anthropicBaseUrl: !!process.env.ANTHROPIC_BASE_URL,
        anthropicApiKey: !!process.env.ANTHROPIC_API_KEY,
        anthropicAuthToken: !!process.env.ANTHROPIC_AUTH_TOKEN,
        anthropicModel: !!process.env.ANTHROPIC_MODEL,
      },
    });
  }

  private async handle(msg: any): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.sendConfig();
        break;
      case 'listModels': {
        // The form's current (maybe unsaved) connection values, so the user can try them before saving.
        const v = msg.values || {};
        const conn = {
          provider: v.provider === 'anthropic' ? ('anthropic' as const) : ('openai' as const),
          baseUrl: v.baseUrl,
          apiKey: v.apiKey,
          anthropicBaseUrl: v.anthropicBaseUrl || process.env.ANTHROPIC_BASE_URL,
          anthropicApiKey: v.anthropicApiKey || process.env.ANTHROPIC_API_KEY,
          anthropicAuthToken: v.anthropicAuthToken || process.env.ANTHROPIC_AUTH_TOKEN,
        };
        try {
          const models = await listAvailableModels(conn);
          this.post({ type: 'models', models });
        } catch (err: any) {
          this.post({ type: 'models', models: [], error: err?.message || String(err) });
        }
        break;
      }
      case 'save':
        try {
          const changes = validate(msg.values || {});
          writeSetupConfig(changes);
          log('Settings saved from the settings page.');
          this.post({ type: 'saved' });
          this.onSaved(changes);
          if (msg.close) this.panel.dispose();
        } catch (err: any) {
          this.post({ type: 'saveError', message: err?.message || String(err) });
        }
        break;
      case 'openJson':
        await vscode.commands.executeCommand('openaiAgent.openSetupJson');
        break;
      case 'reload':
        this.sendConfig();
        break;
    }
  }

  private getHtml(): string {
    const webview = this.panel.webview;
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'settings.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'settings.css'));
    const nonce = getNonce();
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>LCA Code Agent Settings</title>
</head>
<body>
  <header>
    <h1>LCA Code Agent Settings</h1>
    <div class="file">Saved to <code id="filePath"></code> · <a href="#" id="openJson">Edit as JSON</a></div>
  </header>
  <form id="form" autocomplete="off"></form>
  <footer>
    <span id="status" role="status"></span>
    <button type="button" id="revertBtn" class="secondary">Revert</button>
    <button type="button" id="saveBtn">Save</button>
  </footer>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
