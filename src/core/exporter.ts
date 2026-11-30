// Orchestrates one note export: dedupe -> render -> write -> record. Driver-agnostic.
import crypto from 'node:crypto';
import type { Store } from './db.js';
import type { Vault } from './vault.js';
import { patchFrontmatter } from './vault.js';
import { isoShanghai, noteFileName, renderNote, sanitizeSegment } from './render.js';
import type { Comment, Note, Transcript } from './types.js';

export type ExportOutcome = { kind: 'created' | 'refreshed'; path: string; contentChanged: boolean };

export function contentHash(note: Note): string {
  return crypto.createHash('sha256').update(`${note.title}\n${note.desc}\n${note.images.length}`).digest('hex').slice(0, 16);
}

function fileHash(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function taskFolder(task: string): string {
  return sanitizeSegment(task, 40) || 'manual';
}

/**
 * Whether an operator may delete a pending export intent, and why not when they may not.
 * An intent is the only record that a write was attempted: dropping the wrong one loses the export
 * count (or duplicates the note), so the checks live here where they are tested.
 */
export function intentDropRefusal(intent: { written: number } | undefined, foundPath: string | null, force: boolean): string | null {
  if (!intent) return 'no pending export intent for this note';
  if (foundPath) return `vault 里仍能找到这篇笔记（${foundPath}），不要 drop；先查清恢复为什么失败`;
  if (intent.written && !force) return '该记录显示文件曾写入磁盘；确认 vault 里确实没有之后再加 --force';
  return null;
}

export class Exporter {
  constructor(
    private store: Store,
    private vault: Vault,
    private now: () => number = Date.now,
  ) {}

  /**
   * First export writes a new file in the task folder. A note already exported is never
   * moved or re-rendered: only its frontmatter metrics/tasks are refreshed (spec §4.3).
   */
  export(note: Note, task: string, extra: { transcript?: Transcript | null; comments?: Comment[] | null; runId?: number } = {}): ExportOutcome {
    this.reconcileIntents();
    const now = this.now();
    if (note.xsecToken) this.store.rememberToken(note.noteId, note.xsecToken, null, now);
    this.store.snapshot(note.noteId, note.metrics, now);
    const row = this.locate(note.noteId);
    const hash = contentHash(note);

    if (row?.path) {
      const tasks = this.store.addTask(note.noteId, task);
      const changed = row.content_hash !== null && row.content_hash !== hash;
      const patch: Record<string, string> = {
        likes: String(note.metrics.likes),
        collects: String(note.metrics.collects),
        comments: String(note.metrics.comments),
        shares: String(note.metrics.shares),
        tasks: `[${tasks.map(t => JSON.stringify(t)).join(', ')}]`,
        metrics_updated_at: isoShanghai(now),
        status: 'ok',
      };
      if (changed) patch.content_changed = 'true';
      this.vault.write(row.path, patchFrontmatter(this.vault.read(row.path)!, patch));
      this.store.setStatus(note.noteId, 'ok');
      return { kind: 'refreshed', path: row.path, contentChanged: changed };
    }

    const rel = this.vault.relFor(taskFolder(task), noteFileName(note));
    const markdown = renderNote(note, { tasks: [task], fetchedAt: now, transcript: extra.transcript, comments: extra.comments });
    if (extra.runId !== undefined) this.store.beginExportIntent({ note_id: note.noteId, run_id: extra.runId, path: rel, task, content_hash: hash, file_hash: fileHash(markdown), fetched_at: now, written: 0 });
    this.vault.writeNew(rel, markdown);
    if (extra.runId !== undefined) this.store.markIntentWritten(note.noteId);
    this.store.recordExport({ noteId: note.noteId, path: rel, task, contentHash: hash, fetchedAt: now, runId: extra.runId });
    return { kind: 'created', path: rel, contentChanged: false };
  }

  /** Recover interrupted task writes before any operation can mistake them for ordinary exports. */
  reconcileIntents() {
    for (const i of this.store.exportIntents()) {
      let rel = i.path;
      let content = this.vault.read(rel);
      if (content === null) {
        const moved = this.vault.findByNoteId(i.note_id);
        if (moved) { rel = moved; content = this.vault.read(moved); }
      }
      if (content === null) {
        // Ambiguous by design: the file may never have been written (safe to retry) or may have been
        // moved/deleted after the write (retrying would duplicate and lose the counter). Guessing
        // either way is worse than stopping, so keep the intent and tell the operator the exact
        // command that resolves it.
        throw new Error(`export recovery file missing: ${i.path} (note_id=${i.note_id})；先在 vault 里确认这篇确实没写（包括被改名、移到 raw/xhs 之外的情况），再执行 intents --drop ${i.note_id}`);
      }
      if (fileHash(content) !== i.file_hash) throw new Error(`export recovery conflict: ${rel}`);
      this.store.recordExport({ noteId: i.note_id, path: rel, task: i.task, contentHash: i.content_hash, fetchedAt: i.fetched_at, runId: i.run_id });
    }
  }

  /**
   * The DB row for an exported note whose file still exists. If the user moved or renamed the
   * file in Obsidian, finds it again by the note id in its name and repairs the stored path.
   */
  private locate(noteId: string) {
    const row = this.store.getNote(noteId);
    if (!row?.path) return row;
    const original = this.vault.read(row.path);
    if (original !== null) {
      this.assertNoteId(original, noteId, row.path);
      return row;
    }
    const found = this.vault.findByNoteId(noteId);
    if (found) {
      const content = this.vault.read(found);
      if (content === null) throw new Error(`note disappeared: ${found}`);
      this.assertNoteId(content, noteId, found);
      this.store.setPath(noteId, found);
      return { ...row, path: found };
    }
    return { ...row, path: null };
  }

  private assertNoteId(content: string, noteId: string, rel: string) {
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1] ?? '';
    const match = /^note_id:\s*["']?([0-9a-f]{24})["']?\s*$/m.exec(frontmatter);
    if (match?.[1] !== noteId) throw new Error(`note identity conflict: ${rel}`);
  }

  /** Adds a task to an already exported note without opening it (spec §4.3 dedupe). */
  tagTask(noteId: string, task: string): boolean {
    this.reconcileIntents();
    const row = this.locate(noteId);
    if (!row?.path) return false;
    const tasks = this.store.addTask(noteId, task);
    this.vault.write(row.path, patchFrontmatter(this.vault.read(row.path)!, { tasks: `[${tasks.map(t => JSON.stringify(t)).join(', ')}]` }));
    return true;
  }

  isExported(noteId: string): boolean {
    this.reconcileIntents();
    return Boolean(this.locate(noteId)?.path);
  }

  /** Marks an exported note as deleted/private without touching its body. */
  markUnavailable(noteId: string, status: 'deleted' | 'private' | 'unavailable') {
    this.reconcileIntents();
    const row = this.locate(noteId);
    if (row?.path) {
      this.vault.write(row.path, patchFrontmatter(this.vault.read(row.path)!, { status, status_checked_at: isoShanghai(this.now()) }));
    }
    this.store.setStatus(noteId, status);
  }
}
