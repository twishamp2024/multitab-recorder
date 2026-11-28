/**
 * End-to-end test of the built extension in real Chromium (Chrome for Testing).
 *
 *   npm run build && npm run test:e2e
 *
 * Environment variables:
 *   E2E_LONG_MS   duration of the long single-tab recording (default 300000 = 5 min)
 *   HEADFUL=1     show the browser window
 *
 * Every tab is "invoked" through extension.triggerAction(page) – the same code
 * path as a click on the toolbar icon – so the real tabCapture grant model is
 * exercised (no --allowlisted-extension-id bypass).
 *
 * The "recording folder" is a directory in the extension's OPFS: it is a real
 * FileSystemDirectoryHandle, so the complete folder code path (unique names,
 * streaming copy, duration patch, rename) runs; only the native folder picker
 * itself cannot be automated. Downloads mode writes to a real directory.
 */
import http from 'node:http';
import { execFileSync, execSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, 'tests/e2e/output');
const DL = join(OUT, 'downloads');
const LONG_MS = Number(process.env.E2E_LONG_MS ?? 300_000);
const T0 = Date.now();

rmSync(OUT, { recursive: true, force: true });
mkdirSync(DL, { recursive: true });

const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

// ---------------------------------------------------------------------------
// test pages: animated canvas + a distinct audio tone per tab
// ---------------------------------------------------------------------------
const TITLES = {
  1: 'YouTube - Machine Learning Lecture',
  2: 'Google Meet - Project Discussion',
  3: 'Online Course - Week 3',
  4: 'Documentation',
  5: 'YouTube - Another Video',
  6: 'Downloads Test Page',
};
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const n = Number(u.searchParams.get('n') ?? 1);
  const freq = 220 + n * 110;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><title>${TITLES[n] ?? 'Tab ' + n}</title>
<body style="margin:0;background:#111;color:#fff;font:20px sans-serif">
<canvas id=c width=1280 height=720 style="width:100vw;height:100vh;display:block"></canvas>
<script>
const c=document.getElementById('c'),x=c.getContext('2d');let f=0;
function draw(){f++;const t=performance.now()/1000;x.fillStyle='hsl('+(${n}*60)+',60%,25%)';x.fillRect(0,0,1280,720);
x.fillStyle='#fff';x.fillRect(100+Math.sin(t*2)*400+400,300+Math.cos(t*3)*200,120,120);
x.font='48px monospace';x.fillText('TAB ${n}  frame '+f+'  t='+t.toFixed(1),40,80);requestAnimationFrame(draw)}
draw();
try{const ac=new AudioContext();const o=ac.createOscillator();o.frequency.value=${freq};const g=ac.createGain();g.gain.value=0.2;o.connect(g).connect(ac.destination);o.start();window.__ac=ac;}catch(e){}
</script></body>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// ---------------------------------------------------------------------------
// browser + extension
// ---------------------------------------------------------------------------
// A fresh profile whose Chrome download directory is our output folder (the
// same setting a user changes in chrome://settings/downloads).
const PROFILE = join(OUT, 'profile');
mkdirSync(join(PROFILE, 'Default'), { recursive: true });
writeFileSync(
  join(PROFILE, 'Default', 'Preferences'),
  JSON.stringify({ download: { default_directory: DL, prompt_for_download: false, directory_upgrade: true }, savefile: { default_directory: DL } }),
);
const browser = await puppeteer.launch({
  headless: process.env.HEADFUL ? false : true,
  // CHROME_PATH runs the test in another Chrome build, e.g. the installed Google Chrome.
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  pipe: true,
  enableExtensions: true,
  userDataDir: PROFILE,
  defaultViewport: { width: 1280, height: 720 },
  args: ['--autoplay-policy=no-user-gesture-required', '--window-size=1400,950'],
});
const EXT_ID = await browser.installExtension(DIST);
log('extension installed', EXT_ID);
const ext = (await browser.extensions()).get(EXT_ID);
const EXT = `chrome-extension://${EXT_ID}`;

