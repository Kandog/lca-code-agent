import * as path from 'path';
import { writeProjectFile, readProjectFile } from './projectFiles';
import { ChatMessage, ToolDefinition } from './types';
import { runAgentTurn, ApprovalRequester, StreamNotifier, FinishTool, newTurnResult } from './agentLoop';
import { FileStateTracker } from './fileState';
import { readSetupConfig } from './setupConfig';
import { runVerify, verifyFixRequest } from './verify';
import { logError } from './logger';

/**
 * The task runner: a request too big to finish well in one conversation is
 * split into a list of small tasks, and each task runs in its OWN fresh
 * conversation - the system prompt, a brief (the goal, the plan, short
 * summaries of the finished tasks, and this task), and nothing else. So the
 * size of the whole job is no longer limited by one context window, and a
 * task that goes in circles uses up its own step budget only.
 *
 * Tasks run one after another (one model server, and they touch the same
 * files). Each ends by calling task_done with a summary that the next tasks
 * are given. The plan lives in .lca/plan.json (with a readable .lca/plan.md),
 * so a stopped run can be continued with "/tasks continue".
 */

export const RUN_PLAN_TOOL = 'run_task_plan';
export const TASK_DONE_TOOL = 'task_done';
export const PLAN_JSON = path.join('.lca', 'plan.json');
export const PLAN_MD = path.join('.lca', 'plan.md');
const MAX_TASKS = 20;
const MAX_SUMMARY_CHARS = 1500;

export const RUN_PLAN_TOOL_DEF: ToolDefinition = {
  type: 'function',
  function: {
    name: RUN_PLAN_TOOL,
    description:
      'Hand a big request to the extension as a list of tasks instead of doing it all yourself in this ' +
      'conversation. Use it when the work has more than about 4 distinct steps, or spans several files or parts ' +
      'of the program - each task then runs in its own fresh conversation with the whole context window, and is ' +
      'checked before the next starts. Investigate first as needed (read the relevant code), then call this ' +
      'INSTEAD of starting the changes. The user approves the plan before it runs. Make each task small and ' +
      'self-contained: one change that can be verified on its own, in the order they must happen.',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'The overall goal, in one or two sentences.' },
        tasks: {
          type: 'array',
          description: 'The tasks in order, 2 to 20.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short imperative title.' },
              details: {
                type: 'string',
                description: 'What to do and where: files, functions, approach, and facts you found that this task needs.',
              },
              done_when: { type: 'string', description: 'How to tell it is done: the check to run and what it must show.' },
            },
            required: ['title', 'details', 'done_when'],
          },
        },
      },
      required: ['goal', 'tasks'],
    },
  },
};

export const TASK_DONE_TOOL_DEF: ToolDefinition = {
  type: 'function',
  function: {
    name: TASK_DONE_TOOL,
    description:
      'Finish your task. Call it exactly once, at the end: status "done" when the task is complete and verified, ' +
      '"blocked" when it cannot be completed (say why). The summary is all that later tasks will know about your ' +
      'work, so include the files you changed, what changed, how you verified it, and anything they must know.',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['done', 'blocked'] },
        summary: { type: 'string' },
      },
      required: ['status', 'summary'],
    },
  },
};

export type TaskStatus = 'pending' | 'done' | 'blocked' | 'failed';

export interface PlanTask {
  title: string;
  details: string;
  doneWhen: string;
  status: TaskStatus;
  summary?: string;
}

export interface TaskPlan {
  goal: string;
  request: string;
  createdAt: string;
  tasks: PlanTask[];
}

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

/** The run_task_plan arguments as a plan; undefined when there is nothing worth running as tasks. */
export function normalizePlan(args: any, request: string): TaskPlan | undefined {
  const tasks: PlanTask[] = (Array.isArray(args?.tasks) ? args.tasks : [])
    .map((t: any) => ({
      title: str(t?.title, 200),
      details: str(t?.details, 4000),
      doneWhen: str(t?.done_when, 1000),
      status: 'pending' as TaskStatus,
    }))
    .filter((t: PlanTask) => t.title)
    .slice(0, MAX_TASKS);
  if (tasks.length < 2) return undefined;
  return { goal: str(args?.goal, 1000) || request.slice(0, 1000), request, createdAt: new Date().toISOString(), tasks };
}

const MARK: Record<TaskStatus, string> = { pending: '[ ]', done: '[x]', blocked: '[!]', failed: '[!]' };

