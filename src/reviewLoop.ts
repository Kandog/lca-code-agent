import * as fs from 'fs/promises';
import * as path from 'path';
import { ChatMessage } from './openaiClient';
import {
  runAgentTurn,
  ApprovalRequester,
  StreamNotifier,
  AgentEvent,
  TurnResult,
  newTurnResult,
  reviewExecuteCommand,
  readProjectConfigText,
  isInsideDir,
  CODE_FILE,
  PLATFORM_LABEL,
  modelKeyFor,
  REPORT_TOOL_DEF,
} from './agentLoop';
import { getContextLimits } from './contextManager';
import * as tools from './tools';
import { FileStateTracker } from './fileState';
import { readSetupConfig, SetupConfig } from './setupConfig';
import { getWorkspaceRootReal } from './pathGuard';
import { checkpoint, checkpointTip, diffBetween } from './gitBaseline';
import { log, logError } from './logger';
import {
  Finding,
  ConfirmedBug,
  REVIEW_DIR,
  normalizeFindings,
  findingKey,
  meetsSeverity,
  isBrokenRepro,
  scanSecrets,
  secretStillPresent,
  parseBandit,
  parseSemgrep,
  ScanResult,
  describeFinding,
  buildReviewerSystemPrompt,
  buildReviewerBrief,
  buildFixRequest,
  clip,
} from './reviewFindings';

/**
 * The evidence-gated review loop. After the main agent finishes a turn that
 * changed code, a separate reviewer agent (fresh context, optionally another
 * model) tests the change and reports defects, each with a reproduction
 * command. The extension - not a model - runs every reproduction: only the
 * ones that actually fail go back to the main agent to fix. Then the
 * reproductions are re-run and the reviewer looks at the fix, until nothing
 * is confirmed, a defect survived two fix attempts, or maxReviewRounds is used.
 * Whatever is left is reported to the user.
 */

const FIX_ATTEMPTS_PER_BUG = 2;
// Share of the reviewer model's context window the diff may take, when the window is known.
const DIFF_SHARE = 0.25;
// The main agent's closing summary carried into a fix turn.
const MAX_SUMMARY_CHARS = 4000;
const REPRO_TIMEOUT_MS = 120_000;

export interface ReviewContext {
  /** The main agent's conversation; fix requests and fix turns are appended to it. */
  history: ChatMessage[];
  /** How the main turn that just ended went. */
  firstTurn: TurnResult;
  /** What the user asked for in that turn. */
  userRequest: string;
  requestApproval: ApprovalRequester;
  notify: StreamNotifier;
  autoApprove: boolean;
  maxSteps: number;
  /** The main agent's file tracker. */
  tracker: FileStateTracker;
  /** The user's Stop. */
  shouldStop?: () => boolean;
  signal?: AbortSignal;
}

type ReproStatus = 'confirmed' | 'passed' | 'broken' | 'blocked' | 'denied';

/** Whether the turn that just ended should be reviewed, and if not, why (undefined = say nothing). */
export function reviewSkipReason(cfg: SetupConfig, turn: TurnResult): string | undefined | null {
  if (cfg.reviewMode === 'off' || !cfg.toolsEnabled) return undefined;
  if (turn.outcome !== 'complete' || !turn.codeChanged) return undefined;
  if (!cfg.executeCommandEnabled) return 'Review skipped: the reviewer needs execute_command, which is turned off.';
  return null;
}

