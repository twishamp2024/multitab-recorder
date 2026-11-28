import './options.css';
import { listen, request } from '../messaging/message-handler';
import { supportedMimeTypes } from '../recording/media-recorder';
import { QUALITY_PRESETS } from '../shared/constants';
import { $, faviconImg, h, icon, icons, toast } from '../shared/dom';
import { buildRecordingFileName, sanitizeFileName } from '../shared/filename';
import type { FolderRecord, QualityPreset, RecordingRecord, SessionSnapshot, Settings } from '../shared/types';
import { domainOf, errorMessage, formatBytes, formatDateTime, formatDuration } from '../shared/utilities';
import {
  getCurrentFolder,
  listFolders,
  queryFolderPermission,
  removeFolder,
  requestFolderPermission,
  saveFolder,
  setFolderDisplayPath,
} from '../storage/filesystem';
import {
  canOpen,
  canRename,
  canReveal,
  deleteRecording,
  openRecording,
  prepareSave,
  recordingPath,
  renameRecording,
  revealRecording,
} from '../storage/library-actions';
import { listRecords } from '../storage/recording-library';
import { getSettings, updateSettings } from '../storage/settings';

type Section = 'library' | 'settings' | 'help';

let settings: Settings;
let records: RecordingRecord[] = [];
let sessions: SessionSnapshot[] = [];
let renaming: string | null = null;

// ===========================================================================
// navigation
// ===========================================================================

function currentSection(): Section {
  const s = location.hash.replace('#', '') as Section;
  return ['library', 'settings', 'help'].includes(s) ? s : 'library';
}

function showSection(): void {
  const s = currentSection();
  for (const id of ['library', 'settings', 'help'] as Section[]) {
    $(`#section-${id}`).hidden = id !== s;
  }
  document.querySelectorAll<HTMLAnchorElement>('.nav a').forEach((a) => {
    if (a.dataset.section === s) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

// ===========================================================================
// library
// ===========================================================================

function statusInfo(r: RecordingRecord): { cls: string; label: string } {
  switch (r.status) {
    case 'completed':
      return r.recovered ? { cls: 'pill-ok', label: 'Recovered' } : { cls: 'pill-ok', label: 'Saved' };
    case 'recording':
      return { cls: 'pill-rec', label: 'Recording' };
    case 'paused':
      return { cls: 'pill-pause', label: 'Paused' };
    case 'finalizing':
      return { cls: 'pill-accent', label: 'Saving…' };
    case 'pending-save':
      return { cls: 'pill-warn', label: 'Waiting to be saved' };
    case 'interrupted':
      return { cls: 'pill-warn', label: 'Interrupted' };
    case 'failed':
      return { cls: 'pill-warn', label: r.location.kind !== 'none' ? 'Partially saved' : 'Failed' };
  }
}

function locationText(r: RecordingRecord): string {
  if (r.location.kind === 'folder') return recordingPath(r) ?? r.location.folderName;
  if (r.location.kind === 'download') return r.location.path || `Downloads/${r.location.fileName}`;
  if (r.stagingName) return 'Not saved yet (kept in the extension’s private storage)';
  return '—';
}

function liveDuration(r: RecordingRecord): number {
  const s = sessions.find((x) => x.id === r.id);
  if (s) return s.activeMs + (s.status === 'recording' ? Date.now() - s.snapshotAt : 0);
  return r.durationMs;
}

async function confirmDialog(title: string, body: string, actions: { label: string; value: string; cls?: string }[]): Promise<string | null> {
  const dlg = $('#dialog') as HTMLDialogElement;
  dlg.replaceChildren(
    h('h3', null, title),
    h('p', { class: 'muted' }, body),
    h(
      'div',
      { class: 'dialog-actions' },
      h('button', { class: 'btn btn-ghost', value: '', onclick: () => dlg.close('') }, 'Cancel'),
      ...actions.map((a) => h('button', { class: `btn ${a.cls ?? ''}`, onclick: () => dlg.close(a.value) }, a.label)),
    ),
  );
  // Track the clicked choice locally: dialog.returnValue survives between
  // openings, so Esc would otherwise "confirm" the previous choice.
  let chosen: string | null = null;
  dlg.querySelectorAll<HTMLButtonElement>('.dialog-actions button').forEach((b, i) => {
    b.addEventListener('click', () => (chosen = i === 0 ? null : actions[i - 1]!.value), { capture: true });
  });
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(chosen), { once: true });
  });
}