/** The plan as the user reads it in .lca/plan.md and in the approval prompt. */
export function renderPlan(plan: TaskPlan): string {
  const lines = [`# Task plan`, '', `**Goal:** ${plan.goal}`, ''];
  plan.tasks.forEach((t, i) => {
    lines.push(`- ${MARK[t.status]} ${i + 1}. ${t.title}${t.status === 'blocked' || t.status === 'failed' ? ` (${t.status})` : ''}`);
    if (t.details) lines.push(`  - What: ${t.details.replace(/\n+/g, ' ')}`);
    if (t.doneWhen) lines.push(`  - Done when: ${t.doneWhen.replace(/\n+/g, ' ')}`);
    if (t.summary) lines.push(`  - Result: ${t.summary.replace(/\n+/g, ' ')}`);
  });
  return lines.join('\n') + '\n';
}

export async function savePlan(root: string, plan: TaskPlan): Promise<void> {
  await writeProjectFile(root, PLAN_JSON, JSON.stringify(plan, null, 2) + '\n');
  await writeProjectFile(
    root,
    PLAN_MD,
    renderPlan(plan) + '\n_Written by LCA Code Agent. The plan it runs is plan.json; type /tasks continue to resume it._\n'
  );
}

const STATUSES: TaskStatus[] = ['pending', 'done', 'blocked', 'failed'];

/**
 * The saved plan, checked field by field (it is a file in the project, so anything may be in it), and
 * whether this extension wrote it on this computer - /tasks continue runs it as the user's instructions.
 */
export async function loadPlan(root: string): Promise<{ plan: TaskPlan; trusted: boolean } | undefined> {
  const file = await readProjectFile(root, PLAN_JSON);
  if (!file) return undefined;
  let raw: any;
  try {
    raw = JSON.parse(file.content);
  } catch {
    return undefined;
  }
  const tasks: PlanTask[] = (Array.isArray(raw?.tasks) ? raw.tasks : [])
    .slice(0, MAX_TASKS)
    .map((t: any) => ({
      title: str(t?.title, 200),
      details: str(t?.details, 4000),
      doneWhen: str(t?.doneWhen, 1000),
      status: STATUSES.includes(t?.status) ? t.status : 'pending',
      summary: str(t?.summary, MAX_SUMMARY_CHARS) || undefined,
    }))
    .filter((t: PlanTask) => t.title);
  if (!tasks.length) return undefined;
  const plan: TaskPlan = { goal: str(raw.goal, 1000), request: str(raw.request, 20000), createdAt: str(raw.createdAt, 40), tasks };
  return { plan, trusted: file.trusted };
}

/** Everything a task's fresh conversation starts with, after the system message. */
export function taskBrief(plan: TaskPlan, index: number): string {
  const t = plan.tasks[index];
  const list = plan.tasks
    .map((x, i) => `${i === index ? '[>]' : MARK[x.status]} ${i + 1}. ${x.title}${i === index ? '   <- YOUR TASK' : ''}`)
    .join('\n');
  const done = plan.tasks
    .map((x, i) => (x.status === 'done' && x.summary ? `### Task ${i + 1}: ${x.title}\n${x.summary}` : ''))
    .filter(Boolean)
    .join('\n\n');
  return (
    `You are doing task ${index + 1} of ${plan.tasks.length} of a larger piece of work. Each task runs in its own ` +
    'conversation; this message is everything you know about the others.\n\n' +
    `## Overall goal\n${plan.goal}\n\n## The user's request\n${plan.request}\n\n## The plan\n${list}\n\n` +
    (done ? `## What the finished tasks did (their own summaries)\n${done}\n\n` : '') +
    `## Your task: ${t.title}\n${t.details}\n\n**Done when:** ${t.doneWhen || '(not stated - use your judgement)'}\n\n` +
    '## Rules\n' +
    '- Do ONLY this task. Do not start later tasks, and do not redo finished ones - their changes are already in ' +
    'the files; read what you need.\n' +
    '- Verify your change by running it (see the system prompt), against the "done when" above.\n' +
    `- Do not split this task further: ${RUN_PLAN_TOOL} is not available inside a task.\n` +
    `- Finish by calling ${TASK_DONE_TOOL} exactly once. If the task cannot be done as described, call it with ` +
    'status "blocked" and say why, instead of changing the plan yourself.'
  );
}

/** What the chat is told when the run ends. */
export function planReport(plan: TaskPlan): string {
  const done = plan.tasks.filter((t) => t.status === 'done').length;
  const stopped = plan.tasks.find((t) => t.status === 'blocked' || t.status === 'failed');
  const head = stopped
    ? `Task plan stopped: ${done} of ${plan.tasks.length} tasks done; task "${stopped.title}" is ${stopped.status}.`
    : done === plan.tasks.length
      ? `Task plan finished: all ${done} tasks done.`
      : `Task plan paused: ${done} of ${plan.tasks.length} tasks done.`;
  const lines = [head, ''];
  plan.tasks.forEach((t, i) => {
    lines.push(`${MARK[t.status]} ${i + 1}. ${t.title}${t.summary ? ` - ${t.summary.split('\n')[0].slice(0, 300)}` : ''}`);
  });
  if (done < plan.tasks.length) lines.push('', 'The plan is saved in .lca/plan.md. Type /tasks continue to resume from the first unfinished task.');
  return lines.join('\n');
}

