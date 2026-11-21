import * as fs from 'fs/promises';

/**
 * Remembers which files the model has seen in this conversation, and the
 * file's modification time when it last saw it. Edits are refused when the
 * model never read the file, or when the file changed on disk since then
 * (a command, formatter, or the user touched it) — the two situations where
 * its idea of the file's content is a guess, and "search text not found" or
 * an edit in the wrong place follow.
 *
 * One tracker per chat: ChatViewProvider creates a new one on New Chat and
 * when a saved session is loaded.
 */
export class FileStateTracker {
  private seen = new Map<string, number>();
  // Files the agent itself created in this chat (scratch scripts and the
  // like). Changing, running or deleting them needs no approval.
  private created = new Set<string>();

  private key(absPath: string): string {
    return process.platform === 'win32' ? absPath.toLowerCase() : absPath;
  }

  markCreated(absPath: string): void {
    this.created.add(this.key(absPath));
  }

  isCreated(absPath: string): boolean {
    return this.created.has(this.key(absPath));
  }

  forgetCreated(absPath: string): void {
    this.created.delete(this.key(absPath));
  }

  /**
   * A tracker for a turn that starts from a fresh conversation: it knows which files the agent created, but
   * not what was read - the reads are not in that conversation, so edits must read the file again first.
   */
  forkCreated(): FileStateTracker {
    const t = new FileStateTracker();
    for (const k of this.created) t.created.add(k);
    return t;
  }

  /** Forgets every read: after the conversation is compacted the model no longer has their content. */
  forgetSeen(): void {
    this.seen.clear();
  }

  /** Takes over the files another tracker's turn created. */
  adoptCreated(other: FileStateTracker): void {
    for (const k of other.created) this.created.add(k);
  }

  /** Agent-created files, for reporting leftovers. */
  createdFiles(): string[] {
    return [...this.created];
  }

  async record(absPath: string): Promise<void> {
    try {
      const stat = await fs.stat(absPath);
      this.seen.set(this.key(absPath), stat.mtimeMs);
    } catch {
      this.seen.delete(this.key(absPath));
    }
  }

  /** Returns an error message if editing this existing file now would be blind, otherwise undefined. */
  async checkBeforeEdit(absPath: string, relPath: string): Promise<string | undefined> {
    const seenMtime = this.seen.get(this.key(absPath));
    if (seenMtime === undefined) {
      return (
        `You have not read ${relPath} in this conversation yet. Call read_file on it first so your edit is based ` +
        'on its actual current content, then retry.'
      );
    }
    try {
      const stat = await fs.stat(absPath);
      if (stat.mtimeMs !== seenMtime) {
        return (
          `${relPath} has changed on disk since you last read or edited it (by a command, a formatter, or the ` +
          'user). Read it again (read_file) before editing so you work from the current content.'
        );
      }
    } catch {
      // File vanished; the edit itself will report that.
    }
    return undefined;
  }
}
