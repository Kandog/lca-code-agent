/**
 * Heuristics for spotting shell commands that carry real risk: reaching the
 * network, destructive/irreversible file or disk operations, reading
 * credential material, or escalating privileges/affecting the system beyond
 * this project. Not exhaustive and not meant to be — execute_command is a
 * general-purpose shell tool by design, so this can't be a sandbox. It's a
 * tripwire: a human always sees and confirms a specific flagged command
 * (or, with "blockRiskyCommands", it's refused outright), rather than a
 * risky-looking command blending into a stream of routine-looking calls.
 */

export type RiskCategory = 'network' | 'destructive' | 'credentials' | 'system';

const RISK_PATTERNS: { category: RiskCategory; reason: string; pattern: RegExp }[] = [
  // ---- network ----
  { category: 'network', reason: 'downloads or uploads data (curl/wget)', pattern: /\bcurl\b|\bwget\b/i },
  {
    category: 'network',
    reason: 'PowerShell web request',
    pattern: /\bInvoke-WebRequest\b|\bInvoke-RestMethod\b|\biwr\b|\bNet\.WebClient\b|\bDownloadString\b|\bDownloadFile\b/i,
  },
  { category: 'network', reason: 'raw network connection tool', pattern: /\bnc\b|\bncat\b|\bnetcat\b|\btelnet\b/i },
  { category: 'network', reason: 'remote login/file transfer', pattern: /(^|[;&|]\s*)(ssh|scp|sftp|ftp)\s/i },
  { category: 'network', reason: 'network reachability probe', pattern: /\bping\b/i },
  { category: 'network', reason: 'contains a URL', pattern: /https?:\/\// },
  {
    category: 'network',
    reason: 'HTTP client call in code',
    pattern: /\brequests\.(get|post|put|patch|delete)\s*\(|\bfetch\s*\(|\baxios\b/i,
  },
  {
    category: 'network',
    reason: 'package install/publish (fetches from a registry)',
    pattern:
      /\bnpm\s+(install|i|publish)\b|\byarn\s+add\b|\bpnpm\s+(add|install)\b|\bpip3?\s+install\b|\b(apt|apt-get)\s+install\b|\bbrew\s+install\b|\bchoco\s+install\b|\bwinget\s+install\b/i,
  },
  { category: 'network', reason: 'talks to a git remote', pattern: /\bgit\s+(push|pull|fetch|clone)\b/i },
  { category: 'network', reason: 'pulls a container image', pattern: /\bdocker\s+pull\b/i },

  // ---- destructive (irreversible file/data loss) ----
  { category: 'destructive', reason: 'recursive forced delete', pattern: /\brm\s+-\w*r\w*f\w*\b|\brm\s+-\w*f\w*r\w*\b/i },
  {
    category: 'destructive',
    reason: 'Windows recursive forced delete',
    pattern: /\bdel\b(?=[^\n]*\/f)(?=[^\n]*\/s)|\brmdir\s+\/s\b|\brd\s+\/s\b/i,
  },
  {
    category: 'destructive',
    reason: 'PowerShell recursive forced delete',
    pattern: /Remove-Item\b(?=[^\n]*-Recurse)(?=[^\n]*-Force)/i,
  },
  {
    category: 'destructive',
    reason: 'discards uncommitted/untracked changes',
    pattern: /\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-\w*f\w*d\w*\b|\bgit\s+clean\s+-\w*d\w*f\w*\b/i,
  },
  { category: 'destructive', reason: 'disk/filesystem-level operation', pattern: /\bformat\s+[a-zA-Z]:|\bdiskpart\b|\bmkfs\b|\bdd\s+if=|\bfdisk\b/i },

  // ---- credentials / secrets ----
  { category: 'credentials', reason: 'reads SSH key material', pattern: /\.ssh[\\/](id_rsa|id_ed25519|id_ecdsa|known_hosts)\b/i },
  { category: 'credentials', reason: 'reads cloud provider credentials', pattern: /\.aws[\\/]credentials\b|\.azure[\\/]|gcloud\s+auth\b/i },
  { category: 'credentials', reason: 'dumps environment variables (may include secrets)', pattern: /\bprintenv\b|(^|\s)env\s*$|Get-ChildItem\s+Env:/im },

  // ---- system / elevation (beyond this project) ----
  { category: 'system', reason: 'runs with elevated privileges', pattern: /\bsudo\b|\brunas\b|Start-Process\b[^\n]*-Verb\s+RunAs/i },
  { category: 'system', reason: 'shuts down or restarts the machine', pattern: /\bshutdown\b|Stop-Computer\b|Restart-Computer\b/i },
  { category: 'system', reason: 'force-kills a process', pattern: /\btaskkill\b[^\n]*\/f\b/i },
  { category: 'system', reason: 'modifies the Windows registry', pattern: /\breg\s+(add|delete)\b/i },
];

export interface RiskAssessment {
  flagged: boolean;
  categories: RiskCategory[];
  reasons: string[];
}

// Reasons that are only about "talks to some URL over HTTP". When every URL in
// the command points at the configured model API, these are expected (e.g. a
// script that sends an image to the same model server) and aren't flagged.
export const TRUSTED_URL_SUPPRESSIBLE = new Set(['contains a URL', 'HTTP client call in code']);

const URL_IN_COMMAND = /https?:\/\/[^\s'"`<>()\[\]{}\\]+/gi;

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return undefined;
  }
}

// This machine or the local network - e.g. the project's own dev server, or a
// model server on another box in the LAN - isn't "the internet".
export function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0') return true;
    if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
    // A bare machine name ("gpu-box") can only be resolved on the local network.
    if (/^[a-z0-9-]+$/.test(host) && !/^\d+$/.test(host)) return true;
    const ip = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (!ip) return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host);
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  } catch {
    return false;
  }
}

