/**
 * Wires the SessionManager to real browser APIs inside the offscreen document:
 * tabCapture streams, MediaRecorder, the OPFS writer worker, the user folder
 * and the chrome.downloads fallback (through the service worker).
 */
import { notify, request } from '../messaging/message-handler';
import type { DownloadOutcome } from '../messaging/messages';
import { DirectSink, listStagedFiles, OpfsWriterClient, StagedSink, deleteStagedFile } from '../recording/chunk-sink';
import { pickMimeType } from '../recording/media-recorder';
import type { FinalizeInput, FinalizeOutcome, RecorderLike } from '../recording/recording-types';
import { SessionManager } from '../recording/session-manager';
import { acquireTabMedia } from '../recording/tab-capture';
import { finalizeStaged, type FinalizeEnv } from '../storage/finalize';
import { getFolder, queryFolderPermission, releaseName, reserveName, uniqueNameInFolder } from '../storage/filesystem';
import { getRecord, listRecords, markStaleAsInterrupted, namesInFolder, putRecord, updateRecord, ACTIVE_STATUSES } from '../storage/recording-library';
import { getSettings } from '../storage/settings';
import type { FolderRecord, RecordingRecord } from '../shared/types';
import { throttle } from '../shared/utilities';

const writer = new OpfsWriterClient(new Worker(new URL('./opfs-writer.worker.ts', import.meta.url), { type: 'module' }));

export async function estimateAvailableBytes(): Promise<number | undefined> {
  if (!navigator.storage?.estimate) return undefined;
  const { quota, usage } = await navigator.storage.estimate();
  if (quota === undefined || usage === undefined) return undefined;
  return Math.max(0, quota - usage);
}

