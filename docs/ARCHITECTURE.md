# MultiTab Recorder – Architecture

This document records the Chrome platform constraints we verified (against
developer.chrome.com and the Chromium source) and the architecture built on
top of them.

## 1. Verified platform constraints

| # | Question | Finding | Consequence |
|---|----------|---------|-------------|
| 1 | `chrome.tabCapture.getMediaStreamId({targetTabId})` | Works from the service worker (Chrome 116+). `TabCaptureGetMediaStreamIdFunction::Run` requires the per-tab grant `kTabCaptureForTab`, otherwise it fails with *"Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured."* The grant is added by `ActiveTabPermissionGranter::GrantIfRequested` on **toolbar click, keyboard command, context-menu click** for the tab that is active at that moment. It is revoked on cross-origin navigation or tab close (same-origin navigations keep it). | A recording can only be *started* on a tab the user has invoked the extension on. Once running, the capture is bound to that tab and follows it across navigations. We track invoked tabs ("Ready" badge), map the error to `NOT_INVOKED`, and offer "Go to tab" + auto-start when the popup is opened there. The `Alt+Shift+R` command starts recording the current tab directly. |
| 2 | Consuming the stream id | `getUserMedia({video:{mandatory:{chromeMediaSource:'tab', chromeMediaSourceId}}, audio:…})` in the offscreen document. The id is single-use and expires within seconds. | The SW requests the id and immediately forwards it; the offscreen engine consumes it with exactly one `getUserMedia` call. |
| 3 | Concurrent captures | No numeric limit in `TabCaptureRegistry`; one active capture per tab (*"Cannot capture a tab with an active stream."*). | Unlimited sessions by design; duplicate start on the same tab is rejected (`ALREADY_RECORDING`). |
| 4 | Tab audio | Capturing a tab's audio mutes it for the user. | Captured audio is routed back to the speakers through a shared `AudioContext` (per-session nodes). Microphone audio is only mixed into a `MediaStreamAudioDestinationNode` that feeds the recorder – never to the speakers – so there is no feedback loop. |
| 5 | Resolution / aspect ratio | Blink selects `ANY_WITHIN_LIMIT` when min and max have different aspect ratios (follows the tab, no letterboxing, scaled to fit max); `FIXED_RESOLUTION` (letterboxed) when min == max. | We pass `minWidth/minHeight = 2` and the preset's max size, which preserves the tab's own aspect ratio. |
| 6 | Multiple `MediaRecorder`s | Independent per stream; Chrome removes paused time from timestamps (`muxer_timestamp_adapter.cc`). WebM produced with a timeslice has **no Duration and no Cues**. | One recorder per session. We write the duration into the header at finalisation (see §4). Cues are not added (documented; `ffmpeg -c copy` adds them). |
| 7 | Service-worker lifecycle | Terminated after 30 s idle; events and extension API calls reset the timer. | The SW holds no essential state. All sessions live in the offscreen document; SW state that matters (invoked tabs) is in `chrome.storage.session`; history in IndexedDB. |
| 8 | Offscreen documents | One per extension; only `chrome.runtime` is available; `USER_MEDIA` documents are not auto-closed; can spawn workers; cannot show permission prompts. | Reasons: `USER_MEDIA`, `BLOBS`, `WORKERS`. Downloads are performed by the SW with a blob URL created in the offscreen document. Microphone permission is granted on the options page. |
| 9 | File System Access in extensions | `showDirectoryPicker()` needs transient activation in a visible page; handles are structured-cloneable into IndexedDB and usable by every context of the origin; `requestPermission()` needs activation, `queryPermission()` does not; grants may lapse (tab-scoped, restart) unless the user chose "Allow on every visit". Absolute OS paths are never exposed. | Folder picked on the options page, handle persisted in IndexedDB (`folders` store). Background contexts only *query* permission; the popup re-confirms permission inside the Record/Stop click. If a recording ends while access is not granted it becomes **"waiting to be saved"** (bytes kept) until the user clicks Save. A user-typed "display path" is stored for display and *Copy path*. |
| 10 | Writing big files | `createWritable()` spools to a sibling `.crswap` file on disk (not RAM) but only commits on `close()`; if the document dies first the swap file is **deleted**. OPFS `createSyncAccessHandle()` (dedicated workers only) writes in place and `flush()` persists. | Default **crash-safe** mode streams chunks into OPFS via a sync access handle (flushed every ≤3 s), then streams the finished file into the destination. **Direct** mode (optional) streams straight into the destination via `createWritable()` – no second copy, but not recoverable after a crash. |
| 11 | chrome.downloads | Accepts a relative `filename` with sub-folders, `conflictAction: 'uniquify'`, `show()`, `open()` (needs `downloads.open` + user gesture), `removeFile()`. | Fallback / alternative storage mode; enables *Show in folder* and absolute paths. |

## 2. Components

