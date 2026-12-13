// Renders the app icon (1024 px PNG) with Electron, then builds build/icon.icns with sips + iconutil.
//   npx electron scripts/make-icon.mjs
// A bookmark (收藏) holding a sparkle (a new find). Warm red in the spirit of the site, but deliberately
// not Xiaohongshu's logo, wordmark or brand red: this is an unofficial tool.
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'build');
/** Four-point sparkle centred at (cx, cy) with radius r. */
const spark = (cx, cy, r, fill) => {
  const k = r * 0.16;
  return `<path fill="${fill}" d="M${cx} ${cy - r} C ${cx + k} ${cy - k} ${cx + k} ${cy - k} ${cx + r} ${cy} C ${cx + k} ${cy + k} ${cx + k} ${cy + k} ${cx} ${cy + r} C ${cx - k} ${cy + k} ${cx - k} ${cy + k} ${cx - r} ${cy} C ${cx - k} ${cy - k} ${cx - k} ${cy - k} ${cx} ${cy - r} Z"/>`;
};
// macOS icon grid: an 824 px rounded square centred in 1024.
const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024" style="display:block">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FF6B57"/><stop offset=".55" stop-color="#F0323F"/><stop offset="1" stop-color="#C81E3F"/></linearGradient>
  <filter id="sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="16" stdDeviation="18" flood-color="#7a0f22" flood-opacity=".30"/></filter>
</defs>
<rect x="100" y="100" width="824" height="824" rx="186" fill="url(#bg)"/>
<path filter="url(#sh)" fill="#fff" d="M326 210 h372 a52 52 0 0 1 52 52 v574 a22 22 0 0 1 -35 18 l-203 -142 l-203 142 a22 22 0 0 1 -35 -18 v-574 a52 52 0 0 1 52 -52 z"/>
${spark(512, 470, 150, '#F0323F')}
${spark(650, 318, 52, '#FF8E6E')}
</svg>`;
const HTML = `<!doctype html><html><body style="margin:0;background:transparent">${ICON_SVG}</body></html>`;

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
