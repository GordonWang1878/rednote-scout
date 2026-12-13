// Renders the 1280x640 GitHub social preview (Settings → Social preview) from build/icon.png:
//   npx electron scripts/make-social.mjs build/icon.png build/social-preview.png
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
const [icon, out] = process.argv.slice(-2);
const b64 = fs.readFileSync(icon).toString('base64');
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;width:1280px;height:640px;overflow:hidden}
body{background:linear-gradient(135deg,#fff7f5 0%,#fdecea 55%,#fff1ec 100%);font-family:-apple-system,"PingFang SC","Helvetica Neue",sans-serif;color:#1d1d1f;display:flex;align-items:center;padding:0 96px;box-sizing:border-box;gap:64px}
img{width:220px;height:220px;flex:none;filter:drop-shadow(0 18px 30px rgba(0,0,0,.15))}
h1{font-size:76px;margin:0 0 12px;letter-spacing:-1px}
.zh{font-size:40px;font-weight:600;margin:0 0 18px}
.en{font-size:27px;color:#555;margin:0 0 34px;line-height:1.35}
.tags span{display:inline-block;font-size:22px;padding:8px 18px;border-radius:999px;background:#fff;border:1px solid #e9d5d2;margin:0 10px 10px 0;color:#444}
</style></head><body><img src="data:image/png;base64,${b64}"><div>
<h1>Rednote Scout</h1>
<p class="zh">小红书笔记 → Markdown 知识库</p>
<p class="en">Xiaohongshu / RedNote → Markdown for Obsidian &amp; LLMs</p>
<div class="tags"><span>定时无人值守</span><span>Obsidian</span><span>MCP · Claude Code</span><span>macOS</span></div>
</div></body></html>`;
app.whenReady().then(async () => {
  const w = new BrowserWindow({ width: 1280, height: 640, show: false, useContentSize: true, webPreferences: { offscreen: true } });
  w.webContents.setZoomFactor(1);
  await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise(r => setTimeout(r, 600));
  const img = await w.webContents.capturePage();
  fs.writeFileSync(out, img.resize({ width: 1280, height: 640 }).toPNG());
  app.quit();
});
