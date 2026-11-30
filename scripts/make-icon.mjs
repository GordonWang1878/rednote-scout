// Renders the app icon (1024 px PNG) with Electron, then builds build/icon.icns with sips + iconutil.
//   npx electron scripts/make-icon.mjs
// Deliberately not Xiaohongshu's logo or colours: this is an unofficial tool.
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'build');
const HTML = `<!doctype html><html><body style="margin:0;background:transparent">
<div style="width:1024px;height:1024px;display:flex;align-items:center;justify-content:center">
  <div style="width:824px;height:824px;border-radius:184px;background:linear-gradient(145deg,#ff8a5b 0%,#e8455a 55%,#b8325f 100%);
    box-shadow:0 18px 40px rgba(0,0,0,.25);display:flex;align-items:center;justify-content:center;position:relative">
    <div style="font:800 320px/1 -apple-system,'Helvetica Neue',sans-serif;color:#fff;letter-spacing:-10px;transform:translate(-60px,-70px)">RS</div>
    <div style="position:absolute;right:112px;bottom:112px;width:112px;height:112px;border:26px solid rgba(255,255,255,.95);border-radius:50%"></div>
    <div style="position:absolute;right:78px;bottom:66px;width:26px;height:84px;background:rgba(255,255,255,.95);border-radius:13px;transform:rotate(-45deg)"></div>
  </div>
</div></body></html>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1024, height: 1024, show: false, transparent: true, frame: false, webPreferences: { offscreen: true } });
  win.webContents.setZoomFactor(1);
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
  await new Promise(r => setTimeout(r, 500));
  const png = (await win.webContents.capturePage({ x: 0, y: 0, width: 1024, height: 1024 })).resize({ width: 1024, height: 1024 }).toPNG();
  fs.mkdirSync(OUT, { recursive: true });
  const master = path.join(OUT, 'icon.png');
  fs.writeFileSync(master, png);
  const set = path.join(OUT, 'icon.iconset');
  fs.rmSync(set, { recursive: true, force: true });
  fs.mkdirSync(set);
  for (const s of [16, 32, 128, 256, 512]) {
    execFileSync('sips', ['-z', String(s), String(s), master, '--out', path.join(set, `icon_${s}x${s}.png`)], { stdio: 'ignore' });
    execFileSync('sips', ['-z', String(s * 2), String(s * 2), master, '--out', path.join(set, `icon_${s}x${s}@2x.png`)], { stdio: 'ignore' });
  }
  execFileSync('iconutil', ['-c', 'icns', set, '-o', path.join(OUT, 'icon.icns')]);
  fs.rmSync(set, { recursive: true, force: true });
  console.log('wrote build/icon.png and build/icon.icns');
  app.exit(0);
});
