import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { resolveSafePathReal } from './pathGuard';
import { log, logError } from './logger';
import type { ToolResult } from './tools';
import type { ImageAttachment } from './types';

/**
 * The "browser" tool: a real, headless Edge or Chrome (whichever is installed) that the agent drives to test the
 * web app it just built or fixed - open a page, click, type, read the page and its console, take screenshots.
 *
 * No extra packages and no download: it talks to the browser with the Chrome DevTools Protocol over a pipe
 * (--remote-debugging-pipe), so nothing listens on a port. Pages are local only (localhost, 127.0.0.1, or an HTML
 * file in the project), and unless "allowNetworkCommands" is on, every request a page makes to the internet is
 * blocked too - keeping the extension's "no internet" promise.
 */

export interface BrowserOptions {
  /** The model takes pictures: attach a screenshot after each step. */
  attachImages: boolean;
  /** Let pages (and the agent) reach hosts other than this machine. */
  allowNetwork: boolean;
  /** Path to msedge/chrome/chromium; empty = find one. */
  browserPath?: string;
}

export const BROWSER_ACTIONS = [
  'open', 'click', 'type', 'press', 'select', 'read', 'screenshot', 'eval', 'wait', 'console', 'back', 'reload',
  'resize', 'close',
] as const;
type Action = (typeof BROWSER_ACTIONS)[number];

const VIEWPORT = { width: 1280, height: 800 };
const NAV_TIMEOUT_MS = 30_000;
const SETTLE_MS = 4_000;
const IDLE_SHUTDOWN_MS = 15 * 60_000;
const MAX_TEXT_CHARS = 8_000;
const MAX_EVAL_CHARS = 10_000;
const MAX_LOG_ENTRIES = 300;
const MAX_FULL_PAGE_PX = 6_000;

// ---------------------------------------------------------------------------
// Finding a browser
// ---------------------------------------------------------------------------

export function browserCandidates(): string[] {
  const env = process.env;
  if (process.platform === 'win32') {
    const roots = [env['PROGRAMFILES(X86)'], env.PROGRAMFILES, env.LOCALAPPDATA].filter(Boolean) as string[];
    return [
      ...roots.map((r) => path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
      ...roots.map((r) => path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe')),
      ...roots.map((r) => path.join(r, 'Chromium', 'Application', 'chrome.exe')),
      ...roots.map((r) => path.join(r, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
  }
  const dirs = (env.PATH || '/usr/bin:/usr/local/bin').split(':');
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser'];
  return [...names.flatMap((n) => dirs.map((d) => path.join(d, n))), '/snap/bin/chromium'];
}

export function findBrowser(configured?: string): string | undefined {
  if (configured && configured.trim()) return fs.existsSync(configured.trim()) ? configured.trim() : undefined;
  return browserCandidates().find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

// ---------------------------------------------------------------------------
// Which URLs are local
// ---------------------------------------------------------------------------

export function isLocalHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '::1' ||
    h === '0.0.0.0' ||
    /^127\.\d+\.\d+\.\d+$/.test(h) ||
    h === os.hostname().toLowerCase()
  );
}

/** Whether a request a page makes stays on this machine. */
export function isLocalUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (['data:', 'blob:', 'about:', 'file:', 'chrome:', 'devtools:', 'edge:', 'chrome-extension:'].includes(u.protocol)) return true;
    return isLocalHost(u.hostname);
  } catch {
    return false;
  }
}

/**
 * What the model wrote, as a URL: "localhost:3000" gets http://, a project path ("index.html", "dist/index.html")
 * becomes a file:// URL - and only inside the project.
 */
export async function normalizeUrl(raw: string): Promise<{ url?: string; error?: string }> {
  const s = String(raw || '').trim();
  if (!s) return { error: '"url" is required for open.' };
  if (/^(https?|file|about|data):/i.test(s)) {
    if (/^file:/i.test(s)) {
      try {
        const abs = decodeURIComponent(new URL(s).pathname).replace(/^\/([A-Za-z]:)/, '$1');
        const real = await resolveSafePathReal(abs);
        return { url: pathToFileURL(real).href };
      } catch (err: any) {
        return { error: `${err.message} Only HTML files inside the project can be opened.` };
      }
    }
    return { url: s };
  }
  if (/^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(s) || /^[\w.-]+:\d+(\/|$)/.test(s)) {
    return { url: `http://${s}` };
  }
  try {
    const real = await resolveSafePathReal(s);
    if (!fs.statSync(real).isFile()) return { error: `"${s}" is not a file.` };
    return { url: pathToFileURL(real).href };
  } catch (err: any) {
    return { error: `"${s}" is neither a URL nor a file in the project (${err.message}).` };
  }
}

// ---------------------------------------------------------------------------
// DevTools protocol over a pipe
// ---------------------------------------------------------------------------

type Listener = (method: string, params: any, sessionId?: string) => void;

class Cdp {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string; timer: NodeJS.Timeout }>();
  private listeners: Listener[] = [];
  private buffer = '';
  closed = false;

  constructor(private out: NodeJS.WritableStream, input: NodeJS.ReadableStream) {
    input.setEncoding?.('utf8');
    input.on('data', (chunk: string | Buffer) => this.onData(String(chunk)));
    input.on('close', () => this.close('the browser closed'));
    input.on('error', () => this.close('the browser pipe failed'));
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let end: number;
    while ((end = this.buffer.indexOf('\0')) >= 0) {
      const raw = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      let msg: any;
      try {
        msg = JSON.parse(raw);
      } catch {
        continue;
      }
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result ?? {});
      } else if (msg.method) {
        for (const l of this.listeners) {
          try {
            l(msg.method, msg.params ?? {}, msg.sessionId);
          } catch (err) {
            logError('browser: event handler failed', err);
          }
        }
      }
    }
  }

  on(listener: Listener): void {
    this.listeners.push(listener);
  }

  send(method: string, params: any = {}, sessionId?: string, timeoutMs = NAV_TIMEOUT_MS): Promise<any> {
    if (this.closed) return Promise.reject(new Error('the browser is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, method, timer });
      this.out.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  }

  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
  }
}

