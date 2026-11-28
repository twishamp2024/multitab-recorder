import './popup.css';
import { listen, request, RecorderError } from '../messaging/message-handler';
import { QUALITY_PRESETS } from '../shared/constants';
import { $, faviconImg, h, icon, icons, toast } from '../shared/dom';
import type { ApiError, QualityPreset, RecordingRecord, SessionSnapshot, Settings, StorageStatus, TabInfo } from '../shared/types';
import { domainOf, formatBytes, formatDuration, isRestrictedUrl } from '../shared/utilities';
import { getCurrentFolder, getFolder, queryFolderPermission, requestFolderPermission } from '../storage/filesystem';
import { prepareSave } from '../storage/library-actions';
import { listRecords } from '../storage/recording-library';
import { getSettings, updateSettings } from '../storage/settings';
import { computeStorageStatus } from '../storage/storage-status';

interface State {
  tabs: TabInfo[];
  sessions: SessionSnapshot[];
  invoked: Set<number>;
  settings: Settings | null;
  storage: StorageStatus | null;
  records: RecordingRecord[];
  selected: Set<number>;
  tabErrors: Map<number, ApiError>;
  busy: Set<string>;
  filter: string;
  activeTabId?: number;
}

const state: State = {
  tabs: [],
  sessions: [],
  invoked: new Set(),
  settings: null,
  storage: null,
  records: [],
  selected: new Set(),
  tabErrors: new Map(),
  busy: new Set(),
  filter: '',
};

const LIVE: SessionSnapshot['status'][] = ['starting', 'recording', 'paused', 'stopping', 'finalizing'];
const PENDING_START_KEY = 'pendingStart';

// ---------------------------------------------------------------------------
// data loading
// ---------------------------------------------------------------------------

function toTabInfo(t: chrome.tabs.Tab): TabInfo | null {
  if (t.id === undefined || t.id === chrome.tabs.TAB_ID_NONE) return null;
  return {
    id: t.id,
    windowId: t.windowId,
    title: t.title || t.url || 'Untitled',
    url: t.url || t.pendingUrl || '',
    favIconUrl: t.favIconUrl,
    active: t.active,
    audible: !!t.audible,
  };
}

async function loadTabs(): Promise<void> {
  const all = await chrome.tabs.query({});
  const own = chrome.runtime.getURL('');
  state.tabs = all
    .map(toTabInfo)
    .filter((t): t is TabInfo => !!t && !t.url.startsWith(own));
  // chrome.tabs.query already returns tabs grouped by window in strip order.
  for (const id of state.selected) if (!state.tabs.some((t) => t.id === id)) state.selected.delete(id);
}

async function loadStorage(): Promise<void> {
  state.settings = await getSettings();
  state.storage = await computeStorageStatus(state.settings);
}

async function loadRecords(): Promise<void> {
  state.records = await listRecords();
}

async function loadOverview(): Promise<void> {
  const ov = await request('sw', 'sw/get-overview', { activeTabId: state.activeTabId });
  state.sessions = ov.sessions;
  state.invoked = new Set(ov.invokedTabIds);
}

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------

/**
 * Called synchronously from click handlers: while we still have the user's
 * gesture, make sure Chrome lets us write into the recording folder so the
 * file can be saved without a later prompt.
 */
async function ensureFolderAccess(target?: { storageMode: 'folder' | 'downloads'; folderId: string | null }): Promise<void> {
  const settings = state.settings ?? (await getSettings());
  const mode = target?.storageMode ?? settings.storageMode;
  if (mode !== 'folder') return;
  // The folder this particular recording will be written to (it may differ
  // from the current setting if the folder was changed meanwhile).
  const folder = (target?.folderId ? await getFolder(target.folderId) : undefined) ?? (await getCurrentFolder());
  if (!folder) return;
  if ((await queryFolderPermission(folder.handle)) === 'granted') return;
  const result = await requestFolderPermission(folder.handle);
  if (result !== 'granted') toast(`No write access to "${folder.name}" yet – recordings will wait until you allow it.`, 'error', 6000);
}

async function startTab(tabId: number, opts: { quiet?: boolean } = {}): Promise<boolean> {
  const key = `tab-${tabId}`;
  if (state.busy.has(key)) return false; // double click
  state.busy.add(key);
  state.tabErrors.delete(tabId);
  render();
  try {
    const snap = await request('sw', 'sw/start', { tabId });
    upsertSession(snap);
    state.selected.delete(tabId);
    if (!opts.quiet) toast(`Recording “${snap.tabTitle}”`, 'success');
    return true;
  } catch (err) {
    const e = err instanceof RecorderError ? err.toApiError() : { code: 'UNKNOWN' as const, message: String(err) };
    state.tabErrors.set(tabId, e);
    if (e.code === 'NOT_INVOKED') state.invoked.delete(tabId);
    return false;
  } finally {
    state.busy.delete(key);
    render();
  }
}