/**
 * True when the text contains at least one URL and every URL in it is either
 * on this machine or the local network (localhost, 127.x, 10.x, 192.168.x, a
 * bare host name, ...) or has the same origin
 * (scheme + host + port) as one of `trustedBaseUrls`.
 */
function onlyTrustedUrls(text: string, trustedBaseUrls: string[]): boolean {
  const trusted = new Set(trustedBaseUrls.map(originOf).filter((o): o is string => !!o));
  const urls = text.match(URL_IN_COMMAND) || [];
  if (!urls.length) return false;
  return urls.every((u) => {
    const origin = originOf(u);
    return !!origin && (trusted.has(origin) || isLocalUrl(u));
  });
}

/**
 * @param trustedBaseUrls The configured model API base URL(s). URLs on the
 *   same origin don't count as "reaching the network" - that's the one server
 *   this extension is already allowed to talk to.
 */
export function assessCommandRisk(
  command: string,
  trustedBaseUrls: string[] = [],
  skip?: (category: RiskCategory, reason: string) => boolean
): RiskAssessment {
  if (!command) return { flagged: false, categories: [], reasons: [] };

  const categories = new Set<RiskCategory>();
  const reasons: string[] = [];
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

// Network calls inside script files, by language. A model whose command was
// blocked often writes a script that does the same thing and runs that, so
// scripts a command runs are checked too. Only code-level calls count here -
// a plain URL in a script (a link in a template, say) is not flagged.
const SCRIPT_NETWORK_PATTERNS: { ext: RegExp; pattern: RegExp }[] = [
  {
    ext: /\.pyw?$/i,
    pattern:
      /\brequests\.(get|post|put|patch|delete|head|request|Session)\b|\burllib\.request\b|\burlopen\s*\(|\burllib3\b|\bhttpx\b|\baiohttp\b|\bhttp\.client\b|\bsocket\.(create_connection|socket)\b|\bftplib\b|\bsmtplib\b|\bwebbrowser\.open\b/,
  },
  {
    ext: /\.(m|c)?[jt]s$/i,
    pattern:
      /\bfetch\s*\(|\baxios\b|\bhttps?\.(get|request)\s*\(|require\(\s*['"](node:)?(https?|net)['"]\s*\)|from\s+['"](node:)?(https?|net)['"]|\bnet\.connect\b|\bXMLHttpRequest\b|\bWebSocket\b/,
  },
  {
    ext: /\.ps1$/i,
    pattern:
      /\bInvoke-WebRequest\b|\bInvoke-RestMethod\b|\biwr\b|\birm\b|\bNet\.WebClient\b|\bNet\.Http\.HttpClient\b|\bDownloadString\b|\bDownloadFile\b|\bStart-BitsTransfer\b|\bTest-NetConnection\b/i,
  },
  { ext: /\.(sh|bash|bat|cmd)$/i, pattern: /\bcurl\b|\bwget\b|\bnc\b|\bncat\b|\bbitsadmin\b|\bcertutil\b[^\n]*-urlcache/i },
  { ext: /\.rb$/i, pattern: /\bNet::HTTP\b|\bopen-uri\b|\bURI\.open\b|\bHTTParty\b|\bFaraday\b/ },
  { ext: /\.php$/i, pattern: /\bcurl_init\b|\bfile_get_contents\s*\(\s*['"]https?:|\bfsockopen\b/ },
];

const SCRIPT_IN_COMMAND = /[\w.\-/\\:]+\.(pyw?|m?js|cjs|m?ts|ps1|sh|bash|bat|cmd|rb|php)\b/gi;

// Command parts that only look at files - syntax checks, linters, viewers -
// without executing them.
const NON_EXECUTING_SEGMENT = new RegExp(
  '^\\s*(?:' +
    [
      'cd|echo|cat|type|head|tail|less|more|grep|rg|findstr|wc|ls|dir|stat|file|diff|sort|uniq|true|exit',
      'git\\s+(?:diff|status|log|show|blame)',
      '(?:python[\\d.]*|py)(?:\\s+-\\S+)*?\\s+-m\\s+(?:py_compile|compileall|pyflakes|flake8|pylint|mypy|black|isort|ruff|tabnanny|pycodestyle)',
      'pyflakes|flake8|pylint|mypy|black|isort|ruff|pyright|pycodestyle|eslint|prettier|tsc',
      'node\\s+(?:--check|-c)\\b',
      '(?:ba|z)?sh\\s+-n\\b',
    ].join('|') +
    ')(?:\\s|$)',
  'i'
);

/** Splits a shell command line into its parts at && || ; and |. */
export function commandSegments(command: string): string[] {
  return command
    .split(/&&|\|\||;|\|/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** True when no part of the command executes code - only syntax checks, linters, or file viewers. */
export function onlyChecksWithoutRunning(command: string): boolean {
  const segments = commandSegments(command);
  return segments.length > 0 && segments.every((s) => NON_EXECUTING_SEGMENT.test(s));
}

/**
 * Script files a shell command appears to run (paths as written in the
 * command). Scripts only syntax-checked or viewed ("python -m py_compile
 * x.py", "cat x.py") aren't run, so they aren't returned.
 */
export function scriptPathsInCommand(command: string): string[] {
  const paths = commandSegments(command)
    .filter((s) => !NON_EXECUTING_SEGMENT.test(s))
    .flatMap((s) => s.match(SCRIPT_IN_COMMAND) || []);
  return [...new Set(paths)];
}

/**
 * Checks a script's source for network calls. Calls are allowed only when
 * every URL literal in the script is local (this machine / the LAN) or the
 * model API (and there is at least one) - e.g. a test hitting the project's
 * own dev server.
 *
 * A script with network calls but no URL in it gets its address from
 * somewhere else - typically the project's own settings (.env, a JSON
 * config). `configText` is that settings text: when every URL in it is
 * trusted, such a script is treated as talking to the local AI endpoint.
 */
export function assessScriptContent(
  scriptPath: string,
  content: string,
  trustedBaseUrls: string[] = [],
  configText = ''
): RiskAssessment {
  const rule = SCRIPT_NETWORK_PATTERNS.find((r) => r.ext.test(scriptPath));
  const match = rule && content.match(rule.pattern);
  if (!match || onlyTrustedUrls(content, trustedBaseUrls)) return { flagged: false, categories: [], reasons: [] };
  const hasUrlLiteral = URL_IN_COMMAND.test(content);
  URL_IN_COMMAND.lastIndex = 0;
  if (!hasUrlLiteral && configText && onlyTrustedUrls(configText, trustedBaseUrls)) {
    return { flagged: false, categories: [], reasons: [] };
  }
  return { flagged: true, categories: ['network'], reasons: [`runs ${scriptPath}, which makes network calls (${match[0].trim()})`] };
}

/** Merges several assessments into one. */
export function mergeRisks(...risks: RiskAssessment[]): RiskAssessment {
  const categories = [...new Set(risks.flatMap((r) => r.categories))];
  const reasons = risks.flatMap((r) => r.reasons);
  return { flagged: categories.length > 0, categories, reasons };
}
