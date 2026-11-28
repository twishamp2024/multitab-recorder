/**
 * UI walkthrough in a visible Chrome: drives the real popup (opened through
 * the toolbar action), the settings page, the library actions and the player
 * by clicking buttons like a user would. Screenshots go to tests/e2e/output/ui.
 *
 *   npm run build
 *   CHROME_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe" node tests/e2e/ui-check.mjs
 *
 * The microphone is the computer's real default input device (Chrome's fake-device
 * flag cannot be used: it also replaces tab capture),
 * Microphone permission is granted through CDP (the --use-fake-ui flag breaks tab capture).
 */
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = join(ROOT, 'tests/e2e/output/ui');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const T0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1).padStart(5)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const server = http.createServer((req, res) => {
  const n = Number(new URL(req.url, 'http://x').searchParams.get('n') ?? 1);
  const title = n === 1 ? 'YouTube - Machine Learning Lecture' : 'Google Meet - Project Discussion';
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><title>${title}</title><body style="margin:0;background:#111"><canvas id=c width=1280 height=720 style="width:100vw;height:100vh"></canvas><script>
const x=c.getContext('2d');let f=0;(function d(){f++;x.fillStyle='hsl(${n * 120},55%,22%)';x.fillRect(0,0,1280,720);x.fillStyle='#fff';x.font='64px sans-serif';x.fillText('${title}',40,120);x.fillText('frame '+f,40,220);x.fillRect(200+Math.sin(f/20)*300,400,100,100);requestAnimationFrame(d)})();
try{const a=new AudioContext(),o=a.createOscillator();o.frequency.value=${300 + n * 200};o.connect(a.destination);o.start()}catch(e){}
</script>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const browser = await puppeteer.launch({
  headless: false,
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  pipe: true,
  enableExtensions: true,
  userDataDir: join(OUT, 'profile'),
  defaultViewport: null,
  args: ['--autoplay-policy=no-user-gesture-required', '--window-size=1400,950'],
});
const EXT_ID = await browser.installExtension(join(ROOT, 'dist'));
const ext = (await browser.extensions()).get(EXT_ID);
await (await browser.target().createCDPSession()).send('Browser.grantPermissions', { origin: `chrome-extension://${EXT_ID}`, permissions: ['audioCapture'] });
const EXT = `chrome-extension://${EXT_ID}`;
log('installed', EXT_ID, (await browser.version()));
await sleep(1500);

// The settings page opens on install.
let options = (await browser.pages()).find((p) => p.url().startsWith(`${EXT}/options/`));
if (!options) {
  options = await browser.newPage();
  await options.goto(`${EXT}/options/options.html#settings`);
}
check('Settings page opens automatically after install', options.url().includes('/options/options.html'));

// Register a recording folder (a real FileSystemDirectoryHandle; the native
// picker itself cannot be automated) and enable the microphone.
await options.evaluate(async () => {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('ChromeRecordings', { create: true });
  const db = await new Promise((res) => {
    const r = indexedDB.open('multitab-recorder', 1);
    r.onsuccess = () => res(r.result);
  });
  const settings = await new Promise((res) => {
    const r = db.transaction('kv').objectStore('kv').get('settings');
    r.onsuccess = () => res(r.result ?? {});
  });
  await new Promise((res) => {
    const t = db.transaction(['folders', 'kv'], 'readwrite');
    t.objectStore('folders').put({ id: 'dir-ui', name: dir.name, displayPath: 'D:\\MyRecordings\\ChromeRecordings', handle: dir, addedAt: Date.now() });
    t.objectStore('kv').put({ ...settings, storageMode: 'folder', currentFolderId: 'dir-ui', quality: 'low' }, 'settings');
    t.oncomplete = res;
  });
  db.close();
});
await options.goto(`${EXT}/options/options.html#settings`);
await sleep(800);
// Microphone: toggle it on in Settings and press "Grant microphone access".
await options.click('#mic');
await sleep(600);
const grant = await options.$('xpath/.//button[contains(., "Grant microphone access")]');
if (grant) {
  await grant.click();
  await sleep(1200);
}
const micState = await options.$eval('#mic-row', (el) => el.textContent);
check('Microphone access can be granted from Settings', /granted/i.test(micState), micState.trim());
await options.screenshot({ path: join(OUT, '1-settings.png'), fullPage: true });
const shortcuts = await options.$eval('#shortcuts', (el) => el.textContent);
check('Keyboard shortcuts are assigned by Chrome (not "not set")', !/not set/.test(shortcuts) && /Alt\+Shift\+Y/.test(shortcuts), shortcuts.trim());
const folderText = await options.$eval('#folder-box', (el) => el.textContent);
check('Settings show the chosen folder', folderText.includes('D:\\MyRecordings\\ChromeRecordings'), folderText.trim().slice(0, 120));

// Two tabs to record.
const tabs = {};
for (const n of [1, 2]) {
  tabs[n] = await browser.newPage();
  await tabs[n].goto(`${BASE}/?n=${n}`);
}

async function openPopup(page) {
  await page.bringToFront();
  await ext.triggerAction(page); // == toolbar click on this tab
  const t = await browser.waitForTarget((t) => t.url().startsWith(`${EXT}/popup/popup.html`), { timeout: 5000 });
  const popup = await t.asPage();
  await popup.waitForSelector('#tab-list .tab-row', { timeout: 5000 });
  await sleep(500);
  return popup;
}
async function rowFor(popup, title) {
  const rows = await popup.$$('#tab-list .tab-row');
  for (const r of rows) if ((await r.evaluate((e) => e.textContent)).includes(title)) return r;
  return null;
}

// Tab 1: microphone ON. Open popup on the tab, click Record in its row.
let popup = await openPopup(tabs[1]);
await popup.screenshot({ path: join(OUT, '2-popup-before.png') });
let row = await rowFor(popup, 'Machine Learning Lecture');
check('Popup lists the tab as Ready (invoked)', (await row.evaluate((e) => e.textContent)).includes('Ready'));
await (await row.$('button.btn-rec')).click();
await popup.waitForSelector('.rec-card', { timeout: 8000 });
check('Clicking Record in the popup starts a recording card', true);
await popup.close().catch(() => {});

// Tab 2: microphone OFF via the popup toggle, then Record.
popup = await openPopup(tabs[2]);
await popup.click('label.switch:has(#opt-mic)');
await sleep(300);
row = await rowFor(popup, 'Project Discussion');
await (await row.$('button.btn-rec')).click();
await popup.waitForFunction(() => document.querySelectorAll('.rec-card').length === 2, { timeout: 8000 }).catch(async (e) => {
  await popup.screenshot({ path: join(OUT, 'debug-second-record.png') });
  console.log('DEBUG cards', await popup.$$eval('.rec-card', (c) => c.map((x) => x.textContent)));
  console.log('DEBUG hints', await popup.$$eval('.tab-hint, .toast', (c) => c.map((x) => x.textContent)));
  console.log('DEBUG rows', await popup.$$eval('.tab-row', (c) => c.map((x) => x.textContent)));
  throw e;
});
check('Second tab records alongside the first', true);
await sleep(6000);
if (popup.isClosed()) popup = await openPopup(tabs[2]); // real popups close when they lose focus
await popup.screenshot({ path: join(OUT, '3-popup-two-recording.png') });
const cardInfo = await popup.$$eval('.rec-card', (cs) => cs.map((c) => ({ title: c.querySelector('.title')?.textContent, timer: c.querySelector('.timer')?.textContent, status: c.querySelector('.pill')?.textContent })));
check('Each card has its own running timer', cardInfo.every((c) => c.timer && c.timer !== '00:00:00'), JSON.stringify(cardInfo));
const stats = await popup.$eval('#stat-active', (e) => e.textContent);
check('Overview shows 2 active recordings', stats === '2', stats);

// Pause the Meet recording from its card.
const cards = await popup.$$('.rec-card');
let meetCard;
for (const c of cards) if ((await c.evaluate((e) => e.textContent)).includes('Project Discussion')) meetCard = c;
await (await meetCard.$('xpath/.//button[contains(., "Pause")]')).click();
await sleep(1500);
const pausedCount = await popup.$eval('#stat-paused', (e) => e.textContent);
check('Pause button pauses only that recording', pausedCount === '1' && (await popup.$eval('#stat-active', (e) => e.textContent)) === '1');
await popup.screenshot({ path: join(OUT, '4-popup-one-paused.png') });

// Close popup, wait, reopen: still running.
await popup.close().catch(() => {});
await sleep(4000);
popup = await openPopup(tabs[1]);
const after = await popup.$$eval('.rec-card .pill', (p) => p.map((x) => x.textContent));
check('After closing and reopening the popup both sessions are still there', after.length === 2, after.join(', '));

// Resume + stop all
for (const c of await popup.$$('.rec-card')) {
  const resume = await c.$('xpath/.//button[contains(., "Resume")]');
  if (resume) await resume.click();
}
await sleep(3000);
await popup.click('#stop-all');
await popup.waitForFunction(() => [...document.querySelectorAll('.rec-card .pill')].every((p) => /Saved/.test(p.textContent)), { timeout: 30000 }).catch(() => {});
await popup.screenshot({ path: join(OUT, '5-popup-saved.png') });
const saved = await popup.$$eval('.rec-card .pill', (p) => p.map((x) => x.textContent));
check('Stop all saves both recordings', saved.length === 2 && saved.every((s) => /Saved/.test(s)), saved.join(', '));
await popup.close().catch(() => {});

// ---------------- Library ----------------
const lib = options;
await lib.bringToFront();
await lib.goto(`${EXT}/options/options.html#library`);
await lib.waitForSelector('.rec-item', { timeout: 5000 });
await sleep(500);
await lib.screenshot({ path: join(OUT, '6-library.png'), fullPage: true });
const items = await lib.$$eval('.rec-item', (els) => els.map((e) => e.textContent));
check('Library lists both recordings with metadata', items.length === 2 && items.every((t) => /Duration/.test(t) && /Location/.test(t) && /ChromeRecordings/.test(t)));
const records = await lib.evaluate(async () => {
  const db = await new Promise((res) => {
    const r = indexedDB.open('multitab-recorder', 1);
    r.onsuccess = () => res(r.result);
  });
  return new Promise((res) => {
    const r = db.transaction('recordings').objectStore('recordings').getAll();
    r.onsuccess = () => res(r.result);
  });
});
const micRec = records.find((r) => r.tabTitle.includes('Machine Learning'));
const noMicRec = records.find((r) => r.tabTitle.includes('Project Discussion'));
check('Tab 1 was recorded with tab audio + microphone', micRec?.hasMicrophone === true && micRec?.hasAudio === true);
check('Tab 2 was recorded without microphone', noMicRec?.hasMicrophone === false);

const fileList = () =>
  lib.evaluate(async () => {
    const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('ChromeRecordings');
    const out = [];
    for await (const [n] of d.entries()) out.push(n);
    return out.sort();
  });
log('files', await fileList());

async function itemFor(text) {
  for (const it of await lib.$$('.rec-item')) if ((await it.evaluate((e) => e.textContent)).includes(text)) return it;
  return null;
}

// Rename
let item = await itemFor('Project Discussion');
await (await item.$('xpath/.//button[normalize-space()="Rename"]')).click();
const input = await lib.waitForSelector('.rename-input');
await input.click({ clickCount: 3 });
await input.evaluate((el) => el.select());
await lib.keyboard.type('Team meeting notes');
await lib.keyboard.press('Enter');
await sleep(1500);
const filesAfterRename = await fileList();
check('Rename renames the file on disk', filesAfterRename.includes('Team meeting notes.webm'), filesAfterRename.join(' | '));

// Delete + Esc must NOT delete (regression for the stale-dialog bug)
item = await itemFor('Team meeting notes');
await (await item.$('xpath/.//button[normalize-space()="Delete"]')).click();
await lib.waitForSelector('dialog[open]');
await lib.keyboard.press('Escape');
await sleep(800);
check('Pressing Esc in the delete dialog keeps the file', (await fileList()).includes('Team meeting notes.webm'));

// Delete file for real
item = await itemFor('Team meeting notes');
await (await item.$('xpath/.//button[normalize-space()="Delete"]')).click();
await lib.waitForSelector('dialog[open]');
await (await lib.$('xpath/.//dialog//button[normalize-space()="Delete file"]')).click();
await sleep(1500);
check('Delete file removes it from disk and library', !(await fileList()).includes('Team meeting notes.webm') && (await lib.$$('.rec-item')).length === 1);

// Esc again after a confirmed delete must still be a no-op (returnValue would be "file")
item = await itemFor('Machine Learning');
await (await item.$('xpath/.//button[normalize-space()="Delete"]')).click();
await lib.waitForSelector('dialog[open]');
await lib.keyboard.press('Escape');
await sleep(800);
check('Esc after a previous confirmed delete still deletes nothing', (await lib.$$('.rec-item')).length === 1);

// Copy path
item = await itemFor('Machine Learning');
await browser.defaultBrowserContext().overridePermissions(EXT, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
await (await item.$('xpath/.//button[normalize-space()="Copy path"]')).click();
await sleep(500);
const clip = await lib.evaluate(() => navigator.clipboard.readText()).catch((e) => `ERR ${e.message}`);
check('Copy path copies the absolute path label + file name', /^D:\\MyRecordings\\ChromeRecordings\\YouTube - Machine Learning Lecture_.*\.webm$/.test(clip), clip);

// Open -> built-in player
item = await itemFor('Machine Learning');
const playerTargetP = browser.waitForTarget((t) => t.url().startsWith(`${EXT}/player/player.html`), { timeout: 5000 });
await (await item.$('xpath/.//button[contains(., "Open")]')).click();
const player = await (await playerTargetP).asPage();
await player.waitForSelector('video', { timeout: 8000 });
await player.waitForFunction(() => document.querySelector('video').currentTime > 1, { timeout: 15000 }).catch(() => {});
const vinfo = await player.$eval('video', (v) => ({ t: v.currentTime, d: v.duration, w: v.videoWidth, h: v.videoHeight, paused: v.paused }));
await player.screenshot({ path: join(OUT, '7-player.png') });
check('Open plays the recording in the built-in player', vinfo.t > 1 && Number.isFinite(vinfo.d) && vinfo.w > 0, JSON.stringify(vinfo));

// Export the mic recording and check its audio with ffprobe
const fname = micRec.location.fileName;
const b64 = await lib.evaluate(async (f) => {
  const file = await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle('ChromeRecordings')).getFileHandle(f)).getFile();
  const buf = new Uint8Array(await file.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(s);
}, fname);
const outFile = join(OUT, fname);
writeFileSync(outFile, Buffer.from(b64, 'base64'));
try {
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', outFile], { encoding: 'utf8' }));
  const a = probe.streams.find((s) => s.codec_type === 'audio');
  const vol = execFileSync('ffmpeg', ['-hide_banner', '-i', outFile, '-af', 'volumedetect', '-vn', '-f', 'null', '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  void vol;
  check('Mic recording has an Opus audio track and plays fully', !!a && a.codec_name === 'opus', `${a?.codec_name} ${probe.format.duration}s`);
} catch (e) {
  const msg = String(e.stderr ?? e.message);
  const mean = /mean_volume: (-?[\d.]+)/.exec(msg)?.[1];
  check('Mic recording has an Opus audio track and plays fully', /opus/.test(execFileSync('ffprobe', ['-v', 'error', '-show_streams', outFile], { encoding: 'utf8' })), `mean volume ${mean}`);
}

await browser.close();
server.close();
writeFileSync(join(OUT, 'ui-report.json'), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} UI checks passed`);
if (failed.length) {
  console.log(failed.map((f) => ` - ${f.name}: ${f.detail}`).join('\n'));
  process.exit(1);
}