// ---------------------------------------------------------------------------
// One browser, one tab
// ---------------------------------------------------------------------------

interface LogEntry {
  level: 'error' | 'warning' | 'info' | 'log' | 'debug';
  text: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class BrowserSession {
  proc!: ChildProcess;
  cdp!: Cdp;
  sessionId!: string;
  mainFrameId = '';
  profileDir = '';
  /** Everything the page logged since it was opened. */
  logs: LogEntry[] = [];
  /** Index into logs: what the last step already reported. */
  reportedUpTo = 0;
  failedRequests: string[] = [];
  reportedFailed = 0;
  blockedHosts = new Set<string>();
  reportedBlocked = new Set<string>();
  dialogs: string[] = [];
  inflight = new Map<string, string>();
  loading = false;
  private loadWaiters: (() => void)[] = [];
  lastDocStatus: number | undefined;
  viewport = { ...VIEWPORT };

  constructor(private readonly allowNetwork: boolean) {}

  get alive(): boolean {
    return !this.cdp?.closed && this.proc?.exitCode === null;
  }

  async launch(exe: string): Promise<void> {
    this.profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-browser-'));
    const args = [
      '--headless=new',
      '--remote-debugging-pipe',
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-default-apps',
      '--disable-features=Translate,MediaRouter,OptimizationHints',
      '--metrics-recording-only',
      '--mute-audio',
      '--hide-scrollbars',
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      'about:blank',
    ];
    this.proc = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    this.proc.stderr?.on('data', (d) => (stderr = (stderr + String(d)).slice(-4000)));
    const exited = new Promise<never>((_, reject) => {
      this.proc.once('error', (err) => reject(new Error(`could not start ${exe}: ${err.message}`)));
      this.proc.once('exit', (code) => {
        this.cdp?.close('the browser exited');
        reject(new Error(`the browser exited (code ${code}) before it was ready. ${stderr.trim().slice(-600)}`));
      });
    });
    exited.catch(() => undefined);
    const toBrowser = this.proc.stdio[3] as NodeJS.WritableStream;
    const fromBrowser = this.proc.stdio[4] as NodeJS.ReadableStream;
    this.cdp = new Cdp(toBrowser, fromBrowser);
    this.cdp.on((m, p, s) => this.onEvent(m, p, s));

    const ready = (async () => {
      const { targetInfos } = await this.cdp.send('Target.getTargets', {}, undefined, 20_000);
      let target = (targetInfos as any[]).find((t) => t.type === 'page');
      const targetId = target ? target.targetId : (await this.cdp.send('Target.createTarget', { url: 'about:blank' })).targetId;
      const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
      this.sessionId = sessionId;
      await Promise.all([
        this.send('Page.enable'),
        this.send('Runtime.enable'),
        this.send('Network.enable'),
        this.send('Log.enable'),
      ]);
      if (!this.allowNetwork) await this.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
      await this.setViewport(VIEWPORT.width, VIEWPORT.height);
      const { frameTree } = await this.send('Page.getFrameTree');
      this.mainFrameId = frameTree.frame.id;
    })();
    await Promise.race([ready, exited]);
    log(`browser: started ${exe}`);
  }

  send(method: string, params: any = {}, timeoutMs?: number): Promise<any> {
    return this.cdp.send(method, params, this.sessionId, timeoutMs);
  }

  private addLog(level: LogEntry['level'], text: string): void {
    this.logs.push({ level, text: text.slice(0, 2000) });
    if (this.logs.length > MAX_LOG_ENTRIES) {
      const drop = this.logs.length - MAX_LOG_ENTRIES;
      this.logs.splice(0, drop);
      this.reportedUpTo = Math.max(0, this.reportedUpTo - drop);
    }
  }

  private onEvent(method: string, p: any, sessionId?: string): void {
    if (sessionId && sessionId !== this.sessionId) return;
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const text = (p.args || [])
          .map((a: any) => (a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : a.description ?? a.unserializableValue ?? a.type))
          .join(' ');
        const where = p.stackTrace?.callFrames?.[0];
        const level = p.type === 'error' || p.type === 'assert' ? 'error' : p.type === 'warning' ? 'warning' : p.type === 'debug' ? 'debug' : p.type === 'info' ? 'info' : 'log';
        this.addLog(level, `console.${p.type === 'warning' ? 'warn' : p.type}: ${text}${where?.url ? ` (${shortUrl(where.url)}:${where.lineNumber + 1})` : ''}`);
        break;
      }
      case 'Runtime.exceptionThrown': {
        const d = p.exceptionDetails || {};
        const text = d.exception?.description || d.text || 'Uncaught exception';
        this.addLog('error', `Uncaught: ${text.split('\n').slice(0, 6).join('\n')}${d.url ? ` (${shortUrl(d.url)}:${(d.lineNumber ?? 0) + 1})` : ''}`);
        break;
      }
      case 'Log.entryAdded': {
        const e = p.entry || {};
        if (e.source === 'network' && /ERR_BLOCKED_BY_CLIENT/.test(e.text || '')) break;
        // Every page without an icon asks for one; that 404 is noise.
        if (/\/favicon\.ico(\?|$)/.test(e.url || '')) break;
        const level = e.level === 'error' ? 'error' : e.level === 'warning' ? 'warning' : 'info';
        this.addLog(level, `${e.source || 'browser'}: ${e.text}${e.url ? ` (${shortUrl(e.url)})` : ''}`);
        break;
      }
      case 'Network.requestWillBeSent':
        this.inflight.set(p.requestId, `${p.request?.method || 'GET'} ${p.request?.url || ''}`);
        break;
      case 'Network.responseReceived': {
        const status = p.response?.status;
        if (p.type === 'Document' && p.frameId === this.mainFrameId) this.lastDocStatus = status;
        if (status >= 400 && !/\/favicon\.ico(\?|$)/.test(p.response?.url || '')) {
          const req = this.inflight.get(p.requestId) || p.response?.url;
          this.failedRequests.push(`HTTP ${status} ${shortUrl(req)}`);
        }
        break;
      }
      case 'Network.loadingFinished':
        this.inflight.delete(p.requestId);
        break;
      case 'Network.loadingFailed': {
        const req = this.inflight.get(p.requestId);
        this.inflight.delete(p.requestId);
        if (p.blockedReason || /ERR_BLOCKED_BY_CLIENT|ERR_ABORTED/.test(p.errorText || '') || p.canceled) break;
        if (req) this.failedRequests.push(`${shortUrl(req)} failed: ${p.errorText}`);
        break;
      }
      case 'Fetch.requestPaused': {
        const url: string = p.request?.url || '';
        if (isLocalUrl(url)) {
          this.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => undefined);
        } else {
          try {
            this.blockedHosts.add(new URL(url).host);
          } catch {
            this.blockedHosts.add(url.slice(0, 80));
          }
          this.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }).catch(() => undefined);
        }
        break;
      }
      case 'Page.javascriptDialogOpening':
        this.dialogs.push(`${p.type} dialog: "${String(p.message).slice(0, 300)}" (answered OK)`);
        this.send('Page.handleJavaScriptDialog', { accept: true, promptText: p.defaultPrompt || '' }).catch(() => undefined);
        break;
      case 'Page.frameStartedLoading':
        if (p.frameId === this.mainFrameId) this.loading = true;
        break;
      case 'Page.loadEventFired':
        this.loading = false;
        for (const w of this.loadWaiters.splice(0)) w();
        break;
      case 'Inspector.targetCrashed':
        this.addLog('error', 'The page crashed.');
        break;
    }
  }

  waitForLoad(timeoutMs: number): Promise<boolean> {
    if (!this.loading) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.loadWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** Lets the page finish what a step started: a navigation, then its requests, up to a few seconds. */
  async settle(maxMs = SETTLE_MS): Promise<void> {
    await sleep(150);
    if (this.loading) await this.waitForLoad(NAV_TIMEOUT_MS);
    const until = Date.now() + maxMs;
    let quietSince = this.inflight.size ? 0 : Date.now();
    while (Date.now() < until) {
      if (this.inflight.size === 0) {
        if (!quietSince) quietSince = Date.now();
        if (Date.now() - quietSince >= 400) break;
      } else quietSince = 0;
      await sleep(100);
    }
  }

  async setViewport(width: number, height: number): Promise<void> {
    this.viewport = { width, height };
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 });
  }

  async evaluate(expression: string, timeoutMs = 15_000): Promise<any> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, timeoutMs);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description || d.text || 'the script threw an error');
    }
    return r.result?.value;
  }

  async screenshot(fullPage: boolean): Promise<ImageAttachment> {
    let clip: any;
    if (fullPage) {
      const m = await this.send('Page.getLayoutMetrics');
      const size = m.cssContentSize || m.contentSize;
      clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.min(Math.ceil(size.height), MAX_FULL_PAGE_PX), scale: 1 };
    }
    const format = fullPage ? 'jpeg' : 'png';
    const r = await this.send('Page.captureScreenshot', { format, ...(format === 'jpeg' ? { quality: 80 } : {}), ...(clip ? { clip, captureBeyondViewport: true } : {}) });
    const w = clip ? clip.width : this.viewport.width;
    const h = clip ? clip.height : this.viewport.height;
    return { mediaType: format === 'png' ? 'image/png' : 'image/jpeg', data: r.data, caption: `browser screenshot${fullPage ? ' (full page)' : ''} (${w} x ${h} px)` };
  }

  /** Console errors, failed and blocked requests and dialogs since the last step, as lines. */
  newEvents(): string[] {
    const out: string[] = [];
    const fresh = this.logs.slice(this.reportedUpTo);
    this.reportedUpTo = this.logs.length;
    const important = fresh.filter((e) => e.level === 'error' || e.level === 'warning');
    const others = fresh.length - important.length;
    if (important.length) {
      out.push(`Console errors/warnings (${important.length}):`);
      for (const e of important.slice(-20)) out.push(`  [${e.level}] ${e.text}`);
    }
    if (others) out.push(`(${others} other console message${others === 1 ? '' : 's'}; action "console" shows them.)`);
    const failed = this.failedRequests.slice(this.reportedFailed);
    this.reportedFailed = this.failedRequests.length;
    if (failed.length) {
      out.push(`Failed requests (${failed.length}):`);
      for (const f of failed.slice(-15)) out.push(`  ${f}`);
    }
    const blocked = [...this.blockedHosts].filter((h) => !this.reportedBlocked.has(h));
    blocked.forEach((h) => this.reportedBlocked.add(h));
    if (blocked.length) {
      out.push(
        `Blocked requests to the internet (no internet for pages unless "allowNetworkCommands" is on): ${blocked.slice(0, 10).join(', ')}. ` +
          'If the app needs these (a CDN script, web font, external API), that part will not work here - say so rather than "fixing" it.'
      );
    }
    if (this.dialogs.length) out.push(...this.dialogs.splice(0));
    return out;
  }

  async close(): Promise<void> {
    try {
      await this.cdp.send('Browser.close', {}, undefined, 3000);
    } catch {
      /* killed below */
    }
    this.cdp?.close('closed');
    if (this.proc && this.proc.exitCode === null) this.proc.kill();
    const dir = this.profileDir;
    setTimeout(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }, () => undefined), 1000);
  }
}

