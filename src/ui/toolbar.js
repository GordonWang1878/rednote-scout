const $ = id => document.getElementById(id);
const api = window.rednote;

$('back').onclick = () => api.nav('back');
$('forward').onclick = () => api.nav('forward');
$('reload').onclick = () => api.nav('reload');
$('tasks').onclick = () => api.nav('tasks');
$('picker').onclick = () => api.nav('picker');
$('addr').addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.value.trim()) api.nav('go', e.target.value.trim());
});

function status(text, kind) {
  const s = $('status');
  s.textContent = text || '';
  s.title = text || '';
  s.className = kind || '';
}

$('export').onclick = async () => {
  const r = await api.exportNote();
  status(r.message, r.ok ? 'ok' : 'err');
};

api.onState(s => {
  if (document.activeElement !== $('addr')) $('addr').value = s.url || '';
  $('back').disabled = !s.canGoBack;
  $('forward').disabled = !s.canGoForward;
  $('export').disabled = !s.canExport;
  // A pause that needs a person must look like something to click (a plain label did not read as a button).
  $('tasks').classList.toggle('paused', Boolean(s.paused && !s.paused.autoResumeAt));
  $('tasks').classList.toggle('waiting', Boolean(s.paused && s.paused.autoResumeAt));
  $('tasks').textContent = s.paused ? (s.paused.autoResumeAt ? '已暂停 · 稍后自动重试' : '⚠ 已暂停 · 点此查看并恢复') : s.running ? '运行中…' : '任务';
  $('tasks').title = s.paused ? `${s.paused.reason}（点击打开任务窗口）` : '';
  $('picker').style.display = s.picked ? '' : 'none';
  $('picker').textContent = `勾选导出（${s.picked}）`;
  if (Object.hasOwn(s, 'message')) status(s.message);
});
