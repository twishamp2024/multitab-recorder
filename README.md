# MultiTab Recorder

A Manifest V3 Chrome extension that records **several Chrome tabs at the same
time, each into its own file**, and saves them to a folder you choose on your
computer. Recordings run in the background, independently of each other and of
which tab is active. Nothing is uploaded anywhere.

* One `MediaRecorder` per tab, with its own stream, file, timer, status and error handling
* Start / pause / resume / stop every recording independently
* Save straight into a folder you pick (e.g. `D:\MyRecordings\ChromeRecordings`) or through Chrome Downloads
* Crash-safe incremental writing to disk (flat memory use, recoverable after crashes)
* Tab audio (kept audible while recording), optional microphone mix, quality presets, codec detection
* Recording library: open, show in folder, rename, copy path, delete, recover
* Notifications, toolbar badge, keyboard shortcuts, dark UI

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the verified Chrome API
constraints and the design.

---

## Install

Requirements: Chrome 116 or newer (desktop), Node.js 20+.

```powershell
npm install
npm run build
```

Then in Chrome:

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select the **`dist`** folder of this project

The settings page opens after installation. Pin the extension (puzzle icon →
pin) so the record button is one click away.

### Development build

```powershell
npm run dev
```

`vite build --watch` rebuilds `dist/` on every change (with inline source maps,
unminified). After a rebuild, click the reload icon of the extension on
`chrome://extensions` (popup/options pages pick up changes when reopened; the
service worker and offscreen document need the reload).

### Scripts

| Command | What it does |
|---|---|
| `npm run build` | Type-check and produce the production build in `dist/` |
| `npm run dev` | Development build in watch mode |
| `npm test` | Unit tests (Vitest) |
| `npm run typecheck` | TypeScript only |
| `npm run test:e2e` | End-to-end test in real Chromium (see below) – build first |
| `npm run icons` | Regenerate the PNG icons |

---

## Using it

### Recording tabs

1. Go to the tab you want to record and click the MultiTab Recorder icon (or press **Alt+Shift+Y** to start/stop right away).
2. Press **Record** next to the tab. The popup can be closed – recording continues.
3. Repeat on other tabs. Each tab gets its own card under *Active recordings* with its own **Pause / Resume / Stop**.

**Why do I have to open the extension on each tab?** Chrome only allows an
extension to capture a tab after the user has invoked it on that tab (toolbar
click, keyboard shortcut). This is a security rule of Chrome, not of this
extension. Tabs that are ready show a green **Ready** badge. For any other tab,
pressing Record shows **Go to tab**: it switches to the tab, and when you open
the popup there the recording starts automatically. Once a recording runs,
switching tabs, navigating inside the recorded tab or closing the popup does
not affect it.

You can also tick several ready tabs and press **Record N tabs**.

### Choosing the recording folder

1. Open **Settings** (gear icon in the popup).
2. Under *Storage location* choose **Folder on my computer**.
3. Optionally type a sub-folder name (it is created if missing).
4. Click **Choose Recording Folder** and pick the folder in the native dialog.
5. Optionally enter the folder's full path (e.g. `D:\MyRecordings\ChromeRecordings`). Chrome never tells extensions the absolute path; this label is used for display and *Copy path*.

The folder is remembered (IndexedDB) and used for all future recordings. Change
it at any time – recordings already running keep their original destination.

Chrome may ask you to confirm write access again after a restart. The popup does
that automatically when you press Record or Stop. If a recording finishes while
access is not confirmed (e.g. stopped with the keyboard shortcut), nothing is
lost: it is kept and marked *Waiting to be saved* – click **Save** in the popup
or library.

Alternatively choose **Chrome Downloads**: files go to
`<Downloads>/MultiTab Recorder/` (sub-folder configurable). Change Chrome's
download location in `chrome://settings/downloads` to use another drive. In this
mode *Show in folder* works and absolute paths are known.

### Settings

| Setting | Notes |
|---|---|
| Quality | **Low** ≤720p30 ~2.5 Mbps · **Balanced** ≤1080p30 ~5 Mbps · **High** ≤4K60 ~16 Mbps. The tab's aspect ratio is preserved (no letterboxing). |
| Format / codec | Automatic (VP9+Opus → VP8+Opus → …) or any type your Chrome reports as supported. |
| Tab audio | Record the tab's sound. When on, the sound stays audible to you (Chrome would otherwise mute the captured tab). |
| Microphone | Mixed into the recording only (never played back → no echo). Grant access on the Settings page once. |
| Disk write mode | **Crash-safe** (default): chunks flushed every second into the extension's private storage, moved into your folder when you stop; interrupted recordings can be recovered. **Direct**: streamed straight into the folder – no temporary copy, but a crash loses that recording. |
| File name template | `{title}_{date}_{time}` by default → `YouTube - Machine Learning Lecture_2026-11-28_09-05-07.webm`. Tokens: `{title} {domain} {date} {time} {id}`. Invalid characters are removed; collisions get ` (2)`, ` (3)`… |
| Notifications, auto-recover, low-space warning | As named. |

### Library

*Settings → Recording library* lists every recording (survives restarts):
file name, tab title, URL, start time, duration, size, status and location,
with **Open** (built-in player for folder files, system player for downloads),
**Show in folder** (downloads), **Rename** (folder files), **Copy path**,
**Delete** (file + entry, or entry only) and **Recover & save** for interrupted
recordings.

---

## Limitations (honest list)