function shortUrl(u: string): string {
  return u.length > 160 ? u.slice(0, 157) + '...' : u;
}

// ---------------------------------------------------------------------------
// Page-side helpers (run inside the page)
// ---------------------------------------------------------------------------

/** Finds an element by CSS selector or by its visible text/label, returns where to click and what it is. */
const FIND_JS = `(function (selector, text, index) {
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const label = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') ||
    el.getAttribute('title') || el.getAttribute('alt') || '').replace(/\\s+/g, ' ').trim();
  let els = [];
  if (selector) {
    try { els = Array.from(document.querySelectorAll(selector)); } catch (e) { return { error: 'bad CSS selector: ' + e.message }; }
  } else if (text) {
    const want = String(text).replace(/\\s+/g, ' ').trim().toLowerCase();
    const pool = Array.from(document.querySelectorAll('a,button,input,select,textarea,label,summary,[role],[onclick],[tabindex],[contenteditable=true],li,td,th,span,div,p,h1,h2,h3,h4,h5,h6'));
    const byLabel = (el) => {
      if (el.tagName === 'LABEL' && el.control) return el.control;
      return el;
    };
    const exact = pool.filter((el) => label(el).toLowerCase() === want && visible(el));
    const fuzzy = pool.filter((el) => label(el).toLowerCase().includes(want) && visible(el));
    // Prefer the innermost match, and real controls over containers.
    const pick = (list) => list.filter((el) => !list.some((o) => o !== el && el.contains(o)));
    els = (exact.length ? pick(exact) : pick(fuzzy)).map(byLabel);
    const fields = Array.from(document.querySelectorAll('input,textarea,select')).filter((el) =>
      visible(el) && ((el.getAttribute('placeholder') || '').toLowerCase().includes(want) || (el.getAttribute('aria-label') || '').toLowerCase().includes(want) || (el.name || '').toLowerCase() === want));
    if (!els.length) els = fields;
  }
  const shown = els.filter(visible);
  const list = shown.length ? shown : els;
  if (!list.length) return { error: selector ? 'no element matches ' + selector : 'no visible element shows the text "' + text + '"' };
  const el = list[Math.min(index || 0, list.length - 1)];
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const desc = '<' + el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + '> "' + label(el).slice(0, 80) + '"';
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, desc, count: list.length, hidden: !shown.length,
    disabled: !!el.disabled };
})`;