async function runAction(fn: () => Promise<unknown>, success?: string): Promise<void> {
  try {
    await fn();
    if (success) toast(success, 'success');
  } catch (err) {
    toast(errorMessage(err), 'error', 6000);
  } finally {
    await refreshLibrary();
  }
}

async function saveNow(r: RecordingRecord): Promise<void> {
  await runAction(async () => {
    const dest = await prepareSave(r);
    const res = await request('sw', 'sw/recover', { recordId: r.id, ...dest });
    if (res.status !== 'completed') throw new Error(res.error ?? res.note ?? 'The recording could not be saved yet.');
  }, 'Recording saved');
}

function renderLibraryItem(r: RecordingRecord): HTMLElement {
  const st = statusInfo(r);
  const path = recordingPath(r);
  const isLive = r.status === 'recording' || r.status === 'paused' || r.status === 'finalizing';
  const actions = h('div', { class: 'actions' });

  if (!isLive) {
    if (canOpen(r)) actions.append(h('button', { class: 'btn btn-sm btn-primary', onclick: () => void runAction(() => openRecording(r)) }, icon('play'), r.location.kind === 'none' ? 'Preview' : 'Open'));
    if ((r.status === 'pending-save' || r.status === 'interrupted') && r.stagingName) {
      actions.append(h('button', { class: 'btn btn-sm', onclick: () => void saveNow(r) }, icon('folder'), r.status === 'interrupted' ? 'Recover & save' : 'Save'));
    }
    if (canReveal(r)) actions.append(h('button', { class: 'btn btn-sm', onclick: () => void runAction(() => revealRecording(r)) }, icon('folder'), 'Show in folder'));
    else if (r.location.kind === 'folder')
      actions.append(
        h('button', { class: 'btn btn-sm', disabled: true, title: 'Chrome does not let extensions open a file manager for folders picked with the folder picker' }, icon('folder'), 'Show in folder'),
      );
    if (canRename(r)) actions.append(h('button', { class: 'btn btn-sm', onclick: () => ((renaming = r.id), renderLibrary()) }, 'Rename'));
    else if (r.location.kind === 'download') actions.append(h('button', { class: 'btn btn-sm', disabled: true, title: 'Chrome downloads cannot be renamed by extensions' }, 'Rename'));
    if (path)
      actions.append(
        h(
          'button',
          {
            class: 'btn btn-sm',
            title: r.location.kind === 'folder' && !r.location.displayPath ? 'Set the full folder path in Settings to copy an absolute path' : path,
            onclick: () =>
              void navigator.clipboard.writeText(path).then(
                () => toast('Path copied', 'success'),
                () => toast('Clipboard unavailable', 'error'),
              ),
          },
          'Copy path',
        ),
      );
    actions.append(
      h(
        'button',
        {
          class: 'btn btn-sm btn-danger',
          onclick: async () => {
            const hasFile = r.location.kind !== 'none';
            const choice = await confirmDialog(
              'Delete recording?',
              hasFile
                ? `“${r.fileName}” can be deleted from disk, or only removed from this library (the file stays where it is).`
                : 'This recording was never saved. Deleting it discards the recorded data permanently.',
              hasFile
                ? [
                    { label: 'Remove from library', value: 'entry' },
                    { label: 'Delete file', value: 'file', cls: 'btn-danger' },
                  ]
                : [{ label: 'Discard', value: 'file', cls: 'btn-danger' }],
            );
            if (!choice) return;
            await runAction(() => deleteRecording(r, { deleteFile: choice === 'file' }), choice === 'file' ? 'Recording deleted' : 'Removed from library');
          },
        },
        'Delete',
      ),
    );
  }

  const nameEl =
    renaming === r.id
      ? (() => {
          const input = h('input', { class: 'input rename-input', value: r.fileName, 'aria-label': 'New file name' }) as HTMLInputElement;
          const commit = async () => {
            const value = input.value;
            renaming = null;
            if (!value.trim() || value === r.fileName) return renderLibrary();
            await runAction(() => renameRecording(r, value), 'Renamed');
          };
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') void commit();
            if (e.key === 'Escape') {
              renaming = null;
              renderLibrary();
            }
          });
          queueMicrotask(() => {
            input.focus();
            const dot = input.value.lastIndexOf('.');
            input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
          });
          return h('div', { style: 'display:flex;gap:6px' }, input, h('button', { class: 'btn btn-sm btn-primary', onclick: () => void commit() }, 'Save'));
        })()
      : h('div', { class: 'name truncate', title: r.fileName }, r.fileName);

  const item = h(
    'article',
    { class: 'card rec-item', dataset: { recordId: r.id } },
    faviconImg(r.favIconUrl),
    h(
      'div',
      { style: 'min-width:0' },
      nameEl,
      h('div', { class: 'sub-line truncate', title: r.tabUrl }, r.tabTitle, r.tabUrl ? h('span', { class: 'faint' }, ` · ${domainOf(r.tabUrl)}`) : null),
    ),
    h('span', { class: `pill ${st.cls}` }, r.status === 'recording' ? h('span', { class: 'dot' }) : null, st.label),
    h(
      'div',
      { class: 'facts' },
      h('span', null, h('b', null, 'Started '), formatDateTime(r.startedAt)),
      h('span', null, h('b', null, 'Duration '), h('span', { class: 'mono', dataset: { dur: r.id } }, formatDuration(liveDuration(r)))),
      h('span', null, h('b', null, 'Size '), formatBytes(r.sizeBytes)),
      h('span', null, h('b', null, 'Quality '), QUALITY_PRESETS[r.quality]?.label ?? r.quality, r.width ? ` · ${r.width}×${r.height}` : ''),
      h('span', null, h('b', null, 'Audio '), r.hasAudio ? (r.hasMicrophone ? 'tab + mic' : 'tab') : r.hasMicrophone ? 'mic' : 'none'),
      h('span', { class: 'truncate', style: 'max-width:100%', title: locationText(r) }, h('b', null, 'Location '), locationText(r)),
      r.tabUrl ? h('span', { class: 'truncate', style: 'max-width:100%' }, h('b', null, 'URL '), r.tabUrl) : null,
    ),
    actions,
  );
  const msg = r.error ?? r.note;
  if (msg) item.append(h('div', { class: `msg notice ${r.error ? 'notice-error' : ''}` }, icon('warn'), h('div', null, msg)));
  return item;
}

