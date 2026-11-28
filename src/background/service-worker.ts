/**
 * Service worker: the coordinator.
 *
 *  - obtains tab-capture stream ids (chrome.tabCapture.getMediaStreamId with an
 *    explicit targetTabId – never "whatever tab is active")
 *  - owns the offscreen document that hosts every recording
 *  - routes UI commands, shows notifications, maintains the toolbar badge
 *  - performs chrome.downloads on behalf of the offscreen document
 *  - reconciles state after Chrome restarts / unexpected shutdowns
 *
 * It keeps no essential in-memory state: Chrome may terminate it at any time
 * (30 s idle) without affecting running recordings, which live in the
 * offscreen document.
 */
import { listen, request, notify, RecorderError } from '../messaging/message-handler';
import type { Overview } from '../messaging/messages';
import { buildRecordingConfig, fileExtensionFor } from '../recording/media-recorder';
import { downloadStatus, startDownload } from '../storage/downloads';
import { ACTIVE_STATUSES, listRecords, markStaleAsInterrupted } from '../storage/recording-library';
import { getSettings } from '../storage/settings';
import { APP_NAME } from '../shared/constants';
import { buildRecordingFileName } from '../shared/filename';
import type { SessionEvent, SessionSnapshot, TabInfo } from '../shared/types';
import { classifyCaptureError, errorMessage, formatDuration, isRestrictedUrl, uid } from '../shared/utilities';

const OFFSCREEN_PATH = 'offscreen/offscreen.html';

// ---------------------------------------------------------------------------
// Offscreen document lifecycle
// ---------------------------------------------------------------------------

let creating: Promise<void> | null = null;

async function offscreenExists(): Promise<boolean> {
  const url = chrome.runtime.getURL(OFFSCREEN_PATH);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [url],
  });
  return contexts.length > 0;
}