```
┌──────────────┐  sw/start(tabId)   ┌─────────────────────────┐ offscreen/start(streamId,…) ┌────────────────────────────────────┐
│ Popup /      │ ─────────────────▶ │ Service worker           │ ──────────────────────────▶ │ Offscreen document                  │
│ Options /    │ ◀───── ui/* ────── │  • tabCapture stream ids │ ◀── sw/session-event ────── │  SessionManager                     │
│ Player       │   broadcasts       │  • offscreen lifecycle   │ ◀── sw/download ─────────── │   ├─ RecordingSession (tab A)       │
└──────┬───────┘                    │  • notifications, badge  │                             │   │   MediaStream → MediaRecorder   │
       │ IndexedDB (settings,       │  • commands, tab events  │                             │   │   → SerialQueue → ChunkSink     │
       │ folder handles, library)   │  • startup reconcile     │                             │   ├─ RecordingSession (tab B) …     │
       ▼                            └─────────────────────────┘                             │   └─ shared AudioContext (playback) │
  user-picked folder ◀──────────── finalize (stream copy + duration patch) ◀────────────── │  OPFS writer worker (sync handles)  │
  or Chrome Downloads                                                                        └────────────────────────────────────┘
```

* **`src/background/service-worker.ts`** – coordinator. Never uses "the active
  tab" for an existing recording; every operation carries a tab id or session id.
* **`src/offscreen/recording-engine.ts`** – wires the `SessionManager` to real
  APIs, finalisation, startup `reconcile()` and `recoverRecord()`.
* **`src/recording/session-manager.ts`** – the concurrent engine. Each
  `RecordingSession` owns: tab id, recording id, `MediaStream`, `MediaRecorder`,
  status, start time, active duration (pause-aware), config, file name,
  destination, sink, serial write queue, timers and error/warning state.
  All dependencies are injected, so it is unit-tested without a browser.
* **`src/recording/chunk-sink.ts`** + **`src/offscreen/opfs-writer.worker.ts`** –
  `StagedSink` (OPFS, in place, flushed) and `DirectSink` (`createWritable`).
* **`src/storage/*`** – IndexedDB wrapper, settings, library, folder handles &
  permissions, finalisation, WebM duration patcher, downloads, library actions.
* **`src/messaging/*`** – typed request/response envelope over
  `chrome.runtime.sendMessage` with target filtering and error codes.

## 3. Session lifecycle

```
starting ──▶ recording ⇄ paused ──▶ stopping ──▶ finalizing ──▶ completed
    │            │           │          │             └──────▶ pending-save (folder access) / interrupted (write failed, bytes kept)
    └─(capture fails: session removed, nothing persisted)
                 └── recorder error / disk error ──▶ failed (partial data finalised if any bytes exist)
```

* Stop: `recorder.stop()` → wait for the final `dataavailable` + `stop` →
  drain the write queue → release tracks/audio nodes → close the sink →
  finalise → only then is the record marked `completed` and the
  "Recording saved" notification sent.
* Tab closed / capture revoked: the video track's `ended` event stops just that
  session.
* Failures never propagate to other sessions: each session has its own queue,
  recorder and sink, and errors are caught per session.

## 4. Files

* Staging: `OPFS:/staging/<recordingId>.webm`, written in place, flushed every
  5 chunks / 3 s.
* Finalisation streams `File.stream()` into the destination
  (`FileSystemWritableFileStream`, committed on close) – never loading the
  recording into memory – and deletes the staging file only after success.
* The first ≤64 KiB are rewritten to insert `Info/Duration` (the Segment of a
  live WebM has unknown size, so inserting bytes is safe; if a SeekHead were
  present the patch is skipped). For recovered files the duration is derived
  from the timestamp of the last complete block in the file.
* Names: `{title}_{YYYY-MM-DD}_{HH-mm-ss}.webm` (template configurable),
  sanitised for Windows/macOS/Linux, uniquified against the folder, the library
  and names reserved by concurrent sessions.

## 5. Recovery

* Records persist duration/size every 5 s while recording.
* On browser start (`runtime.onStartup`), when the popup finds the engine gone,
  or when the offscreen document boots: in-progress records without a live
  session become `interrupted` (staged) or `failed` (direct); orphaned staging
  files without metadata are adopted; stale metadata is cleaned up.
* Interrupted recordings are recovered automatically (setting) or with
  *Recover & save*, producing `<name>_recovered.webm`.

## 6. Permissions

| Permission | Why |
|---|---|
| `tabCapture` | Capture the chosen tabs. |
| `offscreen` | Host recordings outside the popup. |
| `tabs` | Titles, URLs and favicons for the tab list and file names. |
| `storage` | `chrome.storage.session` for invoked-tab tracking. |
| `unlimitedStorage` | OPFS staging of long recordings without quota errors. |
| `downloads`, `downloads.open` | Downloads storage mode, *Show in folder*, *Open*. |
| `notifications` | Started / paused / resumed / saved / failed notifications. |

No host permissions; no network access; nothing is uploaded.