/** Title, URL, visible text and the controls on the page with a selector for each. */
const SNAPSHOT_JS = `(function (maxText) {
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^\\w-]/g, '\\\\$&'));
  const selectorFor = (el) => {
    if (el.id && document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id);
    for (const a of ['data-testid', 'data-test', 'name', 'aria-label', 'placeholder']) {
      const v = el.getAttribute(a);
      if (v) { const s = el.tagName.toLowerCase() + '[' + a + '="' + v.replace(/"/g, '\\\\"') + '"]';
        try { if (document.querySelectorAll(s).length === 1) return s; } catch (e) {} }
    }
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && e !== document.body; e = e.parentElement) {
      let part = e.tagName.toLowerCase();
      if (e.id) { parts.unshift('#' + esc(e.id)); break; }
      const sib = e.parentElement ? Array.from(e.parentElement.children).filter((c) => c.tagName === e.tagName) : [];
      if (sib.length > 1) part += ':nth-of-type(' + (sib.indexOf(e) + 1) + ')';
      parts.unshift(part);
    }
    return parts.join(' > ');
  };
  const controls = Array.from(document.querySelectorAll('a[href],button,input,select,textarea,[role=button],[role=link],[role=tab],[role=checkbox],[role=menuitem],[contenteditable=true],summary'))
    .filter(visible).slice(0, 80).map((el) => {
      const tag = el.tagName.toLowerCase();
      const type = el.getAttribute('type');
      const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
      const extra = [];
      if (type) extra.push('type=' + type);
      if (el.placeholder) extra.push('placeholder="' + el.placeholder.slice(0, 40) + '"');
      if ('value' in el && el.value && tag !== 'button') extra.push('value="' + String(el.value).slice(0, 40) + '"');
      if (el.checked) extra.push('checked');
      if (el.disabled) extra.push('disabled');
      if (tag === 'a') extra.push('href=' + (el.getAttribute('href') || '').slice(0, 60));
      return tag + (text ? ' "' + text + '"' : '') + (extra.length ? ' [' + extra.join(', ') + ']' : '') + '  ->  ' + selectorFor(el);
    });
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').trim();
  return { title: document.title, url: location.href, text: text.slice(0, maxText), textLength: text.length, controls };
})`;