* **Per-tab invocation** – see above; a background tab you never opened the extension on cannot be captured until you do.
* **Protected pages** – `chrome://` pages, the Chrome Web Store and other extensions cannot be captured. DRM-protected video may record black.
* **Folder paths** – the File System Access API never reveals absolute paths, cannot open Explorer/Finder for a picked folder (no *Show in folder* there) and cannot report free space on that drive. The free space shown is what Chrome reports for the extension's own storage (used for staging).
* **Crash-safe mode needs temporary space** on the drive of your Chrome profile (the recording is copied to your folder when it stops; the copy is streamed, not loaded into memory).
* **Seeking** – Chrome's MediaRecorder writes no seek index (Cues). The duration is added on save, so players show the correct length; some players seek slowly in very long files. `ffmpeg -i in.webm -c copy out.webm` adds an index without re-encoding.
* **Rename** is only possible for files in a picked folder; downloads cannot be renamed by extensions.
* **Resources** – no artificial limit on simultaneous recordings, but each one encodes video in real time; use Low/Balanced for many tabs.
* Direct mode does not add duration metadata (the header is already written).

## Permissions

| Permission | Why |
|---|---|
| `tabCapture` | Capture the tabs you choose to record |
| `offscreen` | Keep recording in a hidden extension page when the popup is closed |
| `tabs` | Show titles, addresses and icons of open tabs; name the files |
| `storage` | Remember which tabs you opened the extension on (session storage) |
| `unlimitedStorage` | Let crash-safe staging hold long recordings |
| `downloads`, `downloads.open` | Chrome Downloads storage mode, *Show in folder*, *Open* |
| `notifications` | Recording started / paused / resumed / saved / failed |

No host permissions, no network requests, no backend.

---

## Testing

### Unit tests

```powershell
npm test
```

Covers the session manager (concurrency, independent pause/stop, failure
isolation, finalisation semantics, destinations, low-disk warning), file name
generation and sanitising, the storage layer (IndexedDB library, settings,
collision handling, rename), the messaging layer, codec selection and the WebM
duration patcher / recovery parser.

### End-to-end test in real Chromium

```powershell
npm run build
npm run test:e2e
```

Launches Chrome for Testing (installed by Puppeteer) with the built extension,
opens test pages that render animated video and play a distinct tone, and runs
the scenarios below. Tabs are invoked through `extension.triggerAction()` – the
same code path as a toolbar click – so Chrome's real capture-permission model
is exercised. Set `E2E_LONG_MS` to change the long recording (default 5 min) and
`HEADFUL=1` to watch. Files are verified with `ffprobe`/`ffmpeg` if they are on
`PATH`, and by playing them in Chrome's `<video>` element. Results:
`tests/e2e/output/report.json`.

The folder used by the E2E test is a real `FileSystemDirectoryHandle` from the
extension's private file system (the native folder picker cannot be automated);
everything after the picker – unique names, streaming copy, duration patch – is
the production code path.

| # | Scenario | Covered by |
|---|---|---|
| 1 | One tab for five minutes | E2E (tab 1) |
| 2 | Two tabs simultaneously | E2E, unit |
| 3 | Five tabs simultaneously | E2E (tabs 1–5), unit |
| 4 | Pause one while another continues | E2E (tab 2), unit |
| 5 | Stop one while others continue | E2E (tab 3), unit |
| 6 | Switch tabs during recording | E2E (continuous tab switching) |
| 7 | Close the popup while recording | E2E |
| 8 | Change folder, start new recordings | E2E (folder B), unit |
| 9 | Audio on / off | E2E (tab 4 video-only, others with Opus) |
| 10 | Files are playable | E2E: `ffmpeg` full decode + Chrome `<video>` playback for every file |
| 11 | Incremental writes, flat memory | E2E: staged bytes on disk == bytes produced; Chrome memory sampled every 30 s |
| 12 | Recovery after a failure | E2E: offscreen document killed mid-recording → detected → recovered file plays; tab closed while recording; unit: disk-full / recorder error isolation |
| – | Refusals | E2E: non-invoked tab (`NOT_INVOKED`), `chrome://` page, duplicate recording |

**Last full run** (Chrome for Testing 158, Windows 11, headless, 5-minute long
recording): 58/58 checks passed, 76/76 unit tests passed. All 8 produced files
decode completely with ffmpeg and play in Chrome. The 5-minute file is 302 s
long, the paused recording is 10 s shorter than its wall-clock time, and the
recovered file contains everything up to the simulated crash. Chrome's memory
stayed flat at about 790 MB while the long recording's staged file grew from
24 MB to 55 MB. The same suite also passes (57/57, 60-second long recording)
in the installed Google Chrome 158, run visibly:

```powershell
$env:CHROME_PATH = "C:\Program Files\Google\Chrome\Application\chrome.exe"; $env:HEADFUL = "1"; npm run test:e2e
```

### UI walkthrough

```powershell
$env:CHROME_PATH = "C:\Program Files\Google\Chrome\Application\chrome.exe"; npm run test:ui
```

Opens a visible Chrome and clicks through the extension like a user would:
the real popup (opened through the toolbar action), Record on two tabs with and
without the microphone (your computer's default input device), Pause, closing
and reopening the popup, Stop all, Settings (folder, microphone grant,
shortcuts), and the library's Rename, Delete (including Esc to cancel), Copy
path and Open in the built-in player. Screenshots are saved to
`tests/e2e/output/ui/`. Last run: 22/22 checks passed.
