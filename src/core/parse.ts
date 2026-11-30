// Parsers from captured Xiaohongshu responses to the internal model. Pure functions.
import { extractInitialState } from './jsliteral.js';
import type { Comment, ListItem, Metrics, Note, NoteType, Subtitle, VideoInfo } from './types.js';

type Json = any;

/** Counts arrive as strings such as "1490", "1.2万", "10万+". */
export function parseCount(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string' || v.trim() === '') return 0;
  const s = v.trim().replace(/\+$/, '');
  const m = /^([\d.]+)\s*(万|w|W|千|k|K)?$/.exec(s);
  if (!m) return 0;
  const base = parseFloat(m[1]);
  const mult = m[2] === '万' || m[2] === 'w' || m[2] === 'W' ? 10000 : m[2] ? 1000 : 1;
  return Math.round(base * mult);
}

function noteType(t: unknown): NoteType {
  return t === 'video' ? 'video' : 'normal';
}

function partialMetrics(i: Json): Partial<Metrics> {
  const m: Partial<Metrics> = {};
  if (i?.liked_count !== undefined) m.likes = parseCount(i.liked_count);
  if (i?.collected_count !== undefined) m.collects = parseCount(i.collected_count);
  if (i?.comment_count !== undefined) m.comments = parseCount(i.comment_count);
  if (i?.shared_count !== undefined) m.shares = parseCount(i.shared_count);
  return m;
}

export class ApiRefusedError extends Error {
  constructor(readonly code: unknown, message: string) {
    super(message);
  }
}

/** xhs list APIs answer {success:false, code:300011|461|...} when rate-limited or flagged. */
export function assertApiOk(body: Json) {
  if (body && (body.success === false || (typeof body.code === 'number' && body.code !== 0))) {
    throw new ApiRefusedError(body.code, `接口拒绝：code=${body.code} ${body.msg ?? ''}`.trim());
  }
}

export function parseSearchNotes(body: Json): { items: ListItem[]; hasMore: boolean } {
  assertApiOk(body);
  const data = body?.data ?? {};
  const items: ListItem[] = (data.items ?? [])
    .filter((it: Json) => it.model_type === 'note' && it.note_card)
    .map((it: Json) => ({
      noteId: it.id,
      xsecToken: it.xsec_token ?? '',
      type: noteType(it.note_card.type),
      title: it.note_card.display_title ?? '',
      authorId: it.note_card.user?.user_id ?? '',
      author: it.note_card.user?.nickname ?? it.note_card.user?.nick_name ?? '',
      metrics: partialMetrics(it.note_card.interact_info),
    }));
  return { items, hasMore: Boolean(data.has_more) };
}

export function parseUserPosted(body: Json): { items: ListItem[]; hasMore: boolean; cursor: string } {
  assertApiOk(body);
  const data = body?.data ?? {};
  const items: ListItem[] = (data.notes ?? []).map((n: Json) => ({
    noteId: n.note_id,
    xsecToken: n.xsec_token ?? '',
    type: noteType(n.type),
    title: n.display_title ?? '',
    authorId: n.user?.user_id ?? '',
    author: n.user?.nickname ?? n.user?.nick_name ?? '',
    metrics: partialMetrics(n.interact_info),
    publishedAt: typeof n.time === 'number' ? n.time : undefined,
  }));
  return { items, hasMore: Boolean(data.has_more), cursor: data.cursor ?? '' };
}

/** Creator page SSR: the first 30 notes live in __INITIAL_STATE__.user.notes[0] (camelCase shape). */
export function parseCreatorSsr(html: string): ListItem[] {
  const state = extractInitialState(html) as Json;
  const first = state?.user?.notes?.[0];
  if (!Array.isArray(first)) return [];
  return first
    .filter((n: Json) => n?.noteCard || n?.id)
    .map((n: Json) => {
      const c = n.noteCard ?? {};
      return {
        noteId: c.noteId ?? n.id,
        xsecToken: n.xsecToken ?? c.xsecToken ?? '',
        type: noteType(c.type),
        title: c.displayTitle ?? '',
        authorId: c.user?.userId ?? '',
        author: c.user?.nickname ?? c.user?.nickName ?? '',
        metrics: c.interactInfo?.likedCount !== undefined ? { likes: parseCount(c.interactInfo.likedCount) } : {},
        publishedAt: typeof c.time === 'number' ? c.time : undefined,
      } as ListItem;
    });
}

/** Normalizes a creator target (profile URL or bare user id) to a profile URL. */
/**
 * Search page URL in the site's canonical form. The bare `/search_result?…` once answered with a
 * cacheable 301 to `http://…/search_result/?…`; under the site's Service Worker, Electron never
 * follows that https→http redirect on a cold start, so every later navigation hung on the cached
 * 301 without touching the network. Asking for the trailing-slash form needs no redirect at all.
 */
export function searchUrl(keyword: string): string {
  return `https://www.xiaohongshu.com/search_result/?keyword=${encodeURIComponent(keyword)}&source=web_explore_feature`;
}

/** URL patterns (Electron webRequest syntax) for plain-http requests to the site. */
export const INSECURE_SITE_PATTERNS = ['http://xiaohongshu.com/*', 'http://*.xiaohongshu.com/*'];