const KEYS: Record<string, { code: string; key: string; vk: number; text?: string }> = {
  enter: { code: 'Enter', key: 'Enter', vk: 13, text: '\r' },
  tab: { code: 'Tab', key: 'Tab', vk: 9 },
  escape: { code: 'Escape', key: 'Escape', vk: 27 },
  esc: { code: 'Escape', key: 'Escape', vk: 27 },
  backspace: { code: 'Backspace', key: 'Backspace', vk: 8 },
  delete: { code: 'Delete', key: 'Delete', vk: 46 },
  space: { code: 'Space', key: ' ', vk: 32, text: ' ' },
  arrowup: { code: 'ArrowUp', key: 'ArrowUp', vk: 38 },
  arrowdown: { code: 'ArrowDown', key: 'ArrowDown', vk: 40 },
  arrowleft: { code: 'ArrowLeft', key: 'ArrowLeft', vk: 37 },
  arrowright: { code: 'ArrowRight', key: 'ArrowRight', vk: 39 },
  home: { code: 'Home', key: 'Home', vk: 36 },
  end: { code: 'End', key: 'End', vk: 35 },
  pageup: { code: 'PageUp', key: 'PageUp', vk: 33 },
  pagedown: { code: 'PageDown', key: 'PageDown', vk: 34 },
};

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

let session: BrowserSession | undefined;
let idleTimer: NodeJS.Timeout | undefined;

/** Closes the browser (extension shutdown, or idle). */
export async function shutdownBrowser(): Promise<void> {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
  const s = session;
  session = undefined;
  if (s) await s.close();
}

async function getSession(opts: BrowserOptions): Promise<{ s?: BrowserSession; error?: string }> {
  if (session && session.alive) return { s: session };
  if (session) await shutdownBrowser();
  const exe = findBrowser(opts.browserPath);
  if (!exe) {
    return {
      error: opts.browserPath
        ? `the browser set in "browserPath" (${opts.browserPath}) does not exist.`
        : 'no Edge, Chrome or Chromium was found on this machine. Install one, or set "browserPath" in ~/.lca/setup.json to its program file.',
    };
  }
  const s = new BrowserSession(opts.allowNetwork);
  try {
    await s.launch(exe);
  } catch (err: any) {
    await s.close();
    return { error: `the browser did not start: ${err.message}` };
  }
  session = s;
  return { s };
}

