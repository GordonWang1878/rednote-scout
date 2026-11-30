// File naming and Markdown rendering for exported notes.
import type { Comment, Note, Transcript } from './types.js';

const TZ = 'Asia/Shanghai';

/** ISO-8601 with +08:00 offset, e.g. 2026-10-21T02:13:00+08:00. */
export function isoShanghai(ms: number): string {
  if (!Number.isFinite(ms)) ms = 0;
  const d = new Date(ms + 8 * 3600_000);
  return d.toISOString().replace(/\.\d{3}Z$/, '+08:00');
}

export function dateShanghai(ms: number): string {
  if (!Number.isFinite(ms)) ms = 0;
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}

const EMOJI = /[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}]/gu;

export function sanitizeSegment(s: string, max = 30): string {
  let t = s.normalize('NFC').replace(EMOJI, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/[\/\\:*?"<>|#^\[\]]/g, '_');
  t = t.replace(/\s+/g, ' ').replace(/_+/g, '_');
  t = Array.from(t).slice(0, max).join('');
  return t.replace(/^[\s._]+|[\s._]+$/g, '');
}

export function noteFileName(note: Note): string {
  const fromDesc = () => sanitizeSegment(note.desc.replace(/#[^#\s]*\[话题\]#/g, '').trim());
  const short = sanitizeSegment(note.title.trim()) || fromDesc() || 'untitled';
  return `${dateShanghai(note.publishedAt)}-${short}-${note.noteId}.md`;
}

export function noteUrl(noteId: string, xsecToken: string, source = 'pc_search'): string {
  const q = xsecToken ? `?xsec_token=${encodeURIComponent(xsecToken)}&xsec_source=${source}` : '';
  return `https://www.xiaohongshu.com/explore/${noteId}${q}`;
}

/** Double-quoted YAML scalar. JSON escaping plus the code points YAML treats specially (DEL, C1, NEL, LS/PS). */
function yamlString(s: string): string {
  return JSON.stringify(s).replace(/[\u007f-\u009f\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function yamlList(items: string[]): string {
  return `[${items.map(yamlString).join(', ')}]`;
}

/** Xiaohongshu inline topic markup: "#露营[话题]#" -> "#露营". */
export function cleanDesc(desc: string): string {
  return desc.replace(/#([^#\[\]\n]+)\[话题\]#/g, '#$1').replace(/\[([^\[\]\n]{1,8})R\]/g, '[$1]');
}

export interface RenderOptions {
  tasks: string[];
  fetchedAt: number;
  metricsUpdatedAt?: number;
  status?: 'ok' | 'deleted' | 'private' | 'unavailable';
  transcript?: Transcript | null;
  comments?: Comment[] | null;
}

export function renderNote(note: Note, opts: RenderOptions): string {
  const fm: string[] = [
    '---',
    'source: xiaohongshu',
    `note_id: ${yamlString(note.noteId)}`,
    `url: ${yamlString(noteUrl(note.noteId, note.xsecToken))}`,
    `type: ${note.type}`,
    `status: ${opts.status ?? 'ok'}`,
    `title: ${yamlString(note.title)}`,
    `author: ${yamlString(note.author)}`,
    `author_id: ${yamlString(note.authorId)}`,
    `author_url: ${yamlString(`https://www.xiaohongshu.com/user/profile/${note.authorId}`)}`,
    `published_at: ${isoShanghai(note.publishedAt)}`,
    `ip_location: ${note.ipLocation ? yamlString(note.ipLocation) : 'null'}`,
    `tags: ${yamlList(note.tags)}`,
    `likes: ${note.metrics.likes}`,
    `collects: ${note.metrics.collects}`,
    `comments: ${note.metrics.comments}`,
    `shares: ${note.metrics.shares}`,
  ];
  if (note.images.length) fm.push('images:', ...note.images.map(u => `  - ${yamlString(u)}`));
  else fm.push('images: []');
  if (note.video) {
    fm.push(`video_url: ${yamlString(note.video.url)}`);
    fm.push(`video_duration_sec: ${note.video.durationSec}`);
    const t = opts.transcript;
    fm.push(`transcript: ${t ? (t.source === 'whisper' ? `mlx-whisper/${(t.model ?? '').replace(/^whisper-/, '')}` : t.source) : 'pending'}`);
  }
  fm.push(`tasks: ${yamlList(opts.tasks)}`);
  fm.push(`fetched_at: ${isoShanghai(opts.fetchedAt)}`);
  fm.push(`metrics_updated_at: ${isoShanghai(opts.metricsUpdatedAt ?? opts.fetchedAt)}`);
  fm.push('---', '');

  const body: string[] = [`# ${note.title || '(无标题)'}`, '', cleanDesc(note.desc).trim(), ''];
  if (note.type === 'normal' && note.images.length) {
    body.push('## 图片', '', ...note.images.map(u => `![](${u})`), '');
  }
  if (note.video && opts.transcript && opts.transcript.text.trim()) {
    body.push('## 视频文字稿', '', opts.transcript.text.trim(), '');
  }
  if (opts.comments?.length) {
    body.push('## 评论', '');
    for (const c of opts.comments) body.push(`- **${c.user}**（👍 ${c.likes}）：${c.content.replace(/\s+/g, ' ')}`);
    body.push('');
  }
  return fm.join('\n') + body.join('\n');
}

/** SRT -> plain text: drops indices and timestamps, joins cues with newlines. */
export function srtToText(srt: string): string {
  return srt
    .replace(/\r/g, '')
    .split(/\n{2,}/)
    .map(block => block.split('\n').filter(l => l.trim() && !/^\d+$/.test(l.trim()) && !/-->/.test(l)).join(' '))
    .filter(Boolean)
    .join('\n');
}
