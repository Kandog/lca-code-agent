import * as path from 'path';
import { ChatMessage } from './types';
import { writeProjectFile, readProjectFile, ProjectFile } from './projectFiles';

/**
 * Compaction: when a conversation nears the model's context window, the
 * model is asked for a structured hand-off note, and the conversation goes
 * on from that note instead of from the whole history (contextManager sends
 * only the system message and the messages from the latest note on). The
 * note is also saved as .lca/handoff.md, so a New Chat can pick the work up
 * with /resume when a chat has become unusable.
 *
 * Trimming old messages (contextManager) loses what was learned; a note
 * written by the model keeps it in a fraction of the space.
 */

export const HANDOFF_FILE = path.join('.lca', 'handoff.md');

// Marks the note in the history; the request it carries counts as the task (see latestTask).
const NOTE_HEADER = '[Hand-off note from the extension: the earlier part of this conversation was summarized';

const HANDOFF_SECTIONS = [
  'Goal - what the user asked for, in their words where possible',
  'Done so far - each file changed and what changed in it',
  'Facts learned - findings that took work to establish, with the evidence (command and what it printed)',
  'Decisions - choices made and why',
  'Failed attempts - what did not work, so it is not tried again',
  'Current state - what works now, what is broken or unverified',
  'Next steps - the concrete next actions, in order',
];

/** The request that asks the model for the note. */
export function handoffRequest(): string {
  return (
    '[Automatic message from the extension, not the user] This conversation is close to the size the model can ' +
    'handle, so it will be replaced by a hand-off note that you write now. Everything you do not put in the note ' +
    'is lost. Do not call any tool - reply with the note only, in Markdown, with these sections:\n' +
    HANDOFF_SECTIONS.map((s) => `## ${s}`).join('\n') +
    '\nBe specific: file paths, function names, exact commands, numbers. Leave out anything that does not help ' +
    'finish the task. Keep it under about 700 words.'
  );
}

/** Strips what a model may wrap its answer in (reasoning blocks, a fenced block). */
export function cleanNote(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^\s*```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i, '$1')
    .trim();
}

/** A usable note has some substance; an empty or one-line reply would throw the task away. */
export function isUsableNote(note: string): boolean {
  return note.length >= 200 && /##/.test(note);
}

/** The message the conversation continues from. */
export function compactionMessage(task: string, note: string): ChatMessage {
  return {
    role: 'user',
    content:
      `${NOTE_HEADER} because it was close to the size the model can handle. The full conversation is kept in the ` +
      'session, but from here on only this note and what follows are sent.]\n\n' +
      `## The user's request\n${task.trim()}\n\n${note}\n\n` +
      'Continue the task from the "Next steps" above. Files may have changed since you last saw them: read a file ' +
      'again before editing it.',
    synthetic: true,
    compaction: true,
  };
}

export function isCompactionMessage(m: ChatMessage): boolean {
  return !!m.compaction || (m.role === 'user' && (m.content || '').startsWith(NOTE_HEADER));
}

/**
 * The request being worked on: the latest user message that is not an automatic nudge. A hand-off note
 * carries the request inside it, so the request found before a note is the one it repeats.
 */
export function latestTask(history: ChatMessage[]): string {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== 'user' || !m.content) continue;
    if (isCompactionMessage(m)) {
      const req = m.content.match(/## The user's request\n([\s\S]*?)\n\n## /);
      if (req) return req[1];
      continue;
    }
    if (/^\[Automatic message from the extension, not the user\]/.test(m.content)) continue;
    return m.content;
  }
  return '';
}

/** Steps (assistant messages) since the latest hand-off note - a fresh note is not compacted again at once. */
export function stepsSinceCompaction(history: ChatMessage[]): number {
  let n = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (isCompactionMessage(history[i])) break;
    if (history[i].role === 'assistant') n++;
  }
  return n;
}

/** Saves the note for /resume in a later chat. */
export async function saveHandoff(root: string, task: string, note: string): Promise<void> {
  const body =
    `# Hand-off note\n\n_Written ${new Date().toISOString()} by LCA Code Agent when the conversation reached the ` +
    `model's context limit. Type /resume in a New Chat to continue from it._\n\n` +
    `## The user's request\n${task.trim()}\n\n${note}\n`;
  await writeProjectFile(root, HANDOFF_FILE, body);
}

/**
 * The saved note, and whether this extension wrote it on this computer - a project folder can bring its
 * own .lca/handoff.md, and /resume hands the note to the agent as the user's instructions.
 */
export async function readHandoff(root: string): Promise<ProjectFile | undefined> {
  const file = await readProjectFile(root, HANDOFF_FILE);
  return file && file.content.trim() ? { content: file.content.trim(), trusted: file.trusted } : undefined;
}

/** The first message of a New Chat that continues from a saved note. */
export function resumeRequest(note: string, extra: string): string {
  return (
    'Continue the work described in this hand-off note, written by an earlier chat when it ran out of context. ' +
    'Check the current state of the files before relying on it - read what you need again.\n\n' +
    note +
    (extra.trim() ? `\n\n## Additional instructions from the user\n${extra.trim()}` : '')
  );
}