function touch(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => void shutdownBrowser(), IDLE_SHUTDOWN_MS);
  idleTimer.unref?.();
}

async function clickAt(s: BrowserSession, x: number, y: number): Promise<void> {
  await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

async function pressKey(s: BrowserSession, name: string): Promise<string | undefined> {
  const parts = String(name).split('+').map((p) => p.trim());
  const keyName = parts.pop() || '';
  let modifiers = 0;
  for (const m of parts.map((p) => p.toLowerCase())) {
    if (m === 'alt') modifiers |= 1;
    else if (m === 'ctrl' || m === 'control') modifiers |= 2;
    else if (m === 'meta' || m === 'cmd') modifiers |= 4;
    else if (m === 'shift') modifiers |= 8;
    else return `unknown modifier "${m}"`;
  }
  const k = KEYS[keyName.toLowerCase()];
  let def: { code: string; key: string; vk: number; text?: string };
  if (k) def = k;
  else if (keyName.length === 1) {
    const up = keyName.toUpperCase();
    def = { key: keyName, code: /[a-z]/i.test(keyName) ? `Key${up}` : /\d/.test(keyName) ? `Digit${keyName}` : '', vk: up.charCodeAt(0), text: keyName };
  } else return `unknown key "${keyName}". Use Enter, Tab, Escape, Backspace, Delete, Space, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, a single character, or a combination like Ctrl+A.`;
  const text = modifiers & ~8 ? undefined : def.text;
  await s.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, modifiers, ...(text ? { text } : {}) });
  await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, modifiers });
  return undefined;
}

async function locate(s: BrowserSession, args: any): Promise<{ x: number; y: number; desc: string; note?: string } | { error: string }> {
  if (typeof args?.x === 'number' && typeof args?.y === 'number' && !args.selector && !args.text) {
    return { x: args.x, y: args.y, desc: `point (${args.x}, ${args.y})` };
  }
  if (!args?.selector && !args?.text) return { error: 'give "selector" (CSS) or "text" (what the element shows), or x and y.' };
  const r = await s.evaluate(`${FIND_JS}(${JSON.stringify(args.selector || '')}, ${JSON.stringify(args.text || '')}, ${Number(args.index) || 0})`);
  if (!r || r.error) return { error: r?.error || 'element not found' };
  const notes: string[] = [];
  if (r.count > 1) notes.push(`${r.count} elements matched; used #${Math.min(Number(args.index) || 0, r.count - 1)} (pass "index" for another)`);
  if (r.hidden) notes.push('the element is not visible');
  if (r.disabled) notes.push('the element is disabled');
  return { x: r.x, y: r.y, desc: r.desc, note: notes.join('; ') || undefined };
}

// Other agents' names for the same actions.
const ACTION_ALIASES: Record<string, Action> = {
  launch: 'open', navigate: 'open', goto: 'open', go: 'open', visit: 'open', load: 'open',
  fill: 'type', input: 'type', type_text: 'type', key: 'press', keypress: 'press',
  snapshot: 'read', get_text: 'read', text: 'read', content: 'read', evaluate: 'eval', javascript: 'eval',
  js: 'eval', execute: 'eval', logs: 'console', refresh: 'reload', set_viewport: 'resize', quit: 'close',
};