async function sessionAction(kind: 'stop' | 'pause' | 'resume', s: SessionSnapshot): Promise<void> {
  const key = `s-${s.id}`;
  if (state.busy.has(key)) return;
  state.busy.add(key);
  render();
  try {
    if (kind === 'stop') {
      const rec = state.records.find((r) => r.id === s.id);
      await ensureFolderAccess(rec ? { storageMode: rec.targetStorageMode, folderId: rec.targetFolderId ?? null } : undefined);
    }
    const snap = await request('sw', `sw/${kind}`, { sessionId: s.id });
    upsertSession(snap);
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 'error');
  } finally {
    state.busy.delete(key);
    render();
  }
}

function upsertSession(snap: SessionSnapshot): void {
  const i = state.sessions.findIndex((s) => s.id === snap.id);
  if (i >= 0) state.sessions[i] = snap;
  else state.sessions.push(snap);
}

async function goToTab(tab: TabInfo): Promise<void> {
  // Remember the intent: when the popup is opened on that tab (which grants
  // capture permission), recording starts automatically.
  await chrome.storage.session.set({ [PENDING_START_KEY]: { tabId: tab.id, at: Date.now() } });
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  window.close();
}

async function saveWaitingRecordings(records: RecordingRecord[]): Promise<void> {
  let saved = 0;
  for (const r of records) {
    try {
      const dest = await prepareSave(r); // confirms access to that recording's folder
      const res = await request('sw', 'sw/recover', { recordId: r.id, ...dest });
      if (res.status === 'completed') saved++;
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    }
  }
  await loadRecords();
  render();
  if (saved) toast(`Saved ${saved} recording${saved > 1 ? 's' : ''}`, 'success');
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

function liveMs(s: SessionSnapshot): number {
  return s.activeMs + (s.status === 'recording' ? Math.max(0, Date.now() - s.snapshotAt) : 0);
}

function statusPill(status: SessionSnapshot['status']): HTMLElement {
  const map: Record<SessionSnapshot['status'], [string, string]> = {
    starting: ['pill-accent', 'Starting'],
    recording: ['pill-rec', 'Recording'],
    paused: ['pill-pause', 'Paused'],
    stopping: ['pill-accent', 'Stopping'],
    finalizing: ['pill-accent', 'Saving…'],
    completed: ['pill-ok', 'Saved'],
    failed: ['pill-warn', 'Failed'],
  };
  const [cls, label] = map[status];
  return h('span', { class: `pill ${cls}` }, h('span', { class: 'dot' }), label);
}

function renderStats(): void {
  $('#stat-active').textContent = String(state.sessions.filter((s) => s.status === 'recording').length);
  $('#stat-paused').textContent = String(state.sessions.filter((s) => s.status === 'paused').length);
  const ids = new Set(state.records.map((r) => r.id));
  state.sessions.forEach((s) => ids.add(s.id));
  $('#stat-total').textContent = String(ids.size);
}

function renderStorage(): void {
  const el = $('#storage');
  el.replaceChildren();
  const st = state.storage;
  if (!st) return;
  const path = st.mode === 'folder' ? (st.displayPath ?? 'No folder selected') : st.displayPath!;
  let meta: string;
  if (st.mode === 'folder' && !st.folderName) meta = 'Choose a folder to save recordings directly to disk';
  else if (st.mode === 'folder' && st.folderPermission !== 'granted') meta = 'Access will be confirmed when you start or stop a recording';
  else if (st.mode === 'folder') meta = 'Saving directly to this folder';
  else meta = 'Saving through Chrome downloads';
  if (st.availableBytes !== undefined) meta += ` · ${formatBytes(st.availableBytes)} free for recording`;
  el.append(
    h('span', { class: 'folder-icon' }, icon('folder')),
    h(
      'div',
      { class: 'storage-text' },
      h('div', { class: 'storage-path truncate', title: path }, path),
      h('div', { class: 'storage-meta truncate', title: meta }, meta),
    ),
    h('button', { class: 'btn btn-sm', onclick: () => openOptions('settings') }, st.mode === 'folder' && st.folderName ? 'Change folder' : 'Choose folder'),
  );
}

function renderQuick(): void {
  const q = $('#quality');
  q.replaceChildren();
  const s = state.settings;
  if (!s) return;
  (Object.keys(QUALITY_PRESETS) as QualityPreset[]).forEach((key) => {
    q.append(
      h(
        'button',
        {
          'aria-pressed': String(s.quality === key),
          title: QUALITY_PRESETS[key].description,
          onclick: async () => {
            state.settings = await updateSettings({ quality: key });
            renderQuick();
          },
        },
        QUALITY_PRESETS[key].label,
      ),
    );
  });
  ($('#opt-audio') as HTMLInputElement).checked = s.captureTabAudio;
  ($('#opt-mic') as HTMLInputElement).checked = s.captureMicrophone;
}

function renderNotices(): void {
  const el = $('#notices');
  el.replaceChildren();
  const waiting = state.records.filter((r) => (r.status === 'pending-save' || r.status === 'interrupted') && r.stagingName);
  if (waiting.length) {
    el.append(
      h(
        'div',
        { class: 'notice notice-warn' },
        icon('warn'),
        h(
          'div',
          { style: 'flex:1' },
          `${waiting.length} recording${waiting.length > 1 ? 's are' : ' is'} waiting to be saved.`,
        ),
        h('button', { class: 'btn btn-sm', onclick: () => void saveWaitingRecordings(waiting) }, 'Save now'),
      ),
    );
  }
  if (state.storage?.lowSpace) {
    el.append(h('div', { class: 'notice notice-warn' }, icon('warn'), h('div', null, `Low disk space: ${formatBytes(state.storage.availableBytes ?? 0)} left.`)));
  }
}

function renderActive(): void {
  const list = $('#active-list');
  const sessions = state.sessions.slice().sort((a, b) => a.startedAt - b.startedAt);
  ($('#stop-all') as HTMLButtonElement).hidden = sessions.filter((s) => s.status === 'recording' || s.status === 'paused').length < 2;
  $('#active-block').hidden = sessions.length === 0;
  list.replaceChildren(
    ...sessions.map((s) => {
      const busy = state.busy.has(`s-${s.id}`);
      const controls = h('div', { class: 'controls' });
      if (s.status === 'recording') {
        controls.append(
          h('button', { class: 'btn btn-sm', disabled: busy, onclick: () => void sessionAction('pause', s), title: 'Pause' }, icon('pause'), 'Pause'),
          h('button', { class: 'btn btn-sm btn-danger', disabled: busy, onclick: () => void sessionAction('stop', s), title: 'Stop and save' }, icon('stop'), 'Stop'),
        );
      } else if (s.status === 'paused') {
        controls.append(
          h('button', { class: 'btn btn-sm', disabled: busy, onclick: () => void sessionAction('resume', s), title: 'Resume' }, icon('play'), 'Resume'),
          h('button', { class: 'btn btn-sm btn-danger', disabled: busy, onclick: () => void sessionAction('stop', s), title: 'Stop and save' }, icon('stop'), 'Stop'),
        );
      }
      const res = s.width && s.height ? `${s.width}×${s.height}` : '';
      const card = h(
        'div',
        { class: `rec-card is-${s.status}`, dataset: { session: s.id } },
        faviconImg(s.favIconUrl),
        h('div', { class: 'title truncate', title: s.tabTitle }, s.tabTitle),
        statusPill(s.status),
        h(
          'div',
          { class: 'meta' },
          h('span', { class: 'timer', dataset: { timer: s.id } }, formatDuration(liveMs(s))),
          h('span', { class: 'mono' }, formatBytes(s.bytesWritten)),
          res && h('span', null, res),
          s.hasAudio && h('span', { class: 'icon', title: 'Tab audio', html: icons.speaker }),
          s.hasMicrophone && h('span', { class: 'icon', title: 'Microphone', html: icons.mic }),
          h('span', { style: 'flex:1' }),
          controls,
        ),
      );
      const msg = s.error ?? s.warning;
      if (msg) card.append(h('div', { class: `msg notice ${s.error ? 'notice-error' : 'notice-warn'}` }, icon('warn'), h('div', null, msg)));
      return card;
    }),
  );
}

function tabStatus(tab: TabInfo): { label: string; cls: string } | null {
  const s = state.sessions.find((x) => x.tabId === tab.id && LIVE.includes(x.status));
  if (s) {
    if (s.status === 'paused') return { label: 'Paused', cls: 'pill-pause' };
    if (s.status === 'recording') return { label: 'Recording', cls: 'pill-rec' };
    return { label: 'Saving', cls: 'pill-accent' };
  }
  if (isRestrictedUrl(tab.url)) return { label: 'Protected', cls: 'pill-muted' };
  if (state.invoked.has(tab.id)) return { label: 'Ready', cls: 'pill-ok' };
  return null;
}

function renderTabs(): void {
  const list = $('#tab-list');
  const f = state.filter.toLowerCase();
  const tabs = state.tabs.filter((t) => !f || t.title.toLowerCase().includes(f) || t.url.toLowerCase().includes(f));
  $('#tab-count').textContent = `(${state.tabs.length})`;
  if (!tabs.length) {
    list.replaceChildren(h('div', { class: 'empty' }, f ? 'No tabs match the filter.' : 'No tabs open.'));
    return;
  }
  list.replaceChildren(
    ...tabs.map((tab) => {
      const session = state.sessions.find((x) => x.tabId === tab.id && LIVE.includes(x.status));
      const restricted = isRestrictedUrl(tab.url);
      const busy = state.busy.has(`tab-${tab.id}`);
      const status = tabStatus(tab);
      const err = state.tabErrors.get(tab.id);
      const actions = h('div', { class: 'tab-actions' });
      if (status) actions.append(h('span', { class: `pill ${status.cls}` }, status.label === 'Recording' ? h('span', { class: 'dot' }) : null, status.label));
      if (session?.status === 'recording') {
        actions.append(
          h('button', { class: 'icon-btn', title: 'Pause', 'aria-label': 'Pause', onclick: () => void sessionAction('pause', session) }, icon('pause')),
          h('button', { class: 'icon-btn', title: 'Stop', 'aria-label': 'Stop', onclick: () => void sessionAction('stop', session) }, icon('stop')),
        );
      } else if (session?.status === 'paused') {
        actions.append(
          h('button', { class: 'icon-btn', title: 'Resume', 'aria-label': 'Resume', onclick: () => void sessionAction('resume', session) }, icon('play')),
          h('button', { class: 'icon-btn', title: 'Stop', 'aria-label': 'Stop', onclick: () => void sessionAction('stop', session) }, icon('stop')),
        );
      } else if (!session && !restricted) {
        actions.append(
          h(
            'button',
            {
              class: 'btn btn-sm btn-rec',
              disabled: busy,
              title: 'Start recording this tab',
              onclick: async () => {
                await ensureFolderAccess();
                await startTab(tab.id);
              },
            },
            icon('record'),
            busy ? 'Starting…' : 'Record',
          ),
        );
      }
      const checkbox = h('input', {
        type: 'checkbox',
        'aria-label': `Select ${tab.title}`,
        disabled: restricted || !!session,
        checked: state.selected.has(tab.id),
        onchange: (e: Event) => {
          if ((e.target as HTMLInputElement).checked) state.selected.add(tab.id);
          else state.selected.delete(tab.id);
          renderFooter();
        },
      });
      const row = h(
        'div',
        { class: `tab-row${restricted ? ' disabled' : ''}${tab.id === state.activeTabId ? ' is-active-tab' : ''}`, role: 'listitem', dataset: { tabId: String(tab.id) } },
        checkbox,
        faviconImg(tab.favIconUrl),
        h(
          'div',
          { class: 'tab-text' },
          h('div', { class: 'tab-title truncate', title: tab.title }, tab.title),
          h('div', { class: 'tab-domain truncate' }, domainOf(tab.url) || tab.url, tab.audible ? h('span', { class: 'icon', title: 'Playing audio', html: icons.speaker }) : null),
        ),
        actions,
      );
      if (err) {
        const hint = h('div', { class: 'tab-hint notice notice-warn' }, icon('warn'), h('div', { style: 'flex:1' }, err.message));
        if (err.code === 'NOT_INVOKED') {
          hint.append(h('button', { class: 'btn btn-sm', onclick: () => void goToTab(tab) }, icon('goto'), 'Go to tab'));
        }
        row.append(hint);
      }
      return row;
    }),
  );
}

function renderFooter(): void {
  const footer = $('#footer');
  const n = Array.from(state.selected).filter((id) => state.tabs.some((t) => t.id === id)).length;
  footer.hidden = n === 0;
  $('#selected-count').textContent = `${n} tab${n === 1 ? '' : 's'} selected`;
  const btn = $('#record-selected') as HTMLButtonElement;
  btn.replaceChildren(icon('record'), `Record ${n} tab${n === 1 ? '' : 's'}`);
}

function render(): void {
  renderStats();
  renderStorage();
  renderQuick();
  renderNotices();
  renderActive();
  renderTabs();
  renderFooter();
  const live = state.sessions.filter((s) => s.status === 'recording' || s.status === 'paused').length;
  $('#brand-sub').textContent = live ? `${live} session${live > 1 ? 's' : ''} running in the background` : 'Record tabs independently';
}

function tick(): void {
  for (const s of state.sessions) {
    const el = document.querySelector<HTMLElement>(`[data-timer="${CSS.escape(s.id)}"]`);
    if (el) el.textContent = formatDuration(liveMs(s));
  }
}

function openOptions(section: 'library' | 'settings'): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL(`options/options.html#${section}`) });
  window.close();
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