/** Download through the service worker (offscreen documents only have chrome.runtime). */
async function downloadViaServiceWorker(blob: Blob, filename: string, saveAs: boolean): Promise<DownloadOutcome> {
  const url = URL.createObjectURL(blob);
  try {
    // The service worker only *starts* the download (an MV3 worker must not
    // hold one event open for minutes, e.g. while a Save-As dialog is open).
    // We then poll; every poll is a message that keeps the worker alive. The
    // blob URL stays valid until the download has finished.
    const { downloadId } = await request('sw', 'sw/download', { url, filename, saveAs });
    const deadline = Date.now() + 6 * 60 * 60 * 1000;
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      let st: DownloadOutcome | { state: 'in_progress' };
      try {
        st = await request('sw', 'sw/download-status', { downloadId });
      } catch {
        if (Date.now() > deadline) throw new Error('Lost track of the download');
        continue; // worker restarting – try again
      }
      if (st.state !== 'in_progress') return st;
      if (Date.now() > deadline) return { downloadId, state: 'interrupted', path: '', error: 'Timed out' };
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function finalizeEnv(): Promise<FinalizeEnv> {
  const settings = await getSettings();
  return {
    getFolder: async (id) => (id ? getFolder(id) : undefined),
    queryPermission: (f) => queryFolderPermission(f?.handle),
    download: downloadViaServiceWorker,
    takenNames: (folderId, excludeId) => namesInFolder(folderId, excludeId),
    downloadsSaveAs: settings.downloadsSaveAs,
  };
}

async function finalize(input: FinalizeInput): Promise<FinalizeOutcome> {
  if (input.sinkKind === 'direct') {
    return {
      status: 'completed',
      location: input.directLocation ?? { kind: 'none' },
      fileName: input.record.fileName,
      sizeBytes: input.record.sizeBytes,
      stagingKept: false,
      note: 'Written directly; duration metadata is not added in direct mode.',
    };
  }
  return finalizeStaged(input.record, await finalizeEnv(), {
    durationMs: input.durationMs,
    downloadsSubfolder: input.downloadsSubfolder,
  });
}

const broadcast = throttle((sessions: ReturnType<SessionManager['list']>) => {
  notify('all', 'ui/sessions', { sessions });
}, 250);

let lowDiskThresholdBytes = 2048 * 1024 * 1024;

export const engine = new SessionManager({
  acquireMedia: acquireTabMedia,
  pickMimeType: (preferred, withAudio) => pickMimeType(preferred, withAudio),
  createRecorder: (stream, options) => {
    const opts: MediaRecorderOptions = {
      videoBitsPerSecond: options.videoBitsPerSecond,
      audioBitsPerSecond: options.audioBitsPerSecond,
    };
    if (options.mimeType) opts.mimeType = options.mimeType;
    return new MediaRecorder(stream, opts) as unknown as RecorderLike;
  },
  getFolder: async (id) => (id ? getFolder(id) : undefined),
  queryPermission: (f) => queryFolderPermission(f?.handle),
  uniqueName: async (folder: FolderRecord | undefined, desired) => {
    if (!folder) return desired;
    const name = await uniqueNameInFolder(folder.handle, desired, folder.id, await namesInFolder(folder.id));
    reserveName(folder.id, name);
    return name;
  },
  releaseName: (folder, name) => folder && releaseName(folder.id, name),
  openStagedSink: (id, stagingName) => StagedSink.open(writer, id, stagingName),
  openDirectSink: (folder, fileName) => DirectSink.open(folder.handle, fileName),
  finalize,
  library: {
    put: (r) => putRecord(r).then((v) => (notify('all', 'ui/library-changed', { recordId: r.id }), v)),
    update: (id, patch) => updateRecord(id, patch).then((v) => (notify('all', 'ui/library-changed', { recordId: id }), v)),
  },
  estimateAvailableBytes,
  get lowDiskThresholdBytes() {
    return lowDiskThresholdBytes;
  },
  onChange: (sessions) => broadcast(sessions),
  onEvent: (event) => notify('sw', 'sw/session-event', event),
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
});

export async function refreshSettingsCache(): Promise<void> {
  const s = await getSettings();
  lowDiskThresholdBytes = Math.max(0, s.lowDiskWarningMb) * 1024 * 1024;
}

/**
 * Recover one interrupted / pending recording from staging. Works only when
 * the destination is writable without a prompt (folder permission already
 * granted, or downloads mode); otherwise it stays pending for a manual Save.
 */
const recoveries = new Map<string, Promise<RecordingRecord>>();

export interface RecoverDestination {
  /** Destination chosen by the user when saving manually (defaults to the record's own target). */
  folderId?: string | null;
  storageMode?: 'folder' | 'downloads';
}

/** Concurrent calls for the same record share one run (auto-recovery vs. a manual Save click). */
export function recoverRecord(recordId: string, dest: RecoverDestination = {}): Promise<RecordingRecord> {
  let p = recoveries.get(recordId);
  if (!p) {
    p = doRecover(recordId, dest).finally(() => recoveries.delete(recordId));
    recoveries.set(recordId, p);
  }
  return p;
}

async function doRecover(recordId: string, dest: RecoverDestination): Promise<RecordingRecord> {
  const record = await getRecord(recordId);
  if (!record) throw new Error('Recording not found');
  if (engine.liveIds().has(recordId)) throw new Error('This recording is still in progress');
  // Only unsaved recordings with staged bytes can be (re)saved; anything else is returned untouched.
  if (!((record.status === 'interrupted' || record.status === 'pending-save') && record.stagingName)) return record;
  const settings = await getSettings();
  const recovered = record.status === 'interrupted';
  const mode = dest.storageMode ?? record.targetStorageMode;
  let folderId = dest.folderId !== undefined ? dest.folderId : record.targetFolderId;
  // The original folder may have been forgotten: fall back to the current one.
  if (mode === 'folder' && (!folderId || !(await getFolder(folderId)))) folderId = settings.currentFolderId;
  const outcome = await finalizeStaged(record, await finalizeEnv(), {
    durationMs: record.durationMs,
    downloadsSubfolder: settings.downloadsSubfolder,
    recovered,
    folderIdOverride: mode === 'folder' ? folderId : undefined,
    storageModeOverride: mode,
  });
  const updated = await updateRecord(recordId, {
    targetStorageMode: mode,
    targetFolderId: mode === 'folder' ? folderId : record.targetFolderId,
    status: outcome.status === 'completed' ? 'completed' : outcome.status === 'failed' ? 'failed' : record.status === 'interrupted' ? 'interrupted' : 'pending-save',
    fileName: outcome.fileName,
    location: outcome.location,
    sizeBytes: outcome.sizeBytes,
    durationMs: outcome.durationMs ?? record.durationMs,
    stagingName: outcome.stagingKept ? record.stagingName : undefined,
    recovered: recovered && outcome.status === 'completed' ? true : record.recovered,
    error: outcome.error,
    note: outcome.note ?? (recovered && outcome.status === 'completed' ? 'Recovered after an interruption.' : record.note),
  });
  notify('all', 'ui/library-changed', { recordId });
  return updated ?? record;
}

/**
 * Startup reconciliation:
 *  1. records that claim to be recording but have no live session -> interrupted
 *  2. staging files with no library record -> adopted as interrupted recordings
 *  3. optional automatic recovery
 * Returns the number of records touched.
 */
export async function reconcile(): Promise<number> {
  // Liveness is evaluated lazily: a session may start while this runs.
  const isLive = (id: string) => engine.liveIds().has(id);
  const changed = await markStaleAsInterrupted(isLive, 'Recording was interrupted (browser closed or extension restarted).');
  let touched = changed.length;

  const records = await listRecords();
  const known = new Set(records.map((r) => r.stagingName).filter(Boolean) as string[]);
  for (const name of await listStagedFiles().catch(() => [] as string[])) {
    const id = name.replace(/\.webm$/, '');
    if (known.has(name) || isLive(id) || (await getRecord(id))) continue;
    // Orphaned bytes without metadata (e.g. crash before the first metadata write).
    await putRecord({
      id,
      fileName: `Recovered_${id}.webm`,
      tabTitle: 'Unknown tab',
      tabUrl: '',
      startedAt: Date.now(),
      durationMs: 0,
      sizeBytes: 0,
      status: 'interrupted',
      mimeType: 'video/webm',
      quality: 'medium',
      hasAudio: false,
      hasMicrophone: false,
      location: { kind: 'none' },
      stagingName: name,
      targetFolderId: (await getSettings()).currentFolderId,
      targetStorageMode: (await getSettings()).storageMode,
      writeMode: 'staged',
      error: 'Found unsaved recording data without metadata.',
      updatedAt: Date.now(),
    });
    touched++;
  }

  // Remove library entries that are terminal but still point at a staging
  // file that no longer exists (cleanup of stale metadata).
  let stagedNow: Set<string>;
  try {
    stagedNow = new Set(await listStagedFiles());
  } catch {
    // Without a reliable listing we must not declare any staged data lost.
    return touched;
  }
  for (const r of await listRecords()) {
    if ((r.status === 'interrupted' || r.status === 'pending-save') && r.stagingName && !stagedNow.has(r.stagingName)) {
      await updateRecord(r.id, { status: 'failed', stagingName: undefined, error: 'The unsaved recording data is no longer available.' });
      touched++;
    }
    if (!ACTIVE_STATUSES.includes(r.status) && r.status !== 'interrupted' && r.status !== 'pending-save' && r.stagingName && stagedNow.has(r.stagingName) && r.location.kind !== 'none') {
      // Saved successfully but staging deletion did not happen.
      await deleteStagedFile(r.stagingName);
      await updateRecord(r.id, { stagingName: undefined });
    }
  }

  const settings = await getSettings();
  if (settings.autoRecover) {
    for (const r of await listRecords()) {
      if ((r.status === 'interrupted' || r.status === 'pending-save') && r.stagingName && !isLive(r.id)) {
        try {
          const res = await recoverRecord(r.id);
          if (res.status === 'completed') touched++;
        } catch {
          /* stays interrupted; user can retry */
        }
      }
    }
  }
  if (touched) notify('all', 'ui/library-changed', {});
  return touched;
}