const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith(EXT), { timeout: 15000 });
const sw = await swTarget.worker();


// control page (an extension page with full chrome.* APIs)
const ctl = await browser.newPage();
await ctl.goto(`${EXT}/options/options.html#library`);
await sleep(500);

async function rpc(type, payload = {}, target = 'sw') {
  return ctl.evaluate(
    async (target, type, payload) => {
      const r = await chrome.runtime.sendMessage({ __mtr: true, target, type, payload });
      return r;
    },
    target,
    type,
    payload,
  );
}
async function call(type, payload = {}) {
  const r = await rpc(type, payload);
  if (!r?.ok) throw Object.assign(new Error(r?.error?.message ?? 'no response'), { code: r?.error?.code });
  return r.value;
}
async function sessions() {
  return (await call('sw/get-overview', {})).sessions;
}
async function idb(fn, ...args) {
  return ctl.evaluate(
    async (src, args) => {
      const open = () =>
        new Promise((res, rej) => {
          const r = indexedDB.open('multitab-recorder', 1);
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
      const db = await open();
      const f = new Function('db', 'args', `return (${src})(db, args)`);
      try {
        return await f(db, args);
      } finally {
        db.close();
      }
    },
    fn.toString(),
    args,
  );
}
const tx = (db, store, mode, op) =>
  new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const r = op(t.objectStore(store));
    t.oncomplete = () => res(r?.result);
    t.onerror = () => rej(t.error);
  });

async function patchSettings(patch) {
  await ctl.evaluate(async (patch) => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('multitab-recorder', 1);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const cur = await new Promise((res) => {
      const r = db.transaction('kv').objectStore('kv').get('settings');
      r.onsuccess = () => res(r.result ?? {});
    });
    await new Promise((res, rej) => {
      const t = db.transaction('kv', 'readwrite');
      t.objectStore('kv').put({ ...cur, ...patch }, 'settings');
      t.oncomplete = res;
      t.onerror = () => rej(t.error);
    });
    db.close();
  }, patch);
}
async function listRecords() {
  return ctl.evaluate(async () => {
    const db = await new Promise((res) => {
      const r = indexedDB.open('multitab-recorder', 1);
      r.onsuccess = () => res(r.result);
    });
    const all = await new Promise((res) => {
      const r = db.transaction('recordings').objectStore('recordings').getAll();
      r.onsuccess = () => res(r.result);
    });
    db.close();
    return all;
  });
}

// "Recording folders": two OPFS directories registered as picked folders.
await ctl.evaluate(async () => {
  const root = await navigator.storage.getDirectory();
  const a = await root.getDirectoryHandle('E2E-Folder-A', { create: true });
  const b = await root.getDirectoryHandle('E2E-Folder-B', { create: true });
  const db = await new Promise((res) => {
    const r = indexedDB.open('multitab-recorder', 1);
    r.onsuccess = () => res(r.result);
  });
  await new Promise((res, rej) => {
    const t = db.transaction('folders', 'readwrite');
    t.objectStore('folders').put({ id: 'dir-A', name: a.name, displayPath: 'D:\\MyRecordings\\ChromeRecordings', handle: a, addedAt: Date.now() });
    t.objectStore('folders').put({ id: 'dir-B', name: b.name, displayPath: 'E:\\VideoProjects\\RecordedTabs', handle: b, addedAt: Date.now() });
    t.oncomplete = res;
    t.onerror = () => rej(t.error);
  });
  db.close();
});
await patchSettings({ storageMode: 'folder', currentFolderId: 'dir-A', quality: 'low', captureTabAudio: true, writeMode: 'staged', autoRecover: false });