function debounce(fn: () => void, ms: number): () => void {
  let t: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (t) clearTimeout(t);
    t = setTimeout(fn, ms);
  };
}

async function main(): Promise<void> {
  $('#logo').innerHTML = icons.logo;
  $('#open-settings').append(icon('settings'));
  $('#open-library').append(icon('library'));
  $('#open-settings').addEventListener('click', () => openOptions('settings'));
  $('#open-library').addEventListener('click', () => openOptions('library'));
  $('#tab-search').addEventListener('input', (e) => {
    state.filter = (e.target as HTMLInputElement).value;
    renderTabs();
  });
  $('#stop-all').addEventListener('click', async () => {
    await ensureFolderAccess();
    await request('sw', 'sw/stop-all', {}).catch((err) => toast(String(err), 'error'));
  });
  $('#clear-selection').addEventListener('click', () => {
    state.selected.clear();
    render();
  });
  let recordingSelected = false;
  $('#record-selected').addEventListener('click', async () => {
    if (recordingSelected) return;
    recordingSelected = true;
    try {
      await recordSelected();
    } finally {
      recordingSelected = false;
    }
  });
  async function recordSelected(): Promise<void> {
    await ensureFolderAccess();
    // Only tabs that still exist, are capturable and are not recording already.
    const ids = Array.from(state.selected).filter((id) => {
      const tab = state.tabs.find((t) => t.id === id);
      return tab && !isRestrictedUrl(tab.url) && !state.sessions.some((s) => s.tabId === id && LIVE.includes(s.status));
    });
    let ok = 0;
    for (const id of ids) if (await startTab(id, { quiet: true })) ok++;
    const failed = ids.length - ok;
    toast(failed ? `Started ${ok}, ${failed} need attention` : `Started ${ok} recording${ok === 1 ? '' : 's'}`, failed ? 'error' : 'success');
  }
  $('#opt-audio').addEventListener('change', async (e) => {
    state.settings = await updateSettings({ captureTabAudio: (e.target as HTMLInputElement).checked });
  });
  $('#opt-mic').addEventListener('change', async (e) => {
    const on = (e.target as HTMLInputElement).checked;
    if (on) {
      const perm = await navigator.permissions.query({ name: 'microphone' as PermissionName }).catch(() => null);
      if (perm?.state !== 'granted') {
        // Permission prompts are unreliable inside popups; grant it on the settings page.
        await updateSettings({ captureMicrophone: true });
        openOptions('settings');
        return;
      }
    }
    state.settings = await updateSettings({ captureMicrophone: on });
  });

  listen('ui', {
    'ui/sessions': ({ sessions }) => {
      state.sessions = sessions;
      render();
    },
    'ui/library-changed': async () => {
      await loadRecords();
      render();
    },
    'ui/invoked-tabs': ({ tabIds }) => {
      state.invoked = new Set(tabIds);
      renderTabs();
    },
  });

  const refreshTabs = debounce(() => void loadTabs().then(render), 150);
  chrome.tabs.onCreated.addListener(refreshTabs);
  chrome.tabs.onRemoved.addListener(refreshTabs);
  chrome.tabs.onUpdated.addListener(refreshTabs);
  chrome.tabs.onActivated.addListener(refreshTabs);

  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  state.activeTabId = active?.id;

  await Promise.all([loadTabs(), loadStorage(), loadRecords()]);
  try {
    await loadOverview();
  } catch (err) {
    toast(`Background service unavailable: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
  render();
  setInterval(tick, 500);

  // Auto-start a recording the user asked for from another tab ("Go to tab").
  const pending = (await chrome.storage.session.get(PENDING_START_KEY))[PENDING_START_KEY] as { tabId: number; at: number } | undefined;
  if (pending) {
    await chrome.storage.session.remove(PENDING_START_KEY);
    if (pending.tabId === state.activeTabId && Date.now() - pending.at < 5 * 60_000 && !state.sessions.some((s) => s.tabId === pending.tabId && LIVE.includes(s.status))) {
      await startTab(pending.tabId);
    }
  }
}

void main();
