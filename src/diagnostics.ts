import * as vscode from 'vscode';
import { readSetupConfig } from './setupConfig';

/**
 * After an edit, asks VS Code's own language support (Pylance, the TypeScript
 * server, etc.) which errors the edited file now has, and reports only the
 * ones that weren't there before the edit. This catches the kind of mistake
 * a syntax check misses — a renamed variable used under its old name, a
 * missing import — in the same step as the edit, the way an IDE would.
 *
 * Best effort: if no language extension covers the file type, or it doesn't
 * report within the wait, this simply returns nothing.
 */

function errorMessages(uri: vscode.Uri): Map<string, number> {
  const counts = new Map<string, number>();
  for (const d of vscode.languages.getDiagnostics(uri)) {
    if (d.severity !== vscode.DiagnosticSeverity.Error) continue;
    counts.set(d.message, (counts.get(d.message) || 0) + 1);
  }
  return counts;
}

export type ErrorSnapshot = Map<string, number>;

export function snapshotErrors(absPath: string): ErrorSnapshot {
  try {
    return errorMessages(vscode.Uri.file(absPath));
  } catch {
    return new Map();
  }
}

function waitForDiagnostics(uri: vscode.Uri, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const key = uri.toString().toLowerCase();
    let settleTimer: NodeJS.Timeout | undefined;
    const done = () => {
      sub.dispose();
      clearTimeout(hardTimer);
      if (settleTimer) clearTimeout(settleTimer);
      resolve();
    };
    // Language servers often publish twice (syntax, then semantic) — wait
    // briefly after each update for a follow-up before reading results.
    const sub = vscode.languages.onDidChangeDiagnostics((e) => {
      if (!e.uris.some((u) => u.toString().toLowerCase() === key)) return;
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(done, 400);
    });
    const hardTimer = setTimeout(done, timeoutMs);
  });
}

/** Returns a short report of errors introduced since `before`, or '' if there are none (or none could be determined). */
export async function newErrorsReport(absPath: string, before: ErrorSnapshot, timeoutMs = 2500): Promise<string> {
  if (!readSetupConfig().editDiagnostics) return '';
  try {
    const uri = vscode.Uri.file(absPath);
    // Opening the document (without showing it) makes language servers
    // analyze it even if it isn't open in an editor tab.
    await vscode.workspace.openTextDocument(uri);
    await waitForDiagnostics(uri, timeoutMs);

    const remaining = new Map(before);
    const fresh: vscode.Diagnostic[] = [];
    for (const d of vscode.languages.getDiagnostics(uri)) {
      if (d.severity !== vscode.DiagnosticSeverity.Error) continue;
      const n = remaining.get(d.message) || 0;
      if (n > 0) remaining.set(d.message, n - 1);
      else fresh.push(d);
    }
    if (!fresh.length) return '';

    const lines = fresh
      .slice(0, 10)
      .map((d) => `  line ${d.range.start.line + 1}: ${d.message.split('\n')[0]}${d.source ? ` (${d.source})` : ''}`);
    const more = fresh.length > 10 ? `\n  …and ${fresh.length - 10} more` : '';
    return `\nVS Code reports new errors in this file after the edit — fix them before moving on:\n${lines.join('\n')}${more}`;
  } catch {
    return '';
  }
}