// ---------------------------------------------------------------------------
// open tabs
// ---------------------------------------------------------------------------
const pages = {};
for (const n of [1, 2, 3, 4, 5, 6]) {
  const p = await browser.newPage();
  await p.goto(`${BASE}/?n=${n}`);
  pages[n] = p;
}
const restricted = await browser.newPage();
await restricted.goto('chrome://version');

const tabIds = await ctl.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url, title: t.title })));
const tabOf = (n) => tabIds.find((t) => t.url === `${BASE}/?n=${n}`).id;
const restrictedId = tabIds.find((t) => t.url.startsWith('chrome://version')).id;

async function invoke(n) {
  await pages[n].bringToFront();
  await ext.triggerAction(pages[n]); // == clicking the toolbar icon on this tab
  await sleep(400);
  // close the popup if one opened
  for (const t of browser.targets()) if (t.url().includes('/popup/popup.html')) (await t.asPage().catch(() => null))?.close().catch(() => {});
}

// ---------------------------------------------------------------------------
// negative cases
// ---------------------------------------------------------------------------
{
  const r = await rpc('sw/start', { tabId: tabOf(6) });
  check('Recording a tab the user never invoked the extension on is refused with guidance', !r.ok && r.error.code === 'NOT_INVOKED', r.error?.message);
  const r2 = await rpc('sw/start', { tabId: restrictedId });
  check('Restricted chrome:// page is refused', !r2.ok && r2.error.code === 'RESTRICTED_PAGE', r2.error?.message);
}

// ---------------------------------------------------------------------------
// concurrent recordings
// ---------------------------------------------------------------------------
for (const n of [1, 2, 3, 4, 5]) await invoke(n);

const startWall = {};
const sess = {};
async function start(n, label = String(n)) {
  const snap = await call('sw/start', { tabId: tabOf(n) });
  startWall[label] = Date.now();
  sess[label] = snap.id;
  log(`started tab ${n} -> ${snap.fileName}`);
  return snap;
}
await start(1);
await start(2);
await start(3);
await patchSettings({ captureTabAudio: false });
await start(4); // video only
await patchSettings({ captureTabAudio: true, quality: 'medium' });
await start(5);
await patchSettings({ quality: 'low' });

{
  const live = await sessions();
  check('Five tabs record simultaneously', live.filter((s) => s.status === 'recording').length === 5, live.map((s) => `${s.tabTitle}:${s.status}`).join(', '));
  check('Each session is bound to its own tab id', new Set(live.map((s) => s.tabId)).size === 5);
  const dup = await rpc('sw/start', { tabId: tabOf(1) });
  check('Starting a second recording of an already-recorded tab is refused', !dup.ok && dup.error.code === 'ALREADY_RECORDING');
}

// popup open/close while recording
{
  const popup = await browser.newPage();
  await popup.goto(`${EXT}/popup/popup.html`);
  await sleep(1500);
  const cards = await popup.$$eval('.rec-card', (els) => els.length);
  check('Popup shows one card per active recording', cards === 5, `${cards} cards`);
  await popup.screenshot({ path: join(OUT, 'popup.png') });
  await popup.close();
  await sleep(1500);
  const live = await sessions();
  check('Recordings keep running after the popup is closed', live.filter((s) => s.status === 'recording').length === 5);
}

// tab switching runs in the background for the whole test
let switching = true;
const order = [3, 5, 1, 2, 4, 6];
(async () => {
  let i = 0;
  while (switching) {
    const n = order[i++ % order.length];
    if (pages[n] && !pages[n].isClosed()) await pages[n].bringToFront().catch(() => {});
    await sleep(1500);
  }
})();

