// Search-page filters a keyword task can ask for. Values are stored on the task; labels are the exact
// option texts in the site's 筛选 panel (seen 2026-11-15). Defaults (综合 / 不限) are never clicked.

export const SORTS = { general: '综合', latest: '最新', likes: '最多点赞', comments: '最多评论', collects: '最多收藏' } as const;
export const PUBLISH_TIMES = { any: '不限', day: '一天内', week: '一周内', half_year: '半年内' } as const;
export const SEARCH_SCOPES = { any: '不限', seen: '已看过', unseen: '未看过', followed: '已关注' } as const;

export type Sort = keyof typeof SORTS;
export type PublishTime = keyof typeof PUBLISH_TIMES;
export type SearchScope = keyof typeof SEARCH_SCOPES;

export interface TaskFilters {
  sort: string | null;
  publish_time: string | null;
  search_scope: string | null;
}

/** Normalizes a stored or submitted value: unknown or default values become null (no filter). */
function pick<T extends Record<string, string>>(table: T, def: keyof T, v: unknown, what: string): keyof T | null {
  if (v === null || v === undefined || v === '' || v === def) return null;
  if (typeof v === 'string' && Object.hasOwn(table, v)) return v as keyof T;
  throw new Error(`${what}无效：${String(v).slice(0, 20)}`);
}

export function validateFilters(t: Partial<TaskFilters>): TaskFilters {
  return {
    sort: pick(SORTS, 'general', t.sort, '排序') as string | null,
    publish_time: pick(PUBLISH_TIMES, 'any', t.publish_time, '发布时间') as string | null,
    search_scope: pick(SEARCH_SCOPES, 'any', t.search_scope, '搜索范围') as string | null,
  };
}

/** Panel labels to click, in panel order. Empty means the site's defaults: no clicking at all. */
export function filterLabels(t: Partial<TaskFilters>): string[] {
  const out: string[] = [];
  if (t.sort && t.sort !== 'general' && Object.hasOwn(SORTS, t.sort)) out.push(SORTS[t.sort as Sort]);
  if (t.publish_time && t.publish_time !== 'any' && Object.hasOwn(PUBLISH_TIMES, t.publish_time)) out.push(PUBLISH_TIMES[t.publish_time as PublishTime]);
  if (t.search_scope && t.search_scope !== 'any' && Object.hasOwn(SEARCH_SCOPES, t.search_scope)) out.push(SEARCH_SCOPES[t.search_scope as SearchScope]);
  return out;
}