export async function runReviewLoop(ctx: ReviewContext): Promise<ChatMessage[]> {
  const cfg = readSetupConfig();
  const skip = reviewSkipReason(cfg, ctx.firstTurn);
  if (skip !== null) {
    if (skip) ctx.notify({ type: 'review', message: skip });
    return ctx.history;
  }

  let root: string;
  try {
    root = await getWorkspaceRootReal();
  } catch {
    return ctx.history;
  }

  let history = ctx.history;
  const asReviewer = (event: AgentEvent) =>
    ctx.notify({ ...(event.type === 'task_complete' ? { type: 'assistant_text', text: event.text } : event), actor: 'reviewer' } as AgentEvent);
  const reviewerTracker = new FileStateTracker();
  const isReviewerFile = (p: string) => !!p && reviewerTracker.isCreated(path.resolve(root, p.replace(/^["']|["']$/g, '')));
  const trustedUrls = [cfg.baseUrl, cfg.anthropicBaseUrl].filter(Boolean);
  let configText: string | undefined;
  // Commands the user already approved in this review, so a re-run doesn't ask again.
  const approvedCommands = new Set<string>();

  const open: ConfirmedBug[] = [];
  const fixed: ConfirmedBug[] = [];
  const gaveUp: ConfirmedBug[] = [];
  const unconfirmed: { finding: Finding; why: string }[] = [];
  const minor: Finding[] = [];
  const seen = new Set<string>();

  let base = ctx.firstTurn.baseCommit;
  let changedFiles = [...ctx.firstTurn.changedFiles];

  // First pass: is the change big enough to be worth a review?
  if (cfg.reviewMode === 'on-finish' && base) {
    const d = await diffBetween(root, base, undefined, ['.lca']);
    if (d && d.changedLines < cfg.reviewMinChangedLines) {
      ctx.notify({
        type: 'review',
        message: `Review skipped: a small change (${d.changedLines} line(s); "reviewMinChangedLines" is ${cfg.reviewMinChangedLines}).`,
      });
      return history;
    }
  }

  /** Runs a reproduction the way the extension runs any model-written command: risk checks and approval first. */
  async function runRepro(command: string): Promise<{ status: ReproStatus; output: string }> {
    const review = await reviewExecuteCommand(command, trustedUrls, isReviewerFile, (configText ??= await readProjectConfigText(root)));
    if (review.risk.categories.includes('network') && !cfg.allowNetworkCommands) {
      return { status: 'blocked', output: 'the reproduction would reach the network' };
    }
    if (review.risk.flagged && cfg.blockRiskyCommands) {
      return { status: 'blocked', output: `flagged as ${review.risk.categories.join('/')}` };
    }
    const needsApproval = review.risk.flagged || (review.approvalReasons.length > 0 && !ctx.autoApprove);
    if (needsApproval && !approvedCommands.has(command)) {
      const note = `The extension wants to run the reviewer's reproduction to check the bug is real.${
        review.approvalReasons.length ? ` It ${review.approvalReasons.join('; ')}.` : ''
      }`;
      const ok = await ctx.requestApproval('execute_command', { command }, undefined, {
        riskCategories: review.risk.categories,
        riskReasons: review.risk.reasons,
        note,
      });
      if (!ok) return { status: 'denied', output: 'you denied running it' };
      approvedCommands.add(command);
    }
    const r = await tools.executeCommand(command, REPRO_TIMEOUT_MS);
    if (cfg.gitCheckpoints) {
      const cp = await checkpoint(root, `LCA review: run ${command.split('\n')[0].slice(0, 150)}`);
      const touched = cp?.changed.filter((c) => !isInsideDir(root, c.path, '.lca')) ?? [];
      if (cp && touched.length) {
        ctx.notify({
          type: 'notice',
          message: `The reproduction \`${command}\` changed ${touched.map((c) => c.path).join(', ')} (checkpoint ${cp.commit}).`,
        });
      }
    }
    if (r.ok) return { status: 'passed', output: r.output };
    return { status: isBrokenRepro(r.output) ? 'broken' : 'confirmed', output: r.output };
  }

  /** Whether a confirmed bug still shows: its reproduction still fails, or its scanner rule still fires. */
  async function stillFailing(bug: ConfirmedBug): Promise<{ failing: boolean; evidence: string }> {
    const f = bug.finding;
    if (f.reproCommand) {
      const r = await runRepro(f.reproCommand);
      // Can't re-run it (denied/blocked/now broken): count it as not fixed, rather than claim a fix nobody saw.
      return { failing: r.status !== 'passed', evidence: r.output };
    }
    if (f.source === 'secrets' && f.file) {
      const content = await tools.peekFile(f.file);
      return { failing: content !== null && secretStillPresent(content, f.ruleId ?? ''), evidence: bug.evidence };
    }
    if ((f.source === 'bandit' || f.source === 'semgrep') && f.file) {
      const res = await runScanner(f.source, [f.file]);
      const hit = res?.confirmed.find((c) => c.ruleId === f.ruleId);
      return { failing: !!hit, evidence: hit ? describeFinding(hit) : bug.evidence };
    }
    return { failing: false, evidence: bug.evidence };
  }

  async function runScanner(kind: 'bandit' | 'semgrep', files: string[]): Promise<ScanResult | undefined> {
    const quoted = files.map((f) => `"${f.replace(/"/g, '')}"`).join(' ');
    if (kind === 'bandit') {
      const py = files.filter((f) => /\.pyw?$/i.test(f));
      if (!py.length || !(await hasTool('bandit --version'))) return undefined;
      const r = await tools.executeCommand(`bandit -q -f json -ll ${py.map((f) => `"${f.replace(/"/g, '')}"`).join(' ')}`, REPRO_TIMEOUT_MS);
      return parseBandit(r.output);
    }
    const config = await localSemgrepConfig(root);
    if (!config || !(await hasTool('semgrep --version'))) return undefined;
    const r = await tools.executeCommand(
      `semgrep scan --metrics=off --disable-version-check --quiet --json --config "${config}" ${quoted}`,
      REPRO_TIMEOUT_MS
    );
    return parseSemgrep(r.output);
  }

  /** Offline scanners over the changed code: high-severity results count as confirmed, the rest are hints. */
  async function scan(diffText: string | undefined, files: string[]): Promise<ScanResult> {
    const out: ScanResult = { confirmed: [], hints: [] };
    if (!cfg.securityScanners) return out;
    if (diffText) out.confirmed.push(...scanSecrets(diffText));
    const code = files.filter((f) => CODE_FILE.test(f) && !isInsideDir(root, f, '.lca'));
    for (const kind of ['bandit', 'semgrep'] as const) {
      try {
        const res = code.length ? await runScanner(kind, code) : undefined;
        if (res) {
          out.confirmed.push(...res.confirmed);
          out.hints.push(...res.hints);
        }
      } catch (err) {
        logError(`review: ${kind} failed`, err);
      }
    }
    return out;
  }

  /** Accepts a finding into the open list once (later reports of the same bug are ignored). */
  function accept(finding: Finding, evidence: string): boolean {
    const key = findingKey(finding);
    if (seen.has(key)) return false;
    seen.add(key);
    open.push({ finding, evidence, attempts: 0 });
    return true;
  }

  for (let round = 1; round <= cfg.maxReviewRounds + 1; round++) {
    if (ctx.shouldStop?.()) break;
    // 1. After a fix: re-run every reproduction (open and earlier-fixed ones, to catch regressions). Cheap and deterministic.
    if (round > 1) {
      for (const bug of [...open]) {
        const r = await stillFailing(bug);
        if (r.failing) {
          bug.evidence = r.evidence;
          if (bug.attempts >= FIX_ATTEMPTS_PER_BUG) {
            open.splice(open.indexOf(bug), 1);
            gaveUp.push(bug);
          }
        } else {
          open.splice(open.indexOf(bug), 1);
          fixed.push(bug);
        }
      }
      for (const bug of [...fixed]) {
        if (!bug.finding.reproCommand) continue;
        const r = await stillFailing(bug);
        if (r.failing) {
          fixed.splice(fixed.indexOf(bug), 1);
          bug.evidence = r.evidence;
          bug.attempts = 0;
          open.push(bug);
          ctx.notify({ type: 'review', message: `Regression: "${bug.finding.title}" fails again after the latest fix.` });
        }
      }
      const status = `${fixed.length} fixed, ${open.length} still open${gaveUp.length ? `, ${gaveUp.length} given up` : ''}`;
      ctx.notify({ type: 'review', message: `Re-ran the reproductions: ${status}.` });
    }
    // The last pass only verifies the last fix.
    if (round > cfg.maxReviewRounds) break;

    // 2. What changed since the last review (the whole task first, then each fix).
    const d = base ? await diffBetween(root, base, undefined, ['.lca']) : undefined;
    const files = d?.files ?? changedFiles.filter((f) => !isInsideDir(root, f, '.lca'));
    if (round > 1 && d && !d.files.length) {
      ctx.notify({ type: 'review', message: 'The fix changed no project files; nothing new to review.' });
    } else {
      // 3. Scanners, then the reviewer agent.
      const scanned = await scan(d?.diff, files);
      let newCount = 0;
      for (const f of scanned.confirmed) if (accept(f, `Reported by ${f.source}: ${describeFinding(f)}`)) newCount++;

      ctx.notify({
        type: 'review',
        message:
          `Review round ${round}/${cfg.maxReviewRounds}: an independent reviewer${cfg.reviewerModel ? ` (${cfg.reviewerModel})` : ''} ` +
          `is testing ${files.length ? files.slice(0, 8).join(', ') + (files.length > 8 ? ', ...' : '') : 'the change'}...`,
      });
      let report: any;
      const reviewerTurn = newTurnResult();
      const reviewerHistory: ChatMessage[] = [
        { role: 'system', content: buildReviewerSystemPrompt(root, PLATFORM_LABEL) },
        {
          role: 'user',
          content: buildReviewerBrief({
            userRequest: ctx.userRequest,
            plan: latestPlan(history),
            diff: d?.diff,
            diffBudget: diffBudget(cfg),
            changedFiles: files,
            hints: scanned.hints,
            known: [...open, ...gaveUp].map((b) => b.finding),
            round,
          }),
        },
      ];
      try {
        await runAgentTurn(reviewerHistory, ctx.requestApproval, asReviewer, ctx.autoApprove, cfg.reviewMaxSteps, 'act', reviewerTracker, {
          role: 'reviewer',
          model: cfg.reviewerModel || undefined,
          writableDir: REVIEW_DIR,
          shouldStop: ctx.shouldStop,
          signal: ctx.signal,
          finishTool: { def: REPORT_TOOL_DEF, onCall: (r: any) => (report = r), required: true, result: 'Report received.' },
          result: reviewerTurn,
        });
      } catch (err) {
        logError('review: reviewer turn failed', err);
      }

      if (report === undefined) {
        ctx.notify({
          type: 'review',
          message: 'The reviewer did not deliver a report, so this round found nothing it could prove.',
        });
      } else {
        if (typeof report.summary === 'string' && report.summary.trim()) {
          ctx.notify({ type: 'review', message: `Reviewer: ${clip(report.summary.trim(), 600)}` });
        }
        // 4. The evidence gate: the extension runs every reproduction itself.
        for (const f of normalizeFindings(report)) {
          if (seen.has(findingKey(f))) continue;
          if (!meetsSeverity(f.severity, cfg.reviewMinSeverity)) {
            seen.add(findingKey(f));
            minor.push(f);
            continue;
          }
          if (!f.reproCommand) {
            seen.add(findingKey(f));
            unconfirmed.push({ finding: f, why: 'no reproduction given' });
            continue;
          }
          const r = await runRepro(f.reproCommand);
          if (r.status === 'confirmed') {
            if (accept(f, r.output)) newCount++;
          } else {
            seen.add(findingKey(f));
            const why = {
              passed: 'the reproduction passed when the extension ran it',
              broken: 'the reproduction failed because of its own error',
              blocked: `the reproduction was not run (${r.output})`,
              denied: 'you chose not to run the reproduction',
            }[r.status as Exclude<ReproStatus, 'confirmed'>];
            unconfirmed.push({ finding: f, why });
            log(`review: discarded "${f.title}": ${why}\n${clip(r.output, 2000)}`);
          }
        }
      }
      ctx.notify({
        type: 'review',
        message: newCount
          ? `Confirmed ${newCount} new defect(s):\n${open.slice(-newCount).map((b) => `• ${describeFinding(b.finding)}`).join('\n')}`
          : 'No new defects confirmed in this round.',
      });
    }

    if (!open.length) break;

    // 5. Hand the confirmed defects to the main agent.
    open.forEach((b) => b.attempts++);
    // The fix runs on a fresh, short conversation - the request, what the agent said it did, and the defects -
    // not on the whole task's history, which is often near the context window by now. Its messages are added
    // to the chat's history afterwards, so the session keeps everything.
    const fixRequest: ChatMessage = { role: 'user', content: buildFixRequest(open, round), synthetic: true };
    const work = compactFixConversation(history, ctx.userRequest, fixRequest);
    const firstNew = work.length - 1;
    ctx.notify({ type: 'review', message: `Sending ${open.length} confirmed defect(s) to the agent to fix...` });
    base = await checkpointTip(root);
    const fixTurn = newTurnResult();
    const fixTracker = ctx.tracker.forkCreated();
    const done = await runAgentTurn(work, ctx.requestApproval, ctx.notify, ctx.autoApprove, ctx.maxSteps, 'act', fixTracker, {
      protectedDirs: [REVIEW_DIR],
      result: fixTurn,
      shouldStop: ctx.shouldStop,
      signal: ctx.signal,
    });
    ctx.tracker.adoptCreated(fixTracker);
    history.push(...done.slice(firstNew));
    base = fixTurn.baseCommit ?? base;
    changedFiles = [...fixTurn.changedFiles];
    if (fixTurn.outcome !== 'complete' && fixTurn.outcome !== 'reply') {
      ctx.notify({ type: 'review', message: 'The fix turn did not finish, so the review stopped here.' });
      break;
    }
  }

  ctx.notify({ type: 'review', message: finalReport(open, fixed, gaveUp, unconfirmed, minor) });
  return history;
}

function finalReport(
  open: ConfirmedBug[],
  fixed: ConfirmedBug[],
  gaveUp: ConfirmedBug[],
  unconfirmed: { finding: Finding; why: string }[],
  minor: Finding[]
): string {
  const remaining = [...open, ...gaveUp];
  const lines: string[] = [
    remaining.length
      ? `Review finished with ${remaining.length} confirmed defect(s) NOT fixed - check these before relying on the change:`
      : fixed.length
        ? `Review passed: all ${fixed.length} confirmed defect(s) were fixed and their reproductions now pass.`
        : 'Review passed: the reviewer found no defect it could reproduce.',
  ];
  for (const b of remaining) {
    lines.push(`• ${describeFinding(b.finding)}${b.finding.reproCommand ? ` - reproduce: ${b.finding.reproCommand}` : ''}`);
  }
  if (fixed.length && remaining.length) lines.push(`Fixed: ${fixed.map((b) => b.finding.title).join('; ')}.`);
  if (unconfirmed.length) {
    lines.push('Suspected but not confirmed (not sent to the agent):');
    for (const u of unconfirmed.slice(0, 10)) lines.push(`• ${describeFinding(u.finding)} - ${u.why}`);
  }
  if (minor.length) {
    lines.push(`Below the "reviewMinSeverity" threshold (not sent): ${minor.slice(0, 10).map((f) => f.title).join('; ')}.`);
  }
  if (fixed.length || remaining.length) lines.push(`The reproductions are kept in ${REVIEW_DIR}/ as regression tests.`);
  return lines.join('\n');
}

/**
 * The conversation a fix turn starts from: the system message, the user's
 * request, the agent's own closing summary of what it changed, and the fix
 * request. Files are read again as needed, so nothing stale is carried over.
 */
export function compactFixConversation(history: ChatMessage[], userRequest: string, fixRequest: ChatMessage): ChatMessage[] {
  const out: ChatMessage[] = history[0]?.role === 'system' ? [history[0]] : [];
  out.push({ role: 'user', content: userRequest });
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === 'assistant' && m.content && !m.tool_calls?.length) {
      out.push({ role: 'assistant', content: clip(m.content, MAX_SUMMARY_CHARS) });
      break;
    }
    if (m.role === 'user' && !m.synthetic) break;
  }
  if (out[out.length - 1].role === 'user') out.push({ role: 'assistant', content: 'I finished the change.' });
  out.push(fixRequest);
  return out;
}

/** How much diff the reviewer gets: a quarter of its model's window when that is known. */
function diffBudget(cfg: SetupConfig): number | undefined {
  const limits = getContextLimits(modelKeyFor(cfg, cfg.reviewerModel || undefined), cfg.contextWindowTokens);
  const window = limits.window ?? limits.maxPromptTokens;
  return window ? Math.max(4000, Math.floor(window * limits.charsPerToken * DIFF_SHARE)) : undefined;
}

/** The steps of the main agent's latest update_plan call. */
function latestPlan(history: ChatMessage[]): string[] {
  for (let i = history.length - 1; i >= 0; i--) {
    const calls = (history[i] as any).tool_calls as any[] | undefined;
    const call = calls?.find((c) => c.function?.name === 'update_plan');
    if (!call) continue;
    try {
      const steps = JSON.parse(call.function.arguments || '{}').steps;
      return Array.isArray(steps) ? steps.map((s: any) => String(s?.text ?? '')).filter(Boolean).slice(0, 40) : [];
    } catch {
      return [];
    }
  }
  return [];
}

const toolAvailable = new Map<string, Promise<boolean>>();

function hasTool(versionCommand: string): Promise<boolean> {
  let p = toolAvailable.get(versionCommand);
  if (!p) {
    p = tools.executeCommand(versionCommand, 30_000).then((r) => r.ok, () => false);
    toolAvailable.set(versionCommand, p);
  }
  return p;
}

/** A semgrep rules file kept in the project; semgrep's registry configs need the network, so only local rules are used. */
async function localSemgrepConfig(root: string): Promise<string | undefined> {
  for (const name of ['.semgrep.yml', '.semgrep.yaml', '.semgrep']) {
    try {
      await fs.stat(path.join(root, name));
      return name;
    } catch {
      /* not there */
    }
  }
  return undefined;
}