function renderLibrary(): void {
  const q = ($('#lib-search') as HTMLInputElement).value.toLowerCase();
  const filter = ($('#lib-filter') as HTMLSelectElement).value;
  const filtered = records.filter((r) => {
    if (q && !`${r.fileName} ${r.tabTitle} ${r.tabUrl}`.toLowerCase().includes(q)) return false;
    if (filter === 'completed') return r.status === 'completed';
    if (filter === 'active') return ['recording', 'paused', 'finalizing'].includes(r.status);
    if (filter === 'attention') return r.status === 'pending-save' || r.status === 'interrupted';
    if (filter === 'failed') return r.status === 'failed';
    return true;
  });
  const total = records.reduce((n, r) => n + (r.location.kind !== 'none' ? r.sizeBytes : 0), 0);
  $('#library-summary').textContent = `${records.length} recording${records.length === 1 ? '' : 's'} · ${formatBytes(total)} saved`;

  const notices = $('#library-notices');
  notices.replaceChildren();
  const waiting = records.filter((r) => (r.status === 'pending-save' || r.status === 'interrupted') && r.stagingName);
  if (waiting.length) {
    notices.append(
      h(
        'div',
        { class: 'notice notice-warn' },
        icon('warn'),
        h('div', { style: 'flex:1' }, `${waiting.length} recording${waiting.length > 1 ? 's' : ''} could not be saved automatically (folder access needs confirming, or the recording was interrupted).`),
        h(
          'button',
          {
            class: 'btn btn-sm',
            onclick: async () => {
              for (const r of waiting) await saveNow(r);
            },
          },
          'Save all',
        ),
      ),
    );
  }

  const list = $('#library-list');
  if (!filtered.length) {
    list.replaceChildren(h('div', { class: 'card empty' }, records.length ? 'No recordings match.' : 'No recordings yet. Open the popup on any tab and press Record.'));
    return;
  }
  list.replaceChildren(...filtered.map(renderLibraryItem));
}