// memory / incremental write sampling
const samples = [];
async function sampleMemory(tag) {
  let rssMb = null;
  try {
    const exe = browser.process()?.spawnfile ?? '';
    const ps = execSync(
      `powershell -NoProfile -Command "(Get-Process | Where-Object { $_.Path -eq '${exe.replace(/'/g, "''")}' } | Measure-Object PrivateMemorySize64 -Sum).Sum"`,
      { encoding: 'utf8' },
    );
    rssMb = Math.round(Number(ps.trim()) / 1024 / 1024);
  } catch {}
  const staged = await ctl.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('staging', { create: true });
    const out = {};
    for await (const [name, h] of dir.entries()) out[name] = (await h.getFile()).size;
    return out;
  });
  const live = await sessions().catch(() => []);
  const s = { tag, t: Math.round((Date.now() - T0) / 1000), chromePrivateMb: rssMb, staged, live: live.map((x) => ({ id: x.id, bytes: x.bytesWritten, status: x.status })) };
  samples.push(s);
  log(`mem ${tag}: chrome private=${rssMb}MB staged=${Object.values(staged).reduce((a, b) => a + b, 0) >> 20}MB`);
}
await sampleMemory('start');

// pause tab 2 while the others continue
await sleep(8000);
await call('sw/pause', { sessionId: sess['2'] });
const pauseAt = Date.now();
{
  const live = await sessions();
  const st = Object.fromEntries(live.map((s) => [s.id, s.status]));
  check('Pausing one recording leaves the others recording', st[sess['2']] === 'paused' && [1, 3, 4, 5].every((n) => st[sess[String(n)]] === 'recording'));
}
await sleep(10_000);
await call('sw/resume', { sessionId: sess['2'] });
const pausedMs = Date.now() - pauseAt;
check('Resume works', (await sessions()).find((s) => s.id === sess['2'])?.status === 'recording');

// stop tab 3 while the others continue
await sleep(5000);
await call('sw/stop', { sessionId: sess['3'] });
const stop3 = Date.now();
await waitFor(async () => (await listRecords()).find((r) => r.id === sess['3'])?.status === 'completed', 60_000, 'tab 3 finalized');
{
  const live = await sessions();
  check('Stopping one recording does not stop the others', [1, 2, 4, 5].every((n) => live.find((s) => s.id === sess[String(n)])?.status === 'recording'));
}

// change the storage folder, start a new recording -> goes to folder B
await patchSettings({ currentFolderId: 'dir-B' });
await start(3, '3b');
await sleep(12_000);
await call('sw/stop', { sessionId: sess['3b'] });
const stop3b = Date.now();

// close tab 4 while it records
await sleep(3000);
await pages[4].close();
const close4 = Date.now();
await waitFor(async () => ['completed'].includes((await listRecords()).find((r) => r.id === sess['4'])?.status), 60_000, 'tab 4 finalized after close');

// downloads mode on tab 6 (invoke it first)
await patchSettings({ storageMode: 'downloads', downloadsSubfolder: 'MultiTab Recorder' });
await invoke(6);
await start(6);
await sleep(12_000);
await call('sw/stop', { sessionId: sess['6'] });
const stop6 = Date.now();
await patchSettings({ storageMode: 'folder', currentFolderId: 'dir-A' });

await sampleMemory('mid');
// stop tab 2 and 5 later, tab 1 after LONG_MS
const stopAtWall = {};
const remaining = async () => {
  while (Date.now() - startWall['1'] < LONG_MS) {
    const el = Date.now() - startWall['2'];
    if (!stopAtWall['2'] && el > 90_000) {
      await call('sw/stop', { sessionId: sess['2'] });
      stopAtWall['2'] = Date.now();
    }
    if (!stopAtWall['5'] && Date.now() - startWall['5'] > 120_000) {
      await call('sw/stop', { sessionId: sess['5'] });
      stopAtWall['5'] = Date.now();
    }
    if (Math.floor((Date.now() - T0) / 30_000) !== Math.floor((Date.now() - T0 - 1000) / 30_000)) await sampleMemory('tick');
    await sleep(1000);
  }
};
await remaining();
for (const n of ['2', '5']) {
  if (!stopAtWall[n]) {
    await call('sw/stop', { sessionId: sess[n] });
    stopAtWall[n] = Date.now();
  }
}
await sampleMemory('before-stop-1');
await call('sw/stop', { sessionId: sess['1'] });
const stop1 = Date.now();
await waitFor(async () => {
  const rs = await listRecords();
  return ['1', '2', '3', '3b', '4', '5', '6'].every((k) => ['completed', 'failed', 'interrupted', 'pending-save'].includes(rs.find((r) => r.id === sess[k])?.status));
}, 180_000, 'all recordings finalized');
await sampleMemory('after-stop');

