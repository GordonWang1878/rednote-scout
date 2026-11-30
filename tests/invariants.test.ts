// Deterministic guards for the invariants an independent reviewer had to check by reading code.
// A reviewer catches these once; a test catches them every time the code changes.
//
// These are heuristics over the source text, not proofs: they catch the obvious regression (someone
// adds Runtime.evaluate, a signature helper, a second egress) and stay quiet otherwise. They do not
// reason about aliasing, string concatenation or behaviour, so the read-only review still matters for
// anything subtle.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

function sources(dir = path.join(ROOT, 'src')): { file: string; text: string }[] {
  return (fs.readdirSync(dir, { withFileTypes: true }) as fs.Dirent[]).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return e.name.endsWith('.ts') ? [{ file: path.relative(ROOT, p), text: fs.readFileSync(p, 'utf8') }] : [];
  });
}

const rel = (f: string) => f.split(path.sep).join('/');

test('no dynamic code execution anywhere in src (jsliteral is a hand-written parser)', () => {
  const offenders = sources().filter(s => /\beval\s*\(|new\s+Function\s*\(|from ['"]node:vm['"]|require\(['"]vm['"]\)/.test(s.text));
  assert.deepEqual(offenders.map(s => rel(s.file)), []);
});

test('the driver only speaks Network/Emulation over CDP: no page-side JS execution', () => {
  // Passive capture means the app may observe traffic and set a UA, nothing else.
  const allowed = new Set(['Network.enable', 'Network.getResponseBody', 'Emulation.setUserAgentOverride']);
  const calls = sources()
    .flatMap(s => [...s.text.matchAll(/sendCommand\(\s*['"`]([^'"`]+)['"`]/g)].map(m => ({ file: s.file, method: m[1]! })))
    .filter(c => !allowed.has(c.method));
  assert.deepEqual(calls.map(c => `${rel(c.file)}:${c.method}`), []);
  const domains = sources().filter(s => /['"`](Runtime|Page|DOM|Debugger|Profiler|HeapProfiler|Security)\.\w+['"`]/.test(s.text));
  assert.deepEqual(domains.map(s => rel(s.file)), []);
});

test('no script runs in the page main world: DOM lookups use an isolated world only', () => {
  // spec §2: the page's own scripts must never be able to observe us. executeJavaScriptInIsolatedWorld
  // is the content-script-like exception; plain executeJavaScript (main world) is not allowed in src.
  const hits = sources().filter(s => /\.executeJavaScript\s*\(/.test(s.text));
  assert.deepEqual(hits.map(s => rel(s.file)), []);
});

test('the app never computes signatures or issues data requests of its own', () => {
  // Exactly two network paths: the account session in the driver (media/subtitle download, host
  // allowlisted) and the localhost control API the CLI/MCP talk to. Anything else is a new egress.
  // `fetch(body: any)` in an interface is a declaration, not a call, so it is not counted.
  const net = sources().filter(s => /\bfetch\s*\(\s*(?!\w+\s*:)|node:https?['"]|from ['"]undici['"]|node:net['"]|node:tls['"]/.test(s.text));
  // api.ts serves the control API (inbound); client.ts and the driver are the only egress.
  assert.deepEqual(net.map(s => rel(s.file)).sort(), ['src/client/client.ts', 'src/driver/electron.ts', 'src/main/api.ts']);
  // Both directions must stay on loopback.
  assert.match(fs.readFileSync(path.join(ROOT, 'src/main/api.ts'), 'utf8'), /server\.listen\([^)]*'127\.0\.0\.1'/);
  assert.match(fs.readFileSync(path.join(ROOT, 'src/driver/electron.ts'), 'utf8'), /new URL\(/);
  // The control client must stay on loopback: a remote host there would leak the token off-machine.
  const client = fs.readFileSync(path.join(ROOT, 'src/client/client.ts'), 'utf8');
  assert.ok(!/host:\s*['"](?!127\.0\.0\.1|localhost)/.test(client), 'control API must speak to loopback only');
  const signatures = sources().filter(s => /xhshow|X-s-common|signRequest|computeSign/.test(s.text));
  assert.deepEqual(signatures.map(s => rel(s.file)), []);
});

test('read-only CLI and MCP paths never boot the app', () => {
  for (const file of ['src/client/cli.ts', 'src/client/mcp.ts']) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    // call('GET', ...) would start an instance and could fire due tasks; callRead refuses instead.
    assert.equal(/call\(\s*['"]GET['"]/.test(text), false, `${file} must use callRead for queries`);
  }
});

test('media downloads are restricted to the CDN host allowlist', () => {
  const text = fs.readFileSync(path.join(ROOT, 'src/driver/electron.ts'), 'utf8');
  const re = /const MEDIA_HOSTS = (\/.*\/);/.exec(text);
  assert.ok(re, 'MEDIA_HOSTS must stay a literal regex so it can be checked here');
  const hosts = new RegExp(re[1]!.slice(1, -1));
  for (const ok of ['sns-video-bd.xhscdn.com', 'xhscdn.com']) assert.equal(hosts.test(ok), true, ok);
  for (const bad of ['www.xiaohongshu.com', 'evil-xhscdn.com', 'xhscdn.com.evil.test']) assert.equal(hosts.test(bad), false, bad);
});

test('quota comparisons use the configured limit, not a hardcoded daily cap', () => {
  // Only the settings defaults may name a real cap (200 detail / 300 list); every comparison has to
  // read it from settings. Restricted to quota-shaped identifiers so `list.length >= 10` is fine.
  const offenders = sources()
    .filter(s => rel(s.file) !== 'src/core/settings.ts')
    .filter(s => /\b(detail|list)(Count|Quota|Max|Used)\b\s*[<>]=?\s*\d+/.test(s.text))
    .filter(s => !/dailyDetailQuota|dailyListQuota|settings\./.test(s.text));
  assert.deepEqual(offenders.map(s => rel(s.file)), []);
});