async function ensureOffscreen(): Promise<void> {
  // Another caller may be creating it right now: wait for that (and for the
  // ping below) rather than returning as soon as the document exists but its
  // message listener may not be registered yet.
  if (!creating && (await offscreenExists())) {
    try {
      if ((await request('offscreen', 'offscreen/ping', {})) === 'pong') return;
    } catch {
      /* fall through to the ready-wait loop */
    }
  } else if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: [chrome.offscreen.Reason.USER_MEDIA, chrome.offscreen.Reason.BLOBS, chrome.offscreen.Reason.WORKERS],
        justification: 'Records captured tab streams with MediaRecorder and writes them to disk while the popup is closed.',
      })
      .catch((err) => {
        // Another caller may have created it concurrently.
        if (!/single offscreen|already exists/i.test(errorMessage(err))) throw err;
      })
      .finally(() => {
        creating = null;
      });
  }
  await creating;
  // Wait until its message listener is registered.
  for (let i = 0; i < 50; i++) {
    try {
      if ((await request('offscreen', 'offscreen/ping', {})) === 'pong') return;
    } catch {
      /* not ready yet */
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new RecorderError('OFFSCREEN_UNAVAILABLE', 'The recording engine did not start.');
}

async function liveSessions(): Promise<SessionSnapshot[]> {
  if (!(await offscreenExists())) return [];
  try {
    return await request('offscreen', 'offscreen/get-sessions', {});
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Invocation tracking (tab capture is only allowed on tabs the user invoked
// the extension on: toolbar click / popup, keyboard shortcut)
// ---------------------------------------------------------------------------

interface InvokedMap {
  [tabId: string]: string; // origin at invocation time
}

async function getInvoked(): Promise<InvokedMap> {
  const { invoked } = await chrome.storage.session.get('invoked');
  return (invoked as InvokedMap | undefined) ?? {};
}

async function setInvoked(map: InvokedMap): Promise<void> {
  await chrome.storage.session.set({ invoked: map });
  notify('all', 'ui/invoked-tabs', { tabIds: Object.keys(map).map(Number) });
}

function originOf(url?: string): string {
  try {
    return url ? new URL(url).origin : '';
  } catch {
    return '';
  }
}

async function markInvoked(tabId: number): Promise<void> {
  let origin: string;
  try {
    origin = originOf((await chrome.tabs.get(tabId)).url);
  } catch {
    return; // tab gone
  }
  await withInvoked((map) => {
    map[String(tabId)] = origin;
  });
}

async function forgetInvoked(tabId: number): Promise<void> {
  await withInvoked((map) => {
    if (!(String(tabId) in map)) return false;
    delete map[String(tabId)];
  });
}

/** Serialise read-modify-write of the invoked map (concurrent events would lose updates). */
let invokedLock: Promise<unknown> = Promise.resolve();
function withInvoked(fn: (map: InvokedMap) => void | false): Promise<void> {
  const run = invokedLock.then(async () => {
    const map = await getInvoked();
    if (fn(map) !== false) await setInvoked(map);
  });
  invokedLock = run.catch(() => undefined);
  return run;
}

// ---------------------------------------------------------------------------
// Recording commands
// ---------------------------------------------------------------------------

function toTabInfo(tab: chrome.tabs.Tab): TabInfo {
  return {
    id: tab.id!,
    windowId: tab.windowId,
    title: tab.title || tab.url || 'Untitled tab',
    url: tab.url || tab.pendingUrl || '',
    favIconUrl: tab.favIconUrl,
    active: tab.active,
    audible: !!tab.audible,
  };
}

async function startRecording(tabId: number): Promise<SessionSnapshot> {
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw new RecorderError('TAB_NOT_FOUND', 'That tab no longer exists.');
  }
  if (isRestrictedUrl(tab.url || tab.pendingUrl)) {
    throw new RecorderError('RESTRICTED_PAGE', 'Chrome does not allow extensions to capture this page (browser pages, the Web Store and other extensions are protected).');
  }
  await ensureOffscreen();
  const existing = (await liveSessions()).find((s) => s.tabId === tabId && ['starting', 'recording', 'paused'].includes(s.status));
  if (existing) throw new RecorderError('ALREADY_RECORDING', 'This tab is already being recorded.');

  let streamId: string;
  try {
    // Explicit target tab: the capture is bound to this tab for its lifetime,
    // regardless of which tab is active later.
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (err) {
    const message = errorMessage(err);
    const code = classifyCaptureError(message);
    if (code === 'NOT_INVOKED') {
      await forgetInvoked(tabId);
      throw new RecorderError(
        'NOT_INVOKED',
        'Chrome only lets an extension capture a tab after you open it on that tab. Switch to the tab and click the MultiTab Recorder icon (or press Alt+Shift+Y there).',
      );
    }
    throw new RecorderError(code, message);
  }

  const settings = await getSettings();
  const config = buildRecordingConfig(settings, () => true);
  // MediaRecorder does not exist in service workers; the offscreen engine
  // resolves the preferred type against what the browser really supports.
  config.mimeType = settings.mimeType;
  const sessionId = uid('rec-');
  const info = toTabInfo(tab);
  const fileName = buildRecordingFileName({
    title: info.title,
    url: info.url,
    startedAt: Date.now(),
    id: sessionId,
    template: settings.filenameTemplate,
    extension: settings.mimeType === 'auto' ? 'webm' : fileExtensionFor(settings.mimeType),
  });
  return request('offscreen', 'offscreen/start', {
    sessionId,
    streamId,
    tab: info,
    config,
    fileName,
    folderId: settings.currentFolderId,
    downloadsSubfolder: settings.downloadsSubfolder,
  });
}

async function forward(type: 'offscreen/stop' | 'offscreen/pause' | 'offscreen/resume', sessionId: string): Promise<SessionSnapshot> {
  if (!(await offscreenExists())) throw new RecorderError('OFFSCREEN_UNAVAILABLE', 'No recording is running.');
  return request('offscreen', type, { sessionId });
}

// ---------------------------------------------------------------------------
// Badge & notifications
// ---------------------------------------------------------------------------

async function updateBadge(sessions: SessionSnapshot[]): Promise<void> {
  const recording = sessions.filter((s) => s.status === 'recording').length;
  const paused = sessions.filter((s) => s.status === 'paused').length;
  const total = recording + paused;
  await chrome.action.setBadgeText({ text: total ? String(total) : '' });
  await chrome.action.setBadgeBackgroundColor({ color: recording ? '#E5484D' : '#F5A524' });
  await chrome.action.setTitle({
    title: total ? `${APP_NAME} – ${recording} recording, ${paused} paused` : APP_NAME,
  });
}

async function notifyEvent(ev: SessionEvent): Promise<void> {
  const settings = await getSettings();
  if (!settings.notifications) return;
  const title: Record<SessionEvent['kind'], string> = {
    started: 'Recording started',
    paused: 'Recording paused',
    resumed: 'Recording resumed',
    completed: 'Recording saved',
    failed: 'Recording failed',
    warning: 'Recording needs attention',
  };
  const s = ev.session;
  const detail =
    ev.kind === 'completed'
      ? `${s.fileName} · ${formatDuration(s.activeMs)}`
      : ev.kind === 'failed' || ev.kind === 'warning'
        ? (ev.message ?? s.error ?? s.warning ?? '')
        : s.tabTitle;
  try {
    await chrome.notifications.create(`mtr-${s.id}-${ev.kind}-${Date.now()}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: title[ev.kind],
      message: `${s.tabTitle}\n${detail}`.slice(0, 300),
      priority: ev.kind === 'failed' ? 2 : 0,
      silent: ev.kind !== 'failed',
    });
  } catch {
    /* notifications may be disabled at OS level */
  }
}

// ---------------------------------------------------------------------------
// Reconciliation (Chrome restart, offscreen document lost)
// ---------------------------------------------------------------------------

async function reconcileIfEngineGone(): Promise<void> {
  if (creating || (await offscreenExists())) return;
  const changed = await markStaleAsInterrupted(() => false, 'The recording engine stopped unexpectedly (browser closed or crashed).');
  if (changed.length) notify('all', 'ui/library-changed', {});
  await updateBadge([]).catch(() => undefined); // nothing is recording any more
}

async function startupRecovery(): Promise<void> {
  await reconcileIfEngineGone();
  const records = await listRecords();
  const pending = records.some((r) => (r.status === 'interrupted' || r.status === 'pending-save') && r.stagingName);
  const settings = await getSettings();
  if (pending && settings.autoRecover) {
    // The offscreen engine reconciles and auto-recovers on boot.
    await ensureOffscreen().catch(() => undefined);
  }
  await updateBadge([]);
}

// ---------------------------------------------------------------------------
// Message routing
// ---------------------------------------------------------------------------

listen('sw', {
  'sw/get-overview': async ({ activeTabId }): Promise<Overview> => {
    // Opening the popup on a tab is an "invocation" that grants tab capture for it.
    if (activeTabId !== undefined) await markInvoked(activeTabId);
    const alive = await offscreenExists();
    if (!alive) await reconcileIfEngineGone();
    const sessions = alive ? await liveSessions() : [];
    const map = await getInvoked();
    return {
      sessions,
      storage: { mode: 'downloads', folderPermission: 'missing', lowSpace: false }, // computed by the UI (needs a window)
      invokedTabIds: Object.keys(map).map(Number),
      offscreenAlive: alive,
    };
  },
  'sw/start': ({ tabId }) => startRecording(tabId),
  'sw/stop': ({ sessionId }) => forward('offscreen/stop', sessionId),
  'sw/pause': ({ sessionId }) => forward('offscreen/pause', sessionId),
  'sw/resume': ({ sessionId }) => forward('offscreen/resume', sessionId),
  'sw/stop-all': async () => {
    const sessions = (await liveSessions()).filter((s) => s.status === 'recording' || s.status === 'paused');
    await Promise.all(sessions.map((s) => request('offscreen', 'offscreen/stop', { sessionId: s.id }).catch(() => undefined)));
    return sessions.length;
  },
  'sw/recover': async (req) => {
    await ensureOffscreen();
    return request('offscreen', 'offscreen/recover', req);
  },
  'sw/settings-changed': async () => undefined,
  'sw/download': async (req) => ({ downloadId: await startDownload(req) }),
  'sw/download-status': ({ downloadId }) => downloadStatus(downloadId),
  'sw/session-event': async (ev) => {
    await notifyEvent(ev);
  },
  'ui/sessions': async ({ sessions }) => {
    await updateBadge(sessions);
  },
});

// ---------------------------------------------------------------------------
// Browser events (registered synchronously at top level so they wake the worker)
// ---------------------------------------------------------------------------

chrome.tabs.onRemoved.addListener((tabId) => {
  void forgetInvoked(tabId);
  // The capture track also ends on its own; this is a belt-and-braces stop.
  void offscreenExists().then((alive) => {
    if (alive) void request('offscreen', 'offscreen/stop-tab', { tabId }).catch(() => undefined);
  });
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (!change.url) return;
  // Cross-origin navigation revokes the invocation grant (same-origin keeps it).
  const origin = originOf(change.url);
  void withInvoked((map) => {
    const prev = map[String(tabId)];
    if (prev === undefined || prev === origin) return false;
    delete map[String(tabId)];
  });
});

chrome.commands.onCommand.addListener((command, tab) => {
  void (async () => {
    const target = tab?.id !== undefined ? tab : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    if (!target?.id) return;
    await markInvoked(target.id); // keyboard shortcuts count as invocation
    const session = (await liveSessions()).find((s) => s.tabId === target.id && (s.status === 'recording' || s.status === 'paused'));
    try {
      if (command === 'toggle-recording') {
        if (session) await forward('offscreen/stop', session.id);
        else await startRecording(target.id);
      } else if (command === 'toggle-pause' && session) {
        await forward(session.status === 'paused' ? 'offscreen/resume' : 'offscreen/pause', session.id);
      }
    } catch (err) {
      const settings = await getSettings();
      if (settings.notifications) {
        await chrome.notifications.create({
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icons/icon128.png'),
          title: 'Could not start recording',
          message: errorMessage(err),
          priority: 2,
        });
      }
    }
  })();
});

chrome.runtime.onStartup.addListener(() => void startupRecovery());
chrome.runtime.onInstalled.addListener((details) => {
  void startupRecovery();
  if (details.reason === 'install') void chrome.runtime.openOptionsPage();
});

// Keep the active-recording count visible after a worker restart.
void liveSessions().then(updateBadge).catch(() => undefined);
void listRecords()
  .then((rs) => rs.some((r) => ACTIVE_STATUSES.includes(r.status)))
  .then(async (anyActive) => {
    if (anyActive) await reconcileIfEngineGone();
  })
  .catch(() => undefined);
