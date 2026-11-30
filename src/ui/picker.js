const api = window.rednote;
const $ = id => document.getElementById(id);
let items = [];
const picked = new Set();

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

function render() {
  const ul = $('list');
  ul.replaceChildren();
  for (const it of items) {
    const li = el('li', undefined, it.exported ? 'done' : '');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = picked.has(it.noteId);
    cb.disabled = it.exported;
    cb.onchange = () => { cb.checked ? picked.add(it.noteId) : picked.delete(it.noteId); sync(); };
    const body = el('div');
    const m = it.metrics || {};
    body.append(el('div', `${it.type === 'video' ? '▶ ' : ''}${it.title || '(无标题)'}`, 't'), el('div', `${it.author} · 👍${m.likes ?? '?'} ⭐${m.collects ?? '?'} 💬${m.comments ?? '?'}${it.exported ? ' · 已导出' : ''}`, 'm'));
    li.append(cb, body);
    ul.append(li);
  }
  sync();
}

function sync() {
  $('go').disabled = picked.size === 0;
  $('info').textContent = items.length ? `${items.length} 条结果${items[0] && items.keyword ? '' : ''}，已选 ${picked.size}` : '在主窗口搜索并向下滚动，结果会出现在这里';
}

$('all').onclick = () => { for (const it of items) if (!it.exported) picked.add(it.noteId); render(); };
$('go').onclick = async () => {
  const ids = [...picked];
  $('go').disabled = true;
  $('msg').className = '';
  $('msg').textContent = `排队导出 ${ids.length} 篇…`;
  const r = await api.picker.exportSelected(ids);
  $('msg').className = r.ok ? 'ok' : 'err';
  $('msg').textContent = r.message;
  picked.clear();
};
api.picker.onItems(list => { items = list; for (const id of [...picked]) if (!items.some(i => i.noteId === id)) picked.delete(id); render(); });
api.picker.get().then(list => { items = list || []; render(); });
