// Open one note through the driver, parse it, and export it. Shared by manual export, tasks and the API.
import type { Driver } from './driver-api.js';
import { classifyLanding } from './driver-api.js';
import type { Store } from './db.js';
import type { Exporter, ExportOutcome } from './exporter.js';
import type { Vault } from './vault.js';
import type { Settings } from './settings.js';
import { NoteUnavailableError, parseComments, parseNoteDetailHtml, parseNoteUrl } from './parse.js';
import type { Capture } from './driver-api.js';
import { noteUrl } from './render.js';
import { makeTranscript } from './transcript.js';
import type { Comment, Note, Transcript } from './types.js';

export interface FlowCtx {
  driver: Driver;
  store: Store;
  exporter: Exporter;
  vault: Vault;
  settings: Settings;
  accountId: number;
  whisper: (mediaPath: string) => Promise<string>;
}

export type FlowErrorCode = 'not_note' | 'no_token' | 'unavailable' | 'quota' | 'risk' | 'timeout';

export class FlowError extends Error {
  constructor(message: string, readonly code: FlowErrorCode, readonly detail?: string) {
    super(message);
  }
}

const FRESH_MS = 5 * 60_000;

/** Opens (or reuses a fresh capture of) a note page and parses it. Counts one detail view per page open. */
export async function openNote(ctx: FlowCtx, url: string): Promise<Note> {
  const parsed = parseNoteUrl(url);
  if (!parsed) throw new FlowError('不是小红书帖子链接', 'not_note');
  const { noteId } = parsed;
  const known = ctx.store.getNote(noteId);
  const token = parsed.xsecToken || known?.xsec_token || '';
  const source = parsed.xsecSource || known?.xsec_source || 'pc_feed';
  if (!token) throw new FlowError('缺少 xsec_token：请从搜索结果或主页点进帖子后再导出', 'no_token');
  ctx.store.rememberToken(noteId, token, source);

  const pathname = `/explore/${noteId}`;
  if (ctx.store.quotaUsed(ctx.accountId, 'detail') >= ctx.settings.dailyDetailQuota) {
    throw new FlowError(`今日详情配额已用完（${ctx.settings.dailyDetailQuota}）`, 'quota');
  }
  // One detail view per export, whether or not the page was already open (spec §7).
  ctx.store.bumpQuota(ctx.accountId, 'detail');
  let doc = ctx.driver.documentFor(pathname);
  if (doc && Date.now() - doc.ts <= FRESH_MS) {
    try {
      return parseNoteDetailHtml(doc.body, noteId);
    } catch {
      // A cached page opened without a token has no note data: fall through to a fresh open.
    }
  }
  let landedUrl: string | undefined;
  {
    const landed = await ctx.driver.navigate(noteUrl(noteId, token, source), pathname);
    if (!landed) throw new FlowError('打开帖子超时', 'timeout');
    landedUrl = landed.url;
    doc = new URL(landed.url).pathname === pathname ? landed : undefined;
  }
  const where = classifyLanding(landedUrl ?? ctx.driver.currentUrl());
  if (where.kind === 'login' || where.kind === 'captcha') throw new FlowError(where.kind === 'login' ? '登录已失效' : '触发验证码', 'risk', where.kind);
  if (where.kind === 'blocked' || !doc) {
    // 300031 = 「当前笔记暂时无法浏览」: deleted, private, or token rejected; not a parse failure.
    throw new FlowError(`帖子无法浏览（error_code=${where.errorCode ?? '?'}）`, 'unavailable', where.errorCode);
  }
  try {
    return parseNoteDetailHtml(doc.body, noteId);
  } catch (e) {
    if (e instanceof NoteUnavailableError) throw new FlowError('页面里没有这篇帖子的数据', 'unavailable');
    throw e;
  }
}

/**
 * Collects the first `want` top-level comments the page itself loads for a note (spec §4.2:
 * default platform order, no sub-comments). Start before opening the note; call `finish` after.
 */
export function commentCollector(ctx: FlowCtx & { sleep: (ms: number) => Promise<void> }, noteId: string, want = 20) {
  const comments = new Map<string, Comment>();
  let hasMore = true;
  let pages = 0;
  const onCap = (c: Capture) => {
    if (c.kind !== 'api' || !c.url.includes('/api/sns/web/v2/comment/page') || !c.url.includes(noteId)) return;
    try {
      const p = parseComments(JSON.parse(c.body));
      for (const cm of p.comments) if (!comments.has(cm.id)) comments.set(cm.id, cm);
      hasMore = p.hasMore;
      pages++;
    } catch {}
  };
  ctx.driver.on('capture', onCap);
  let done: Promise<Comment[]> | null = null;
  const dispose = () => ctx.driver.off('capture', onCap);
  const run = async (): Promise<Comment[]> => {
      try {
        const waitFor = async (n: number, ms: number) => {
          const t0 = Date.now();
          while (pages < n && Date.now() - t0 < ms) await ctx.sleep(200);
        };
        await waitFor(1, 5000);
        // The comment list is in the scrollable right-hand panel; wheel over it to load the next page.
        // Each wheel moves less than its nominal delta and expanded replies take height, so keep
        // wheeling until the next page arrives (bounded), then repeat while more are wanted.
        let wheels = 0;
        while (comments.size < want && hasMore && pages > 0 && wheels < 30) {
          const before = pages;
          while (pages === before && wheels < 30) {
            await ctx.driver.scroll(800, { x: 0.78, y: 0.65 });
            wheels++;
            await ctx.sleep(400 + Math.random() * 400);
          }
          await waitFor(before + 1, 3000);
          if (pages === before) break;
        }
        return [...comments.values()].slice(0, want);
      } finally {
        dispose();
      }
  };
  return {
    /** Waits for / scrolls in comments; repeated calls share one run. */
    finish: () => (done ??= run()),
    /** Stops listening without scrolling (filtered note or error path). */
    dispose,
    get pages() {
      return pages;
    },
  };
}

export async function transcriptFor(ctx: FlowCtx, note: Note): Promise<Transcript | null> {
  if (!note.video) return null;
  return makeTranscript(note.video, {
    fetchMedia: u => ctx.driver.fetchMedia(u),
    whisper: ctx.whisper,
    maxMinutes: ctx.settings.videoMaxMinutes,
    whisperModel: ctx.settings.whisperModel,
  });
}

export async function exportNoteByUrl(ctx: FlowCtx, url: string, task = 'manual'): Promise<ExportOutcome & { note: Note; transcript: Transcript | null; gitWarning: string | null }> {
  const note = await openNote(ctx, url);
  // A known note only gets its frontmatter refreshed; no need to fetch subtitles or transcribe again.
  const transcript = ctx.exporter.isExported(note.noteId) ? null : await transcriptFor(ctx, note);
  const outcome = ctx.exporter.export(note, task, { transcript });
  let gitWarning: string | null = null;
  try {
    await ctx.vault.commitRaw(`${task}: ${note.noteId} ${note.title || note.desc.slice(0, 20)}`.trim());
  } catch (e) {
    // Git trouble never blocks collection (spec §6); the file and DB are already written.
    gitWarning = (e as Error).message;
  }
  return { ...outcome, note, transcript, gitWarning };
}
