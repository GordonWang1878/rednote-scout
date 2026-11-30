#!/usr/bin/env node
// xhs CLI: thin wrapper over the local API. Usage: xhs <search|fetch|refresh|status|tasks|run> ...
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { call, callRead, runJob, DATA_DIR } from './client.js';
import { CHECK_MINUTE, install, installedAll, labels, uninstall, uninstallLegacy, type Mode } from './launchd.js';
import { doctor, format, worst } from './doctor.js';
import { AUTO_TIME_ZONE, isValidTimeZone, resolveTimeZone } from '../core/clock.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const HELP = `用法:
  xhs search <关键词> [--limit 20] [--min-likes N] [--min-comments N] [--min-collects N]
  xhs fetch <帖子链接|note_id> [--task 名称]
  xhs refresh <note_id...> | --task <任务名称>
  xhs status
  xhs resume   恢复网络、超时、筛选、被拒绝这几类暂停（验证码、登录等仍需在应用窗口里处理）
  xhs tasks
  xhs run <task_id>
  xhs timezone [auto|<时区名>]   查看/设置任务时区：auto 跟随系统；或手动指定，如 America/Los_Angeles、Asia/Taipei
  xhs mode [resident|scheduled|off]   查看/切换运行方式（安装 LaunchAgent；同时修改 settings.json 的 runMode）
  xhs intents [--drop <note_id> [--force]]   查看/清除崩溃恢复中的导出记录（确认那篇没写进 vault 后再 drop）
  xhs runs [--days 7]   查看最近运行记录与每日配额（验收取证用）
  xhs doctor   无人值守前自检（vault 可写、schema 版本、今日配额、日志目录、服务状态；不启动应用）