export interface TaskRunContext {
  root: string;
  plan: TaskPlan;
  /** The main chat's system message, reused by every task. */
  systemMessage: ChatMessage;
  requestApproval: ApprovalRequester;
  notify: StreamNotifier;
  autoApprove: boolean;
  maxSteps: number;
  /** The chat's file tracker: tasks share which files the agent created, not what was read. */
  tracker: FileStateTracker;
  /** The user's Stop: no new task starts, and the running one ends at its next step. */
  shouldStop?: () => boolean;
  signal?: AbortSignal;
}

/** Runs the plan's unfinished tasks in order; stops at the first one that is blocked or fails. */
export async function runTaskPlan(ctx: TaskRunContext): Promise<TaskPlan> {
  const { plan, notify } = ctx;
  for (const t of plan.tasks) if (t.status !== 'done') t.status = 'pending';
  await savePlan(ctx.root, plan).catch((err) => logError('taskRunner: could not save the plan', err));

  for (let i = 0; i < plan.tasks.length; i++) {
    const task = plan.tasks[i];
    if (task.status === 'done') continue;
    if (ctx.shouldStop?.()) break;
    notify({ type: 'status', label: 'Task', message: `Task ${i + 1} of ${plan.tasks.length}: ${task.title}` });

    const history: ChatMessage[] = [ctx.systemMessage, { role: 'user', content: taskBrief(plan, i) }];
    const tracker = ctx.tracker.forkCreated();
    let report: any;
    const finish: FinishTool = {
      def: TASK_DONE_TOOL_DEF,
      onCall: (args) => (report = args),
      required: true,
      result: 'Task recorded.',
    };
    const turn = newTurnResult();
    try {
      await runAgentTurn(history, ctx.requestApproval, notify, ctx.autoApprove, ctx.maxSteps, 'act', tracker, {
        finishTool: finish,
        result: turn,
        shouldStop: ctx.shouldStop,
        signal: ctx.signal,
      });

      // The project's own check, with the agent given a chance to fix what it broke.
      const cfg = readSetupConfig();
      let attempt = 0;
      while (report?.status === 'done' && turn.codeChanged && cfg.verifyCommand && !ctx.shouldStop?.()) {
        const v = await runVerify(cfg, notify);
        if (!v || v.ok) break;
        if (attempt >= cfg.verifyFixAttempts) {
          report = { status: 'failed', summary: `${str(report.summary, MAX_SUMMARY_CHARS)}\n(The check \`${cfg.verifyCommand}\` still fails.)` };
          break;
        }
        attempt++;
        report = undefined;
        history.push({
          role: 'user',
          content: verifyFixRequest(cfg.verifyCommand, v.output, attempt, cfg.verifyFixAttempts) + ` Then call ${TASK_DONE_TOOL} again.`,
          synthetic: true,
        });
        await runAgentTurn(history, ctx.requestApproval, notify, ctx.autoApprove, ctx.maxSteps, 'act', tracker, {
          finishTool: finish,
          result: turn,
          shouldStop: ctx.shouldStop,
          signal: ctx.signal,
        });
      }
    } catch (err: any) {
      logError('taskRunner: task failed unexpectedly', err);
      report = { status: 'failed', summary: `Stopped by an error: ${err?.message || err}` };
    }
    ctx.tracker.adoptCreated(tracker);

    // Stopped by the user before the task reported: it is not failed, just not done - /tasks continue redoes it.
    if (turn.outcome === 'stopped' && report?.status !== 'done') {
      await savePlan(ctx.root, plan).catch((err) => logError('taskRunner: could not save the plan', err));
      notify({ type: 'status', label: 'Task', message: `Stopped during task ${i + 1}; it will run again with /tasks continue.` });
      break;
    }

    if (report?.status === 'done') {
      task.status = 'done';
      task.summary = str(report.summary, MAX_SUMMARY_CHARS) || '(no summary given)';
    } else {
      task.status = report?.status === 'blocked' ? 'blocked' : 'failed';
      task.summary = str(report?.summary, MAX_SUMMARY_CHARS) || `The task did not finish (${turn.outcome.replace('_', ' ')}).`;
    }
    await savePlan(ctx.root, plan).catch((err) => logError('taskRunner: could not save the plan', err));
    notify({
      type: 'status',
      label: 'Task',
      message: `Task ${i + 1} ${task.status === 'done' ? 'done' : task.status.toUpperCase()}: ${task.summary.split('\n')[0].slice(0, 400)}`,
    });
    if (task.status !== 'done') break;
  }
  return plan;
}