// ---------------------------------------------------------------------------
// crash / recovery: kill the offscreen document mid-recording
// ---------------------------------------------------------------------------
await invoke(5);
await start(5, '5crash');
await sleep(10_000);
const crashWall = Date.now();
await sw.evaluate(() => chrome.offscreen.closeDocument());
log('offscreen document closed (simulated crash)');
await sleep(1500);
await call('sw/get-overview', {}); // SW notices the engine is gone
{
  const r = (await listRecords()).find((x) => x.id === sess['5crash']);
  check('Interrupted recording is detected after the engine dies', r?.status === 'interrupted', `status=${r?.status}`);
}
const recovered = await call('sw/recover', { recordId: sess['5crash'] });
check('Interrupted recording is recovered from already-written chunks', recovered.status === 'completed' && /_recovered\.webm$/.test(recovered.fileName), recovered.fileName);
switching = false;

// ---------------------------------------------------------------------------
// export files and verify playability
// ---------------------------------------------------------------------------
const records = await listRecords();
writeFileSync(join(OUT, 'library.json'), JSON.stringify(records, null, 2));
const exported = [];
for (const r of records) {
  if (r.location.kind !== 'folder') continue;
  const dirName = r.location.folderId === 'dir-A' ? 'E2E-Folder-A' : 'E2E-Folder-B';
  const outDir = join(OUT, dirName);
  mkdirSync(outDir, { recursive: true });
  const size = await ctl.evaluate(async (d, f) => (await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle(d)).getFileHandle(f)).getFile()).size, dirName, r.location.fileName);
  const CH = 8 * 1024 * 1024;
  const parts = [];
  for (let off = 0; off < size; off += CH) {
    const b64 = await ctl.evaluate(
      async (d, f, off, CH) => {
        const file = await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle(d)).getFileHandle(f)).getFile();
        const buf = new Uint8Array(await file.slice(off, off + CH).arrayBuffer());
        let s = '';
        for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        return btoa(s);
      },
      dirName,
      r.location.fileName,
      off,
      CH,
    );
    parts.push(Buffer.from(b64, 'base64'));
  }
  const path = join(outDir, r.location.fileName);
  writeFileSync(path, Buffer.concat(parts));
  exported.push({ id: r.id, path });
}
function walk(d) {
  return readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
}
for (const f of walk(DL)) exported.push({ id: records.find((r) => r.location.kind === 'download')?.id, path: f });