加 --json 输出原始 JSON。
切换运行方式后需重启正在运行的应用才生效（应用只在启动时读取 runMode）。`;

function flags(args: string[]) {
  const pos: string[] = [];
  const f: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) (f[k] = next), i++;
      else f[k] = true;
    } else pos.push(a);
  }
  return { pos, f };
}

function setRunMode(mode: Mode) {
  setSetting('runMode', mode, '切换运行方式');
}

function readSettingsFile(): Record<string, unknown> {
  const file = path.join(DATA_DIR, 'settings.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/** Shows a zone-relative instant as "MM-DD HH:MM" in that zone. */
function at(ms: number | null | undefined, zone: string): string {
  if (!ms) return '—';
  return new Intl.DateTimeFormat('sv-SE', { timeZone: zone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
}

function zoneLabel(tz: { zone: string; mode: string; invalid?: string }): string {
  return `${tz.zone}（${tz.mode === 'auto' ? '自动，跟随系统' : '手动'}）${tz.invalid ? `；设置值「${tz.invalid}」无效，已改用自动` : ''}`;
}

function setSetting(key: string, value: unknown, action: string) {
  const file = path.join(DATA_DIR, 'settings.json');
  let cur: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      cur = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // Never overwrite a file the user is mid-way editing; the app keeps it untouched too.
      throw new Error(`${file} 不是合法 JSON，先修好再${action}`);
    }
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...cur, [key]: value }, null, 2));
}

const num = (v: unknown) => (v === undefined || v === true ? undefined : Number(v));

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, f } = flags(rest);
  const out = (human: string, data: unknown) => console.log(f.json ? JSON.stringify(data, null, 2) : human);

  switch (cmd) {
    case 'search': {
      if (!pos.length) throw new Error('缺少关键词');
      const r = await runJob('/search', { keyword: pos.join(' '), limit: num(f.limit), min_likes: num(f['min-likes']), min_comments: num(f['min-comments']), min_collects: num(f['min-collects']) });
      const lines = r.items.map((it: any, i: number) => `${String(i + 1).padStart(2)}. ${it.title || '(无标题)'}  👍${it.metrics.likes ?? '?'} ⭐${it.metrics.collects ?? '?'} 💬${it.metrics.comments ?? '?'}${it.exported ? '  [已导出]' : ''}\n    ${it.url}`);
      return out(`「${r.keyword}」${r.count} 条\n${lines.join('\n')}`, r);
    }
    case 'fetch': {
      const target = pos[0];
      if (!target) throw new Error('缺少帖子链接或 note_id');
      const body = /^[0-9a-f]{24}$/.test(target) ? { note_id: target } : { url: target };
      const r = await runJob('/fetch', { ...body, task: typeof f.task === 'string' ? f.task : undefined });
      return out(`${r.kind === 'created' ? '已导出' : '已更新'}：${r.title}\n${r.path}`, r);
    }
    case 'refresh': {
      if (pos.length && f.task) throw new Error('请只指定 note_id 或 --task，不要同时使用');
      if (!pos.length && (typeof f.task !== 'string' || !f.task.trim())) throw new Error('缺少 note_id 或 --task 任务名称');
      const r = await runJob('/refresh', typeof f.task === 'string' ? { task: f.task } : { note_ids: pos });
      return out(r.refreshed.map((x: any) => `${x.note_id}: ${x.error ?? `${x.kind} 👍${x.likes}`}`).join('\n') || '没有已导出的笔记', r);
    }
    case 'status': {
      const r = await callRead('/status');
      // A pause whose notification never went out is the one thing to see immediately.
      const paused = r.paused ? `已暂停：${r.paused.reason}${r.paused.notified === false ? '（通知未发出，检查 sendEmailTool）' : ''}` : '';
      const next = (r.nextRuns ?? []).map((n: any) => `${n.name} ${at(n.at, r.timeZone.zone)}`).join('，');
      return out(
        `${paused || (r.running ? `运行中：${r.running}` : '空闲')} · 今日详情 ${r.quota.detail}/${r.quota.detailMax} · 列表 ${r.quota.list}/${r.quota.listMax}` +
          (r.timeZone ? `\n时区：${zoneLabel(r.timeZone)}${next ? ` · 下次：${next}` : ''}` : ''),
        r,
      );
    }
    case 'resume': {
      const r = await call('POST', '/resume');
      return out(r.resumed ? `已恢复（${r.kind}），开始补跑未完成的时段` : '没有暂停，不需要恢复', r);
    }
    case 'tasks': {
      const r = await callRead('/tasks');
      const zone = r.timeZone?.zone;
      const lines = r.tasks.map((t: any) => `#${t.id} ${t.name} [${t.type}] ${t.enabled ? '' : '(停用) '}${t.schedule} 上次:${t.last_run_date ?? '—'}${zone && t.enabled ? ` 下次:${at(t.next_run_at, zone)}` : ''}`);
      return out((lines.join('\n') || '（无任务）') + (r.timeZone ? `\n时区：${zoneLabel(r.timeZone)}` : ''), r);
    }
    case 'runs': {
      const days = num(f.days) ?? 7;
      const r = await callRead(`/runs?days=${days}`);
      const ts = (ms: number | null) => (ms ? new Date(ms).toLocaleString('sv-SE') : '—');
      const rows = (r.runs as any[]).map(
        x => `#${x.id} ${x.task_name ?? '?'} slot:${x.slot_date ?? '—'} ${ts(x.started_at)}→${ts(x.ended_at)} ${x.status} 批次导出${x.exported} 跳过${x.skipped} 过滤${x.filtered} 失败${x.failed}${x.legacy ? ' legacy(推定)' : ''}${x.error ? ` 错误:${x.error}` : ''}`,
      );
      const exports = (r.exports as any[]).map(
        x => `${x.date} 实测导出${x.confirmed}${x.estimated ? `（另有推定${x.estimated}，来自升级前的记录）` : ''}${x.notes ? `，去重 ${x.notes} 篇` : ''}`,
      );
      const quota = (r.quota as any[]).map(x => `${x.date} acct${x.account_id} 详情${x.detail_count} 列表${x.list_count}`);
      const section = (title: string, lines: string[]) => (lines.length ? [`${title}:`, ...lines] : []);
      return out([`${r.from} → ${r.to}${r.truncated ? '（记录超过 2000 条，只显示最近的）' : ''}`, ...section('运行', rows), ...section('实际导出', exports), ...section('配额', quota)].join('\n'), r);
    }
    case 'intents': {
      if (f.drop === true) throw new Error('--drop 需要 note_id');
      if (typeof f.drop === 'string') {
        const r = await call('POST', '/intents/drop', { note_id: f.drop, force: f.force === true });
        return out(`已清除导出恢复记录：${r.dropped}`, r);
      }
      const r = await callRead('/intents');
      const lines = (r.intents as any[]).map(i => `${i.note_id}  run#${i.run_id}  ${i.path}${i.written ? '' : '  (可能未写入)'}`);
      return out(lines.join('\n') || '没有待恢复的导出', r);
    }
    case 'doctor': {
      const checks = doctor(process.env, APP_ROOT);
      const level = worst(checks);
      // Exit codes let a pre-flight script gate the night on it: 1 = must fix, 0 = fine or advisory.
      // Set before any output path returns, so `--json` cannot report failure with a success code.
      if (level === 'bad') process.exitCode = 1;
      if (f.json) return out(format(checks), { level, checks });
      console.log(format(checks));
      return;
    }
    case 'run': {
      await call('POST', `/tasks/${Number(pos[0])}/run`);
      return out('已加入队列', { queued: true });
    }
    case 'timezone': {
      const want = pos[0];
      if (!want) {
        const tz = resolveTimeZone(readSettingsFile().timeZone);
        return out(`当前时区：${zoneLabel(tz)}`, tz);
      }
      const value = want.toLowerCase() === AUTO_TIME_ZONE ? AUTO_TIME_ZONE : want;
      if (value !== AUTO_TIME_ZONE && !isValidTimeZone(value)) throw new Error(`「${want}」不是有效的时区名，例如 America/Los_Angeles、Asia/Taipei、Asia/Shanghai；或用 auto`);
      setSetting('timeZone', value, '设置时区');
      const tz = resolveTimeZone(value);
      return out(`已设为 ${zoneLabel(tz)}。应用下次启动时生效：定时模式会在下一次每小时启动时自动用上，常驻模式需重启应用。`, tz);
    }
    case 'mode': {
      const want = pos[0] as Mode | 'off' | undefined;
      const found = installedAll();
      if (!want) {
        const label = found.length ? found.map(m => labels()[m]).join(', ') : '未安装（手动启动）';
        if (found.length > 1) throw new Error(`检测到常驻和定时服务同时存在（${label}），执行 mode off 清理`);
        return out(`当前：${label}`, { mode: found[0] ?? null });
      }
      if (want === 'off') {
        uninstall('resident');
        uninstall('scheduled');
        const left = uninstallLegacy();
        if (left.length) console.error(`以下服务无法确认归属，未处理：${left.join('；')}`);
        setRunMode('resident');
        return out('已移除开机自启和定时启动', { mode: null });
      }
      if (want !== 'resident' && want !== 'scheduled') throw new Error('mode 只能是 resident / scheduled / off');
      // Install the service first: settings must not claim a mode that failed to take effect.
      install(want);
      setRunMode(want);
      const label = labels()[want];
      return out(`${want === 'resident' ? '已设为常驻：登录时自动启动，应用内调度' : `已设为定时：每小时第 ${CHECK_MINUTE} 分钟启动一次，跑完到期任务后退出`}（${label}）`, { mode: want, label });
    }
    default:
      console.log(HELP);
      process.exitCode = cmd ? 2 : 0;
  }
}

main().catch(e => {
  console.error(`错误：${e.message}`);
  process.exit(1);
});
