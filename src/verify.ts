import * as tools from './tools';
import { SetupConfig } from './setupConfig';
import { StreamNotifier } from './agentLoop';

/**
 * The project's own check ("verifyCommand": a test suite, a linter, a build),
 * run by the extension after a turn or task that changed code. Unlike a
 * reviewer model it costs no tokens and cannot invent a problem: it either
 * passes or prints why it failed, and a failure is sent back to the agent.
 */

export interface VerifyResult {
  ok: boolean;
  output: string;
}

const MAX_SHOWN_CHARS = 1500;
const MAX_SENT_CHARS = 6000;

/** Runs verifyCommand and reports it in the chat; undefined when none is configured. */
export async function runVerify(cfg: SetupConfig, notify: StreamNotifier): Promise<VerifyResult | undefined> {
  const command = cfg.verifyCommand.trim();
  if (!command) return undefined;
  notify({ type: 'status', label: 'Check', message: `Running the project's check: ${command}` });
  const r = await tools.executeCommand(command, cfg.verifyTimeoutSec * 1000);
  notify({
    type: 'status',
    label: 'Check',
    message: r.ok ? `Passed: ${command}` : `FAILED: ${command}\n${tail(r.output, MAX_SHOWN_CHARS)}`,
  });
  return { ok: r.ok, output: r.output };
}

/** The message that sends a failed check back to the agent. */
export function verifyFixRequest(command: string, output: string, attempt: number, attempts: number): string {
  return (
    `[Automatic message from the extension's check, not the user - attempt ${attempt} of ${attempts}] After your ` +
    `change, the project's own check \`${command}\` FAILED. Its output (the end, where the errors are):\n\n` +
    tail(output, MAX_SENT_CHARS) +
    '\n\nFind the cause and fix it in the project code, then run the check yourself to confirm it passes. Do not ' +
    'change the check or the tests to make them pass unless they are clearly wrong - and if so, say why. If the ' +
    'failure has nothing to do with your change, say so plainly instead of changing unrelated code.'
  );
}

/** The end of a long output, where test runners and compilers put their errors and summaries. */
export function tail(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `[… start of the output not shown]\n${t.slice(-max)}`;
}