// in-browser playback check of every folder file (the same <video> pipeline users get)
const browserPlay = {};
await ctl.bringToFront();
for (const r of records.filter((x) => x.location.kind === 'folder')) {
  const dirName = r.location.folderId === 'dir-A' ? 'E2E-Folder-A' : 'E2E-Folder-B';
  browserPlay[r.id] = await ctl
    .evaluate(
      async (d, f) => {
        const step = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout: ${what}`)), ms))]);
        const file = await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle(d)).getFileHandle(f)).getFile();
        const v = document.createElement('video');
        v.muted = true;
        v.playsInline = true;
        document.body.append(v);
        v.src = URL.createObjectURL(file);
        try {
          await step(
            new Promise((res, rej) => {
              v.onloadedmetadata = res;
              v.onerror = () => rej(new Error(v.error?.message ?? 'media error'));
            }),
            15000,
            'loadedmetadata',
          );
          const duration = v.duration;
          v.currentTime = Math.min(2, (Number.isFinite(duration) ? duration : 4) / 2);
          await step(new Promise((res) => (v.onseeked = res)), 15000, 'seek');
          await step(v.play(), 10000, 'play');
          await new Promise((res) => setTimeout(res, 700));
          const q = v.getVideoPlaybackQuality();
          return { duration, width: v.videoWidth, height: v.videoHeight, frames: q.totalVideoFrames };
        } catch (e) {
          return { error: String(e.message ?? e), duration: v.duration, readyState: v.readyState };
        } finally {
          v.pause();
          URL.revokeObjectURL(v.src);
          v.remove();
        }
      },
      dirName,
      r.location.fileName,
    )
    .catch((e) => ({ error: String(e.message) }));
  log(`browser playback ${r.location.fileName}: ${JSON.stringify(browserPlay[r.id])}`);
}

await browser.close();
server.close();

// ---------------------------------------------------------------------------
// ffprobe verification
// ---------------------------------------------------------------------------
function probe(path) {
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], { encoding: 'utf8' }));
  return j;
}
function decodes(path) {
  try {
    const err = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, err };
  } catch (e) {
    return { ok: false, err: String(e.stderr ?? e.message).slice(0, 400) };
  }
}
function packetDuration(path) {
  // container duration (from our patched header) vs. actual last packet time
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', path], { encoding: 'utf8' });
  const times = out.trim().split(/\r?\n/).map(Number).filter(Number.isFinite);
  return times.length ? Math.max(...times) : 0;
}

const byId = Object.fromEntries(records.map((r) => [r.id, r]));
const expectations = {
  [sess['1']]: { label: 'tab 1 (long)', ms: stop1 - startWall['1'], audio: true },
  [sess['2']]: { label: 'tab 2 (paused 10 s)', ms: stopAtWall['2'] - startWall['2'] - pausedMs, audio: true },
  [sess['3']]: { label: 'tab 3 (stopped early)', ms: stop3 - startWall['3'], audio: true },
  [sess['3b']]: { label: 'tab 3 again (folder B)', ms: stop3b - startWall['3b'], audio: true },
  [sess['4']]: { label: 'tab 4 (no audio, closed)', ms: close4 - startWall['4'], audio: false },
  [sess['5']]: { label: 'tab 5 (balanced)', ms: stopAtWall['5'] - startWall['5'], audio: true },
  [sess['6']]: { label: 'tab 6 (downloads mode)', ms: stop6 - startWall['6'], audio: true },
  [sess['5crash']]: { label: 'tab 5 recovered after crash', ms: crashWall - startWall['5crash'], audio: true, recovered: true },
};

const fileReport = [];
for (const [id, exp] of Object.entries(expectations)) {
  const r = byId[id];
  const f = exported.find((e) => e.id === id);
  if (!r || !f) {
    check(`${exp.label}: file exists`, false, `record=${r?.status} file=${!!f}`);
    continue;
  }
  const p = probe(f.path);
  const v = p.streams.find((s) => s.codec_type === 'video');
  const a = p.streams.find((s) => s.codec_type === 'audio');
  const dec = decodes(f.path);
  const containerDur = Number(p.format.duration);
  const lastPkt = packetDuration(f.path);
  const expected = exp.ms / 1000;
  const row = {
    label: exp.label,
    file: f.path.replace(ROOT, '.'),
    status: r.status,
    sizeMB: +(statSync(f.path).size / 1048576).toFixed(2),
    video: v ? `${v.codec_name} ${v.width}x${v.height}` : null,
    audio: a ? a.codec_name : null,
    containerDuration: +containerDur.toFixed(2),
    lastVideoPacket: +lastPkt.toFixed(2),
    expectedApprox: +expected.toFixed(2),
    decodesCleanly: dec.ok && !dec.err.trim(),
    browser: browserPlay[id] ?? null,
  };
  fileReport.push(row);
  check(`${exp.label}: playable (ffmpeg decodes every frame)`, row.decodesCleanly, dec.err.trim().slice(0, 200));
  check(`${exp.label}: has video${exp.audio ? ' + audio' : ' only'}`, !!v && (exp.audio ? !!a : !a), `${row.video} / ${row.audio}`);
  const tol = exp.recovered ? 3.5 : 3;
  check(`${exp.label}: recorded length ≈ expected (${expected.toFixed(1)} s)`, Math.abs(lastPkt - expected) < tol, `last packet ${lastPkt.toFixed(2)} s`);
  if (!exp.recovered || Number.isFinite(containerDur))
    check(`${exp.label}: duration written into the WebM header`, Number.isFinite(containerDur) && Math.abs(containerDur - lastPkt) < 2.5, `header ${containerDur}`);
  if (browserPlay[id]) check(`${exp.label}: plays in Chrome's <video> with finite duration`, browserPlay[id].frames > 0 && Number.isFinite(browserPlay[id].duration), JSON.stringify(browserPlay[id]));
}

const names = records.filter((r) => r.location.kind === 'folder' && r.location.folderId === 'dir-A').map((r) => r.location.fileName.toLowerCase());
check('File names in a folder are unique', new Set(names).size === names.length, names.join(' | '));
check('Recording in folder B after changing the folder', byId[sess['3b']]?.location.folderId === 'dir-B');
check('Downloads mode stored an absolute path', byId[sess['6']]?.location.kind === 'download' && /MultiTab Recorder/.test(byId[sess['6']].location.path), byId[sess['6']]?.location.path);
check('Closing a recorded tab finalizes its recording', byId[sess['4']]?.status === 'completed' && /tab was closed/i.test(byId[sess['4']]?.note ?? ''), byId[sess['4']]?.note);
check('Tab 2 recording excludes the paused time', fileReport.find((r) => r.label.startsWith('tab 2'))?.lastVideoPacket < (stopAtWall['2'] - startWall['2']) / 1000 - 7);

// memory: staged bytes on disk track the produced bytes (no RAM accumulation)
const tick = samples.filter((s) => s.tag === 'tick' || s.tag === 'before-stop-1');
const lastLive = samples.find((s) => s.tag === 'before-stop-1');
if (lastLive) {
  const s1 = lastLive.live.find((x) => x.id === sess['1']);
  const onDisk = lastLive.staged[`${sess['1']}.webm`] ?? 0;
  check('Chunks are on disk while recording (staged file size ≈ bytes produced)', s1 && onDisk > 0 && Math.abs(onDisk - s1.bytes) < 2 * 1024 * 1024, `disk ${onDisk} vs produced ${s1?.bytes}`);
}
const mems = tick.map((s) => s.chromePrivateMb).filter((x) => x);
if (mems.length >= 3) {
  const staged = tick.map((s) => Object.values(s.staged).reduce((a, b) => a + b, 0) / 1048576);
  const memGrowth = mems.at(-1) - mems[0];
  const dataGrowth = staged.at(-1) - staged[0];
  check('Browser memory does not grow with recording size', memGrowth < Math.max(150, dataGrowth * 0.5), `memory +${memGrowth} MB while ${dataGrowth.toFixed(0)} MB were recorded`);
}

writeFileSync(join(OUT, 'report.json'), JSON.stringify({ extensionId: EXT_ID, longMs: LONG_MS, results, files: fileReport, memory: samples }, null, 2));
console.log('\nFILES');
console.table(fileReport.map(({ browser, file, ...r }) => r));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('FAILED:\n' + failed.map((f) => ` - ${f.name}: ${f.detail}`).join('\n'));
  process.exit(1);
}

async function waitFor(fn, timeout, what) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn().catch(() => false)) return true;
    await sleep(500);
  }
  throw new Error(`Timed out waiting for: ${what}`);
}