export async function runBrowser(args: any, opts: BrowserOptions): Promise<ToolResult> {
  const rawAction = String(args?.action || '').toLowerCase();
  const action = (ACTION_ALIASES[rawAction] ?? rawAction) as Action;
  if (!BROWSER_ACTIONS.includes(action)) {
    return { ok: false, output: `Error: "action" must be one of: ${BROWSER_ACTIONS.join(', ')}.` };
  }
  if (action === 'close') {
    const was = !!session;
    await shutdownBrowser();
    return { ok: true, output: was ? 'Browser closed.' : 'The browser was not open.' };
  }

  let url: string | undefined;
  if (action === 'open') {
    const n = await normalizeUrl(args?.url);
    if (n.error) return { ok: false, output: `Error: ${n.error}` };
    url = n.url!;
    if (!opts.allowNetwork && !isLocalUrl(url)) {
      return {
        ok: false,
        output:
          `Error: ${url} is not on this machine. The browser opens only local pages (http://localhost:PORT, ` +
          '127.0.0.1, or an HTML file in the project); set "allowNetworkCommands": true to allow others.',
      };
    }
  } else if (!session?.alive) {
    return { ok: false, output: 'Error: the browser is not open. Start with action "open" and a url.' };
  }

  const { s, error } = await getSession(opts);
  if (!s) return { ok: false, output: `Error: ${error}` };
  touch();

  const lines: string[] = [];
  let shoot = args?.screenshot !== false && opts.attachImages;
  let pageText = !opts.attachImages;
  let ok = true;
  try {
    switch (action) {
      case 'open': {
        s.lastDocStatus = undefined;
        s.loading = true;
        const nav = await s.send('Page.navigate', { url });
        if (nav.errorText) {
          s.loading = false;
          const refused = /CONNECTION_REFUSED|ADDRESS_UNREACHABLE|EMPTY_RESPONSE/.test(nav.errorText);
          return {
            ok: false,
            output:
              `Error: could not open ${url}: ${nav.errorText}.` +
              (refused ? ' Nothing is answering there - start the dev server first (execute_command with background: true), and check the port it prints.' : ''),
          };
        }
        if (!(await s.waitForLoad(Number(args?.timeout_ms) || NAV_TIMEOUT_MS))) lines.push('(The page did not finish loading in time; showing it as it is.)');
        await s.settle();
        if (s.lastDocStatus && s.lastDocStatus >= 400) {
          lines.push(`The server answered HTTP ${s.lastDocStatus} for the page.`);
          ok = false;
        }
        pageText = true;
        break;
      }
      case 'click': {
        const at = await locate(s, args);
        if ('error' in at) return { ok: false, output: `Error: ${at.error}` + eventsSuffix(s) };
        await clickAt(s, at.x, at.y);
        await s.settle();
        lines.push(`Clicked ${at.desc}.${at.note ? ` Note: ${at.note}.` : ''}`);
        break;
      }
      case 'type': {
        if (typeof args?.value !== 'string' && typeof args?.text !== 'string') return { ok: false, output: 'Error: "value" (the text to type) is required.' };
        const value = typeof args?.value === 'string' ? args.value : args.text;
        const target = typeof args?.value === 'string' ? args : { ...args, text: undefined };
        let desc = 'the focused element';
        if (target.selector || target.text || (typeof target.x === 'number' && typeof target.y === 'number')) {
          const at = await locate(s, target);
          if ('error' in at) return { ok: false, output: `Error: ${at.error}` + eventsSuffix(s) };
          await clickAt(s, at.x, at.y);
          desc = at.desc;
        }
        if (args?.clear !== false) {
          await s.evaluate(`(function(){const el=document.activeElement; if(!el) return;
            if ('value' in el && (el.tagName==='INPUT'||el.tagName==='TEXTAREA')) {
              const proto = el.tagName==='INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
              Object.getOwnPropertyDescriptor(proto,'value').set.call(el,''); el.dispatchEvent(new Event('input',{bubbles:true}));
            } else if (el.isContentEditable) { document.execCommand('selectAll'); document.execCommand('delete'); } })()`);
        }
        await s.send('Input.insertText', { text: value });
        if (args?.submit) await pressKey(s, 'Enter');
        await s.settle();
        lines.push(`Typed ${JSON.stringify(value.length > 80 ? value.slice(0, 77) + '...' : value)} into ${desc}${args?.submit ? ' and pressed Enter' : ''}.`);
        break;
      }
      case 'press': {
        const err = await pressKey(s, args?.key || args?.value || '');
        if (err) return { ok: false, output: `Error: ${err}` };
        await s.settle();
        lines.push(`Pressed ${args?.key || args?.value}.`);
        break;
      }
      case 'select': {
        if (!args?.selector) return { ok: false, output: 'Error: "selector" (the <select>) and "value" (option value or text) are required.' };
        const r = await s.evaluate(`(function(sel, want){const el=document.querySelector(sel); if(!el) return 'no element matches '+sel;
          if(el.tagName!=='SELECT') return sel+' is a <'+el.tagName.toLowerCase()+'>, not a <select>';
          const opt=Array.from(el.options).find(o=>o.value===want)||Array.from(el.options).find(o=>o.text.trim()===want)||Array.from(el.options).find(o=>o.text.toLowerCase().includes(String(want).toLowerCase()));
          if(!opt) return 'no option "'+want+'"; options: '+Array.from(el.options).map(o=>o.text.trim()).slice(0,30).join(' | ');
          el.value=opt.value; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return 'ok:'+opt.text.trim();})(${JSON.stringify(args.selector)}, ${JSON.stringify(String(args?.value ?? ''))})`);
        if (typeof r !== 'string' || !r.startsWith('ok:')) return { ok: false, output: `Error: ${r}` };
        await s.settle();
        lines.push(`Selected "${r.slice(3)}" in ${args.selector}.`);
        break;
      }
      case 'read':
        pageText = true;
        shoot = false;
        break;
      case 'screenshot': {
        if (!opts.attachImages) {
          lines.push('(This model is not set up to take pictures, so the page is described as text instead.)');
          pageText = true;
        }
        break;
      }
      case 'eval': {
        if (!args?.script || typeof args.script !== 'string') return { ok: false, output: 'Error: "script" (a JavaScript expression) is required.' };
        let value: any;
        try {
          value = await s.evaluate(args.script, Number(args?.timeout_ms) || 15_000);
        } catch (err: any) {
          return { ok: false, output: `Error: the script threw: ${String(err.message).slice(0, 2000)}` + eventsSuffix(s) };
        }
        await s.settle(1500);
        let text = value === undefined ? 'undefined' : typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        if (text.length > MAX_EVAL_CHARS) text = text.slice(0, MAX_EVAL_CHARS) + `\n…[${text.length - MAX_EVAL_CHARS} more characters]`;
        lines.push(`Result:\n${text}`);
        shoot = shoot && args?.screenshot === true;
        break;
      }
      case 'wait': {
        const timeout = Math.min(Number(args?.timeout_ms) || 10_000, 60_000);
        if (!args?.text && !args?.selector) {
          await sleep(Math.min(Number(args?.timeout_ms) || 1000, 30_000));
          await s.settle();
          lines.push('Waited.');
          break;
        }
        const until = Date.now() + timeout;
        const check = args.selector
          ? `!!document.querySelector(${JSON.stringify(args.selector)})`
          : `(document.body ? document.body.innerText : '').toLowerCase().includes(${JSON.stringify(String(args.text).toLowerCase())})`;
        let found = false;
        while (Date.now() < until) {
          if (await s.evaluate(check).catch(() => false)) {
            found = true;
            break;
          }
          await sleep(200);
        }
        lines.push(found ? `Found ${args.selector ? args.selector : `"${args.text}"`}.` : `Not found after ${timeout / 1000}s: ${args.selector ? args.selector : `"${args.text}"`}.`);
        ok = found;
        break;
      }
      case 'console': {
        const level = String(args?.value || '').toLowerCase();
        const entries = s.logs.filter((e) => !level || e.level === level).slice(-100);
        lines.push(entries.length ? `Console (${entries.length} of ${s.logs.length} kept):\n` + entries.map((e) => `  [${e.level}] ${e.text}`).join('\n') : 'The console is empty.');
        if (s.failedRequests.length) lines.push(`Failed requests:\n` + s.failedRequests.slice(-30).map((f) => `  ${f}`).join('\n'));
        s.reportedUpTo = s.logs.length;
        s.reportedFailed = s.failedRequests.length;
        shoot = false;
        break;
      }
      case 'back':
        await s.evaluate('history.back()');
        await s.settle();
        lines.push('Went back.');
        break;
      case 'reload':
        s.loading = true;
        await s.send('Page.reload', { ignoreCache: true });
        await s.waitForLoad(NAV_TIMEOUT_MS);
        await s.settle();
        lines.push('Reloaded.');
        break;
      case 'resize': {
        const w = Math.round(Number(args?.width)), h = Math.round(Number(args?.height));
        if (!(w >= 200 && w <= 4000 && h >= 200 && h <= 4000)) return { ok: false, output: 'Error: "width" and "height" must be 200-4000 pixels.' };
        await s.setViewport(w, h);
        await s.settle(1000);
        lines.push(`Viewport is now ${w} x ${h}${w < 768 ? ' (mobile)' : ''}.`);
        break;
      }
    }

    const snap = await s.evaluate(`${SNAPSHOT_JS}(${pageText ? MAX_TEXT_CHARS : 0})`).catch(() => undefined);
    const head: string[] = [];
    if (snap) head.push(`Page: ${snap.url}${snap.title ? `  (title "${snap.title}")` : ''}`);
    const body = [...head, ...lines, ...s.newEvents()];
    if (snap && pageText) {
      body.push(`Visible text${snap.textLength > MAX_TEXT_CHARS ? ` (first ${MAX_TEXT_CHARS} of ${snap.textLength} characters)` : ''}:\n${snap.text || '(none)'}`);
      if (snap.controls?.length) body.push(`Controls (text -> selector to use):\n` + snap.controls.map((c: string) => `  ${c}`).join('\n'));
    }
    let images: ImageAttachment[] | undefined;
    if (shoot) {
      try {
        images = [await s.screenshot(!!args?.full_page)];
        body.push('A screenshot of the page is attached.');
      } catch (err: any) {
        body.push(`(No screenshot: ${err.message})`);
      }
    }
    return { ok, output: body.join('\n'), ...(images ? { images } : {}) };
  } catch (err: any) {
    if (!s.alive) await shutdownBrowser();
    return { ok: false, output: `Error: ${err?.message || String(err)}` + (s.alive ? eventsSuffix(s) : ' The browser was closed; "open" starts it again.') };
  }
}

function eventsSuffix(s: BrowserSession): string {
  const ev = s.newEvents();
  return ev.length ? '\n' + ev.join('\n') : '';
}

