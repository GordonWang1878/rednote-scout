// Replaces the production app (/Applications/Rednote Scout.app) with a fresh build of this tree:
//   npm run deploy
// 1. refuses while any Rednote Scout instance runs (a scheduled run, or one opened by hand)
// 2. npm test, npm run check:offline, npm run dist:mac — any failure stops here, production untouched
// 3. waits out launchd's check at minute 5 of the hour, checks again that nothing runs
// 4. moves the current app to release/previous/ (for rollback), copies the new one in with ditto
// 5. verifies the signature, the version and that the launchd agent points at the installed app
// Rollback: quit the app, then `ditto "release/previous/Rednote Scout.app" "/Applications/Rednote Scout.app"`
// after removing the broken one.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = '/Applications/Rednote Scout.app';
const BUILT = path.join(ROOT, 'release/mac-arm64/Rednote Scout.app');
const PREVIOUS = path.join(ROOT, 'release/previous/Rednote Scout.app');
const PLIST = path.join(os.homedir(), 'Library/LaunchAgents/com.rednote.rundue.plist');
/** launchd starts the app at minute 5; it may still be starting a moment either side. */
const CHECK_MINUTE = 5;
const QUIET = 2;

const say = m => console.log(`[deploy] ${m}`);
const fail = m => {
  console.error(`[deploy] stopped: ${m}`);
  process.exit(1);
};
const run = (cmd, args) => {
  say(`${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0) fail(`${cmd} ${args.join(' ')} exited with ${r.status ?? r.signal}; production was not touched`);
};

/** Any running instance: the packaged app, or the dev Electron (they share the data dir and the lock). */
function running() {
  const r = spawnSync('pgrep', ['-fl', 'Rednote Scout.app/Contents/MacOS/Rednote Scout|rednote-scout/node_modules/electron/dist'], { encoding: 'utf8' });
  return r.stdout.split('\n').filter(l => l.trim() && !l.includes('pgrep'));
}
function refuseIfRunning(when) {
  const procs = running();
  if (procs.length) fail(`an instance is running (${when}); wait for it to finish or quit it, then run again:\n  ${procs.join('\n  ')}`);
}
const minutesToCheck = () => {
  const m = new Date().getMinutes();
  return (CHECK_MINUTE - m + 60) % 60;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

refuseIfRunning('before building');
const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim();
if (dirty) say(`note: uncommitted changes are included in this build:\n${dirty}`);

run('npm', ['test']);
run('npm', ['run', 'check:offline']);
run('npm', ['run', 'dist:mac']);
if (!fs.existsSync(BUILT)) fail(`${BUILT} was not built`);
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// Do not swap the app while launchd may be starting it.
for (;;) {
  const m = minutesToCheck();
  const inWindow = m <= QUIET || m >= 60 - QUIET;
  if (!inWindow) break;
  const waitMin = m <= QUIET ? m + QUIET + 1 : 1;
  say(`launchd checks at minute ${CHECK_MINUTE}; waiting ${waitMin} min`);
  await sleep(waitMin * 60_000);
}
// A scheduled check with nothing due quits within a couple of minutes; a task run takes longer.
for (let waited = 0; running().length && waited < 15; waited++) {
  if (!waited) say('an instance started meanwhile (likely the scheduled check); waiting for it to quit');
  await sleep(60_000);
}
refuseIfRunning('after building');

if (fs.existsSync(APP)) {
  fs.rmSync(path.dirname(PREVIOUS), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(PREVIOUS), { recursive: true });
  say(`moving the current app to ${path.relative(ROOT, PREVIOUS)}`);
  execFileSync('mv', [APP, PREVIOUS]);
}
say(`installing ${version} into ${APP}`);
execFileSync('ditto', [BUILT, APP]);

const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', APP], { encoding: 'utf8' });
if (verify.status !== 0) fail(`codesign --verify failed:\n${verify.stderr}\nthe previous app is in ${PREVIOUS}`);
const plistVersion = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', path.join(APP, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
if (plistVersion !== version) fail(`installed version ${plistVersion}, expected ${version}`);
const exe = path.join(APP, 'Contents/MacOS/Rednote Scout');
if (!fs.existsSync(PLIST)) say('note: the launchd agent is not installed (run `xhs mode scheduled` to install it)');
else if (!fs.readFileSync(PLIST, 'utf8').includes(`<string>${exe}</string>`)) say(`note: the launchd agent does not start ${exe}; run \`xhs mode scheduled\` with the installed app`);
say(`done: ${APP} is ${version}, signature valid`);
