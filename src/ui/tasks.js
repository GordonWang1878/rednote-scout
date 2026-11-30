const api = window.rednote;
const $ = id => document.getElementById(id);
const TYPE = { keyword: '关键词', creator: '博主', url_list: '链接清单' };
let tasks = [];

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

function fmtTime(ms) {
  return ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '';
}

let zone = null;

// Labels match src/core/search-filters.ts (the UI is plain JS and cannot import it).
const FILTER_TEXT = {
  sort: { latest: '最新', likes: '最多点赞', comments: '最多评论', collects: '最多收藏' },
  publish_time: { day: '一天内', week: '一周内', half_year: '半年内' },
  search_scope: { seen: '已看过', unseen: '未看过', followed: '已关注' },
};
function filterText(t) {
  const parts = Object.keys(FILTER_TEXT).map(k => FILTER_TEXT[k][t[k]]).filter(Boolean);
  return parts.length ? `（${parts.join(' · ')}）` : '';
}

/** "MM-DD HH:MM" in the task zone, so the table reads the same as the schedule it was set in. */
function fmtZoned(ms) {
  if (!ms) return '—';
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: zone ?? undefined, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
  } catch {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  }
}

function renderStatus(s) {
  zone = s.timeZone?.zone ?? null;
  const zoneText = s.timeZone ? `时区 ${s.timeZone.zone}（${s.timeZone.mode === 'auto' ? '自动，跟随系统' : '手动'}）` : '';
  $('scheduleZone').textContent = zone ? `（${zone}）` : '';
  const p = s.paused;
  $('banner').classList.toggle('on', Boolean(p));
  if (p) $('bannerText').textContent = p.autoResumeAt
    ? `已暂停：${p.reason}（${fmtTime(p.at)}）。网络或超时问题，将在 ${fmtTime(p.autoResumeAt)} 自动重试，不需要处理；也可以现在点恢复。`
    : `已暂停：${p.reason}（${fmtTime(p.at)}）。请在主窗口完成验证或重新登录后点恢复。`;
  const running = s.running ? `运行中：${s.running}` : '空闲';
  $('statusLine').textContent = `${running} · 今日详情 ${s.quota.detail}/${s.quota.detailMax} · 列表 ${s.quota.list}/${s.quota.listMax}${zoneText ? ` · ${zoneText}` : ''}`;
  const busy = Boolean(s.running);
  $('busyNotice').hidden = !busy;
  $('form').querySelectorAll('input, select, textarea, button').forEach(control => { control.disabled = busy; });
  $('tasks').querySelectorAll('button').forEach(button => { button.disabled = busy; });
}

async function refresh() {
  const r = await api.tasks.list();
  if (!r) return;
  tasks = r.tasks;
  renderStatus(r.status);
  const tb = $('tasks');
  tb.replaceChildren();
  for (const t of tasks) {
    const tr = el('tr');
    const th = [t.min_likes, t.min_comments, t.min_collects].map(v => (v === null ? '—' : v)).join(' / ');
    tr.append(el('td', t.name + (t.enabled ? '' : '（停用）')), el('td', TYPE[t.type]), el('td', t.target.replace(/\s+/g, ' ') + filterText(t), 'target'), el('td', th), el('td', String(t.max_notes)), el('td', t.schedule), el('td', t.last_run_date || '—'), el('td', t.enabled ? fmtZoned(t.next_run_at) : '—'));
    const ops = el('td');
    const run = el('button', '立即运行');
    run.onclick = async () => { await api.tasks.run(t.id); refresh(); };
    const edit = el('button', '编辑');
    edit.onclick = () => fill(t);
    const del = el('button', '删除');
    del.onclick = async () => {
      try {
        await api.tasks.remove(t.id);
      } catch (err) {
        $('formMsg').textContent = `删除失败：${String(err.message || err)}`;
      }
      refresh();
    };
    ops.append(run, ' ', edit, ' ', del);
    tr.append(ops);
    tb.append(tr);
  }
  renderStatus(r.status);
  const rb = $('runs');
  rb.replaceChildren();
  for (const x of r.runs) {
    const tr = el('tr');
    tr.append(el('td', x.task_name || '—'), el('td', fmtTime(x.started_at)), el('td', x.status, `s-${x.status}`), el('td', String(x.exported)), el('td', String(x.skipped)), el('td', String(x.filtered)), el('td', String(x.failed)), el('td', x.error || ''));
    rb.append(tr);
  }
}

function fill(t) {
  const f = $('form');
  $('formTitle').textContent = t ? `编辑任务：${t.name}` : '新建任务';
  f.id.value = t ? t.id : '';
  for (const k of ['name', 'type', 'target', 'max_notes', 'min_likes', 'min_comments', 'min_collects', 'schedule']) f[k].value = t ? (t[k] ?? '') : f[k].defaultValue;
  // Selects: null in the task means the site default (first option).
  for (const [k, def] of [['sort', 'general'], ['publish_time', 'any'], ['search_scope', 'any']]) f[k].value = (t && t[k]) || def;
  f.enabled.checked = t ? Boolean(t.enabled) : true;
  f.with_comments.checked = t ? Boolean(t.with_comments) : false;
  $('formMsg').textContent = '';
}

$('cancel').onclick = () => fill(null);
$('form').onsubmit = async e => {
  e.preventDefault();
  const f = e.target;
  const t = {
    name: f.name.value, type: f.type.value, target: f.target.value, max_notes: f.max_notes.value,
    min_likes: f.min_likes.value, min_comments: f.min_comments.value, min_collects: f.min_collects.value,
    schedule: f.schedule.value, enabled: f.enabled.checked, with_comments: f.with_comments.checked,
    sort: f.sort.value, publish_time: f.publish_time.value, search_scope: f.search_scope.value,
  };
  if (f.id.value) t.id = Number(f.id.value);
  try {
    await api.tasks.save(t);
    fill(null);
    refresh();
  } catch (err) {
    $('formMsg').textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }
};
$('resume').onclick = async () => { await api.resume(); refresh(); };
api.onStatus(renderStatus);
refresh();
setInterval(refresh, 10000);