async function refreshLibrary(): Promise<void> {
  records = await listRecords();
  renderLibrary();
}

// ===========================================================================
// settings
// ===========================================================================

async function save(patch: Partial<Settings>, message = 'Saved'): Promise<void> {
  settings = await updateSettings(patch);
  void request('sw', 'sw/settings-changed', {}).catch(() => undefined);
  renderSettings();
  if (message) toast(message, 'success', 1500);
}

async function chooseFolder(): Promise<void> {
  const picker = (window as unknown as { showDirectoryPicker?: (o: unknown) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
  if (!picker) {
    toast('This browser does not support choosing folders (File System Access API). Use Chrome Downloads mode.', 'error', 6000);
    return;
  }
  let handle: FileSystemDirectoryHandle;
  try {
    // Must be the first await inside the click handler (needs the user gesture).
    handle = await picker({ id: 'multitab-recordings', mode: 'readwrite', startIn: 'videos' });
  } catch (err) {
    if ((err as DOMException).name !== 'AbortError') toast(errorMessage(err), 'error');
    return;
  }
  try {
    const sub = ($('#subfolder') as HTMLInputElement).value.trim();
    if (sub) {
      // Create the destination directory if it does not exist yet.
      handle = await handle.getDirectoryHandle(sanitizeFileName(sub, 'Recordings'), { create: true });
    }
    const perm = await requestFolderPermission(handle);
    if (perm !== 'granted') throw new Error('Write permission was not granted for that folder.');
    // The path label belongs to the previous folder; the user can enter the new one below.
    const folder = await saveFolder(handle, '');
    ($('#subfolder') as HTMLInputElement).value = '';
    settings = await updateSettings({ storageMode: 'folder', currentFolderId: folder.id });
    toast(`Recordings will be saved to “${folder.name}”`, 'success');
  } catch (err) {
    toast(errorMessage(err), 'error', 6000);
  }
  await renderSettings();
}

let folderRenderGen = 0;

async function renderFolderBox(): Promise<void> {
  // Gather everything first, then touch the DOM once: overlapping calls
  // (several settings saved quickly) must not interleave their output.
  const gen = ++folderRenderGen;
  const box = $('#folder-box');
  const folder = await getCurrentFolder();
  const perm = folder ? await queryFolderPermission(folder.handle) : 'missing';
  const others = (await listFolders()).filter((f) => f.id !== folder?.id);
  if (gen !== folderRenderGen) return;
  box.replaceChildren();
  renderOtherFolders(others);
  if (!folder) {
    box.append(icon('folder'), h('div', null, h('div', { class: 'name' }, 'No folder chosen'), h('div', { class: 'muted small' }, 'Pick the folder where recordings should be written.')));
    ($('#display-path') as HTMLInputElement).value = '';
    return;
  }
  const displayInput = $('#display-path') as HTMLInputElement;
  if (document.activeElement !== displayInput) displayInput.value = folder.displayPath;
  box.append(
    icon('folder'),
    h(
      'div',
      { style: 'flex:1;min-width:0' },
      h('div', { class: 'name truncate' }, folder.displayPath || folder.name),
      h('div', { class: 'muted small', style: 'margin:2px 0 0' }, `Folder “${folder.name}” · `, perm === 'granted' ? 'write access granted' : 'access must be confirmed (Chrome asks again after restarts)'),
    ),
    perm === 'granted'
      ? h('span', { class: 'pill pill-ok' }, 'Ready')
      : h(
          'button',
          {
            class: 'btn btn-sm',
            onclick: async () => {
              const res = await requestFolderPermission(folder.handle);
              toast(res === 'granted' ? 'Access granted' : 'Access not granted', res === 'granted' ? 'success' : 'error');
              await renderFolderBox();
            },
          },
          'Grant access',
        ),
  );
}

function renderOtherFolders(others: FolderRecord[]): void {
  const wrap = $('#other-folders');
  wrap.replaceChildren();
  if (others.length) {
    wrap.append(
      h('span', { class: 'field' }, 'Previously used folders'),
      h(
        'div',
        { class: 'folder-list' },
        ...others.map((f: FolderRecord) =>
          h(
            'div',
            { class: 'folder-item' },
            icon('folder'),
            h('span', { class: 'truncate', style: 'flex:1' }, f.displayPath || f.name),
            h(
              'button',
              {
                class: 'btn btn-sm',
                onclick: async () => {
                  await requestFolderPermission(f.handle);
                  await save({ currentFolderId: f.id, storageMode: 'folder' }, `Using “${f.name}”`);
                },
              },
              'Use',
            ),
            h(
              'button',
              {
                class: 'btn btn-sm btn-ghost',
                onclick: async () => {
                  await removeFolder(f.id);
                  await renderSettings();
                },
              },
              'Forget',
            ),
          ),
        ),
      ),
    );
  }
}

async function renderMicRow(): Promise<void> {
  const row = $('#mic-row');
  row.replaceChildren();
  if (!settings.captureMicrophone) return;
  const perm = await navigator.permissions.query({ name: 'microphone' as PermissionName }).catch(() => null);
  if (perm?.state === 'granted') {
    row.append(h('span', { class: 'pill pill-ok' }, 'Microphone access granted'));
    return;
  }
  row.append(
    h('span', { class: 'pill pill-warn' }, perm?.state === 'denied' ? 'Microphone blocked' : 'Microphone access needed'),
    h(
      'button',
      {
        class: 'btn btn-sm',
        onclick: async () => {
          try {
            const s = await navigator.mediaDevices.getUserMedia({ audio: true });
            s.getTracks().forEach((t) => t.stop());
            toast('Microphone access granted', 'success');
          } catch (err) {
            toast(`Microphone not available: ${errorMessage(err)}`, 'error', 6000);
          }
          await renderMicRow();
        },
      },
      icon('mic'),
      'Grant microphone access',
    ),
    perm?.state === 'denied' ? h('span', { class: 'muted small', style: 'margin:0' }, 'Allow it via the lock icon in the address bar of this page.') : '',
  );
}

async function renderSettings(): Promise<void> {
  document.querySelectorAll<HTMLInputElement>('input[name=storageMode]').forEach((i) => (i.checked = i.value === settings.storageMode));
  document.querySelectorAll<HTMLInputElement>('input[name=writeMode]').forEach((i) => (i.checked = i.value === settings.writeMode));
  $('#folder-settings').hidden = settings.storageMode !== 'folder';
  $('#downloads-settings').hidden = settings.storageMode !== 'downloads';
  ($('#downloads-subfolder') as HTMLInputElement).value = settings.downloadsSubfolder;
  ($('#downloads-saveas') as HTMLInputElement).checked = settings.downloadsSaveAs;

  const q = $('#quality') as HTMLSelectElement;
  q.replaceChildren(
    ...(Object.keys(QUALITY_PRESETS) as QualityPreset[]).map((k) =>
      h('option', { value: k, selected: settings.quality === k }, `${QUALITY_PRESETS[k].label} — ${QUALITY_PRESETS[k].description}`),
    ),
  );
  const m = $('#mime') as HTMLSelectElement;
  const supported = supportedMimeTypes();
  m.replaceChildren(
    h('option', { value: 'auto', selected: settings.mimeType === 'auto' }, `Automatic (${supported[0] ?? 'browser default'})`),
    ...supported.map((t) => h('option', { value: t, selected: settings.mimeType === t }, t)),
  );
  ($('#tab-audio') as HTMLInputElement).checked = settings.captureTabAudio;
  ($('#play-audio') as HTMLInputElement).checked = settings.playTabAudio;
  ($('#mic') as HTMLInputElement).checked = settings.captureMicrophone;
  ($('#notifications') as HTMLInputElement).checked = settings.notifications;
  ($('#auto-recover') as HTMLInputElement).checked = settings.autoRecover;
  ($('#low-disk') as HTMLInputElement).value = String(settings.lowDiskWarningMb);
  const tpl = $('#template') as HTMLInputElement;
  if (document.activeElement !== tpl) tpl.value = settings.filenameTemplate;
  renderTemplatePreview();

  try {
    const est = await navigator.storage.estimate();
    const free = (est.quota ?? 0) - (est.usage ?? 0);
    $('#storage-estimate').textContent = `Extension storage (used for crash-safe staging): ${formatBytes(est.usage ?? 0)} used, about ${formatBytes(free)} available. Free space on the drive of a picked folder cannot be read by extensions.`;
  } catch {
    $('#storage-estimate').textContent = '';
  }
  await renderFolderBox();
  await renderMicRow();
}

function renderTemplatePreview(): void {
  const tpl = ($('#template') as HTMLInputElement).value || settings.filenameTemplate;
  $('#template-preview').textContent = buildRecordingFileName({
    title: 'YouTube – Machine Learning Lecture',
    url: 'https://www.youtube.com/watch?v=x',
    startedAt: Date.now(),
    id: 'rec-abcdef',
    template: tpl,
  });
}

async function renderShortcuts(): Promise<void> {
  const cmds = await chrome.commands.getAll();
  $('#shortcuts').replaceChildren(
    h(
      'div',
      { class: 'folder-list' },
      ...cmds.map((c) =>
        h('div', { class: 'folder-item' }, h('span', { class: 'pill pill-accent mono', style: 'min-width:92px;justify-content:center' }, c.shortcut || 'not set'), h('span', null, c.name === '_execute_action' ? 'Open the MultiTab Recorder popup' : c.description || c.name)),
      ),
    ),
  );
}

function bindSettings(): void {
  document.querySelectorAll<HTMLInputElement>('input[name=storageMode]').forEach((i) =>
    i.addEventListener('change', () => void save({ storageMode: i.value as Settings['storageMode'] })),
  );
  document.querySelectorAll<HTMLInputElement>('input[name=writeMode]').forEach((i) =>
    i.addEventListener('change', () => void save({ writeMode: i.value as Settings['writeMode'] })),
  );
  $('#choose-folder').addEventListener('click', () => void chooseFolder());
  $('#display-path').addEventListener('change', async (e) => {
    const folder = await getCurrentFolder();
    if (!folder) return;
    await setFolderDisplayPath(folder.id, (e.target as HTMLInputElement).value);
    toast('Path label saved', 'success', 1500);
    await renderFolderBox();
  });
  $('#downloads-subfolder').addEventListener('change', (e) => void save({ downloadsSubfolder: (e.target as HTMLInputElement).value.trim() }));
  $('#downloads-saveas').addEventListener('change', (e) => void save({ downloadsSaveAs: (e.target as HTMLInputElement).checked }));
  $('#quality').addEventListener('change', (e) => void save({ quality: (e.target as HTMLSelectElement).value as QualityPreset }));
  $('#mime').addEventListener('change', (e) => void save({ mimeType: (e.target as HTMLSelectElement).value }));
  $('#tab-audio').addEventListener('change', (e) => void save({ captureTabAudio: (e.target as HTMLInputElement).checked }));
  $('#play-audio').addEventListener('change', (e) => void save({ playTabAudio: (e.target as HTMLInputElement).checked }));
  $('#mic').addEventListener('change', (e) => void save({ captureMicrophone: (e.target as HTMLInputElement).checked }));
  $('#notifications').addEventListener('change', (e) => void save({ notifications: (e.target as HTMLInputElement).checked }));
  $('#auto-recover').addEventListener('change', (e) => void save({ autoRecover: (e.target as HTMLInputElement).checked }));
  $('#low-disk').addEventListener('change', (e) => void save({ lowDiskWarningMb: Math.max(0, Number((e.target as HTMLInputElement).value) || 0) }));
  $('#template').addEventListener('input', renderTemplatePreview);
  $('#template').addEventListener('change', (e) => void save({ filenameTemplate: (e.target as HTMLInputElement).value.trim() || '{title}_{date}_{time}' }));
  $('#open-download-settings').addEventListener('click', (e) => {
    e.preventDefault();
    void chrome.tabs.create({ url: 'chrome://settings/downloads' });
  });
  $('#open-shortcuts').addEventListener('click', (e) => {
    e.preventDefault();
    void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });
}

// ===========================================================================
// help
// ===========================================================================

function renderHelp(): void {
  const rows: [string, string][] = [
    ['tabCapture', 'Capture the video and audio of the tabs you choose to record.'],
    ['offscreen', 'Run the recording engine in a hidden extension page so recordings continue when the popup is closed.'],
    ['tabs', 'Show the titles, addresses and icons of your open tabs in the tab list and name the files.'],
    ['storage', 'Remember which tabs you opened the extension on (session only).'],
    ['unlimitedStorage', 'Allow the crash-safe staging area to hold long recordings until they are moved to your folder.'],
    ['downloads / downloads.open', 'Fallback saving through Chrome downloads, “Show in folder” and “Open”.'],
    ['notifications', 'Tell you when a recording starts, pauses, resumes, is saved or fails.'],
  ];
  $('#help-content').replaceChildren(
    h('h3', null, 'Permissions'),
    h('table', null, ...rows.map(([p, d]) => h('tr', null, h('td', null, h('code', null, p)), h('td', null, d)))),
    h('p', null, 'No host permissions are requested and nothing is ever uploaded – recordings are written only to your computer.'),
    h('h3', null, 'Starting a recording requires opening the extension on that tab'),
    h(
      'p',
      null,
      'Chrome only lets an extension capture a tab after you invoked it on that tab: clicking the toolbar icon, or pressing the shortcut (Alt+Shift+Y by default) while the tab is in front. The tab list marks tabs that are ready as “Ready”. For other tabs, “Go to tab” switches to it – open the popup there and the recording starts automatically. Once started, a recording continues no matter which tab is active, and survives navigation inside that tab.',
    ),
    h('h3', null, 'Protected pages'),
    h('p', null, 'Browser pages (chrome://…), the Chrome Web Store and other extensions’ pages cannot be captured. DRM-protected video (e.g. some streaming services) may record as a black picture.'),
    h('h3', null, 'Folder access'),
    h(
      'p',
      null,
      'Chrome remembers the folder you choose, but may ask you to confirm write access again after a browser restart. The popup confirms access automatically when you press Record or Stop. If a recording finishes while access is not confirmed (e.g. stopped with the keyboard shortcut), it is kept safely and marked “Waiting to be saved” – click Save. Chrome never reveals the absolute path of a picked folder to extensions; enter it in Settings if you want “Copy path” to produce a full path. “Show in folder” is only possible for files saved through Chrome downloads.',
    ),
    h('h3', null, 'Files'),
    h(
      'p',
      null,
      'Recordings are WebM (VP9/VP8 + Opus where supported). The duration is written into the file when recording stops. MediaRecorder does not write a seek index (Cues), so some players seek slowly in long files; ',
      h('code', null, 'ffmpeg -i in.webm -c copy out.webm'),
      ' adds one without re-encoding. Each tab always produces its own file; streams are never merged.',
    ),
    h('h3', null, 'Resources'),
    h('p', null, 'There is no fixed limit on simultaneous recordings. Each one encodes video in real time, so CPU usage grows with the number of tabs and the quality preset; use “Low” or “Balanced” for many concurrent recordings.'),
  );
}

// ===========================================================================
// boot
// ===========================================================================

async function main(): Promise<void> {
  $('#logo').innerHTML = icons.logo;
  $('#version').textContent = chrome.runtime.getManifest().version;
  window.addEventListener('hashchange', showSection);
  showSection();

  settings = await getSettings();
  bindSettings();
  $('#lib-search').addEventListener('input', renderLibrary);
  $('#lib-filter').addEventListener('change', renderLibrary);

  listen('ui', {
    'ui/library-changed': async () => {
      // Do not rebuild the list under an open rename field.
      if (renaming) records = await listRecords();
      else await refreshLibrary();
    },
    'ui/sessions': ({ sessions: s }) => {
      sessions = s;
    },
  });
  setInterval(() => {
    for (const s of sessions) {
      const el = document.querySelector<HTMLElement>(`[data-dur="${CSS.escape(s.id)}"]`);
      if (el) el.textContent = formatDuration(s.activeMs + (s.status === 'recording' ? Date.now() - s.snapshotAt : 0));
    }
  }, 500);

  try {
    const ov = await request('sw', 'sw/get-overview', {});
    sessions = ov.sessions;
  } catch {
    /* worker starting */
  }
  await refreshLibrary();
  await renderSettings();
  await renderShortcuts();
  renderHelp();
}

void main();