/**
 * https form of a plain-http request to the site, or null when the URL is not one. The account's
 * cookies must never travel unencrypted, e.g. after a server redirect that downgrades to http.
 */
export function httpsUpgrade(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' || !/(^|\.)xiaohongshu\.com$/.test(u.hostname)) return null;
    u.protocol = 'https:';
    u.port = '';
    return u.toString();
  } catch {
    return null;
  }
}

export function creatorUrl(target: string): string | null {
  const t = target.trim();
  if (/^[0-9a-f]{24}$/.test(t)) return `https://www.xiaohongshu.com/user/profile/${t}`;
  try {
    const u = new URL(t);
    if (/(^|\.)xiaohongshu\.com$/.test(u.hostname) && /^\/user\/profile\/[0-9a-f]{24}/.test(u.pathname)) return u.toString();
  } catch {}
  return null;
}

function findKey(o: Json, key: string): Json {
  if (o && typeof o === 'object') {
    if (key in o) return o[key];
    for (const v of Object.values(o)) {
      const r = findKey(v, key);
      if (r !== undefined) return r;
    }
  }
  return undefined;
}

export function parseVideo(video: Json): VideoInfo | null {
  if (!video) return null;
  const stream = video.media?.stream ?? {};
  const first = (stream.h264?.[0] ?? stream.h265?.[0] ?? stream.h266?.[0] ?? stream.av1?.[0]) as Json;
  let mv2: Json = {};
  try {
    mv2 = typeof video.mediaV2 === 'string' ? JSON.parse(video.mediaV2) : (video.mediaV2 ?? {});
  } catch {
    mv2 = {};
  }
  const voice = findKey(mv2, 'hasHumanVoice');
  const subsObj = findKey(mv2, 'subtitles') ?? {};
  const subtitles: Subtitle[] = [];
  for (const [language, list] of Object.entries(subsObj)) {
    if (!Array.isArray(list)) continue;
    for (const s of list as Json[]) if (s?.url) subtitles.push({ language, url: s.url });
  }
  return {
    url: String(first?.masterUrl ?? first?.backupUrls?.[0] ?? '').replace(/^http:\/\//, 'https://'),
    durationSec: Number(video.capa?.duration ?? (first?.duration ? first.duration / 1000 : 0)),
    hasHumanVoice: voice === undefined ? null : String(voice) === 'true',
    subtitles,
  };
}

export function parseNoteObject(note: Json): Note {
  const i = note.interactInfo ?? {};
  return {
    noteId: note.noteId,
    xsecToken: note.xsecToken ?? '',
    type: noteType(note.type),
    title: note.title ?? '',
    desc: note.desc ?? '',
    authorId: note.user?.userId ?? '',
    author: note.user?.nickname ?? '',
    authorXsecToken: note.user?.xsecToken ?? '',
    publishedAt: Number(note.time ?? 0),
    updatedAt: Number(note.lastUpdateTime ?? note.time ?? 0),
    ipLocation: note.ipLocation ?? null,
    tags: (note.tagList ?? []).map((t: Json) => t.name).filter(Boolean),
    metrics: {
      likes: parseCount(i.likedCount),
      collects: parseCount(i.collectedCount),
      comments: parseCount(i.commentCount),
      shares: parseCount(i.shareCount),
    },
    images: (note.imageList ?? []).map((im: Json) => String(im.urlDefault ?? im.url ?? '').replace(/^http:\/\//, 'https://')).filter(Boolean),
    video: note.type === 'video' ? parseVideo(note.video) : null,
  };
}

export class NoteUnavailableError extends Error {}

/** Parses a note detail Document (direct open of /explore/<id>). */
export function parseNoteDetailHtml(html: string, noteId?: string): Note {
  const state = extractInitialState(html) as Json;
  const map = state?.note?.noteDetailMap ?? {};
  const key = noteId && map[noteId] ? noteId : Object.keys(map).find(k => map[k]?.note?.noteId);
  if (!key) throw new NoteUnavailableError('note not present in noteDetailMap');
  return parseNoteObject(map[key].note);
}

export function parseComments(body: Json): { comments: Comment[]; hasMore: boolean; cursor: string } {
  const data = body?.data ?? {};
  const comments: Comment[] = (data.comments ?? []).map((c: Json) => ({
    id: c.id,
    user: c.user_info?.nickname ?? '',
    content: c.content ?? '',
    likes: parseCount(c.like_count),
    createdAt: Number(c.create_time ?? 0),
    ipLocation: c.ip_location ?? null,
    subCommentCount: parseCount(c.sub_comment_count),
  }));
  return { comments, hasMore: Boolean(data.has_more), cursor: data.cursor ?? '' };
}

/** Extracts note id and xsec params from any xiaohongshu note URL. */
export function parseNoteUrl(url: string): { noteId: string; xsecToken: string; xsecSource: string } | null {
  try {
    const u = new URL(url);
    if (!/(^|\.)xiaohongshu\.com$/.test(u.hostname)) return null;
    const m = /\/(?:explore|discovery\/item|search_result)\/([0-9a-f]{24})/.exec(u.pathname);
    if (!m) return null;
    return { noteId: m[1], xsecToken: u.searchParams.get('xsec_token') ?? '', xsecSource: u.searchParams.get('xsec_source') ?? '' };
  } catch {
    return null;
  }
}
