/**
 * Moving a finished (or recovered) recording from the crash-safe OPFS staging
 * area to its final destination. Shared by the offscreen engine (normal stop,
 * automatic recovery) and the extension pages (manual "Save"/"Recover", which
 * can request folder permission thanks to the user's click).
 *
 * The copy is streamed (File.stream() -> FileSystemWritableFileStream), so the
 * recording is never loaded into memory. The staging file is deleted only
 * after the destination has been written and closed successfully.
 */
import type { DownloadOutcome } from '../messaging/messages';
import type { FinalizeOutcome } from '../recording/recording-types';
import { getStagedFile, deleteStagedFile } from '../recording/chunk-sink';
import { recoveredFileName, sanitizeRelativeFolder } from '../shared/filename';
import type { FolderRecord, PermissionStateLite, RecordingRecord } from '../shared/types';
import { errorMessage } from '../shared/utilities';
import { baseName } from './downloads';
import { deleteFileInFolder, uniqueNameInFolder } from './filesystem';
import { estimateWebmDurationMs, withWebmDuration } from './webm-duration';

export interface FinalizeEnv {
  getFolder(folderId: string | null | undefined): Promise<FolderRecord | undefined>;
  queryPermission(folder: FolderRecord | undefined): Promise<PermissionStateLite>;
  /** Download a blob through chrome.downloads and wait for completion. */
  download(blob: Blob, filename: string, saveAs: boolean): Promise<DownloadOutcome>;
  /** Names used by other library entries in that folder (excluding `excludeId`). */
  takenNames(folderId: string, excludeId: string): Promise<Set<string>>;
  downloadsSaveAs: boolean;
}

export interface FinalizeStagedOptions {
  durationMs: number;
  downloadsSubfolder: string;
  recovered?: boolean;
  /** Override destination (e.g. user switched folder before saving a pending recording). */
  folderIdOverride?: string | null;
  storageModeOverride?: 'folder' | 'downloads';
}

export async function finalizeStaged(record: RecordingRecord, env: FinalizeEnv, opts: FinalizeStagedOptions): Promise<FinalizeOutcome> {
  const base = (status: FinalizeOutcome['status'], extra: Partial<FinalizeOutcome> = {}): FinalizeOutcome => ({
    status,
    location: { kind: 'none' },
    fileName: record.fileName,
    sizeBytes: record.sizeBytes,
    stagingKept: true,
    ...extra,
  });

  if (!record.stagingName) return base('failed', { stagingKept: false, error: 'No staged data exists for this recording.' });
  const staged = await getStagedFile(record.stagingName);
  if (!staged) return base('failed', { stagingKept: false, error: 'The staged recording data is missing.' });
  if (staged.size === 0) {
    await deleteStagedFile(record.stagingName);
    return base('failed', { stagingKept: false, sizeBytes: 0, error: 'Nothing was recorded (0 bytes).' });
  }

  const isWebm = !record.mimeType || /webm/i.test(record.mimeType);
  let durationMs = opts.durationMs;
  if (isWebm && opts.recovered) {
    // After a crash the last persisted duration may be stale; the last
    // complete media block in the file is the truth.
    const est = await estimateWebmDurationMs(staged);
    if (est && est > 0) durationMs = est;
  }
  const { blob, patched } = isWebm ? await withWebmDuration(staged, durationMs) : { blob: staged, patched: false };
  const desiredName = opts.recovered ? recoveredFileName(record.fileName) : record.fileName;
  const mode = opts.storageModeOverride ?? record.targetStorageMode;

  if (mode === 'folder') {
    const folder = await env.getFolder(opts.folderIdOverride !== undefined ? opts.folderIdOverride : record.targetFolderId);
    if (!folder) {
      return base('pending-save', { note: 'No recording folder is set. Choose a folder in Settings, then click Save in the library.' });
    }
    const perm = await env.queryPermission(folder);
    if (perm !== 'granted') {
      return base('pending-save', {
        note: `Chrome needs you to confirm write access to "${folder.name}". Open the popup or library and click Save.`,
      });
    }
    let name = desiredName;
    try {
      name = await uniqueNameInFolder(folder.handle, desiredName, folder.id, await env.takenNames(folder.id, record.id), record.fileName);
      const fh = await folder.handle.getFileHandle(name, { create: true });
      const writable = await fh.createWritable({ keepExistingData: false });
      try {
        await blob.stream().pipeTo(writable); // closes (commits) the writable on success
      } catch (err) {
        await writable.abort().catch(() => undefined);
        throw err;
      }
    } catch (err) {
      await deleteFileInFolder(folder.handle, name).catch(() => undefined);
      return base('interrupted', { error: `Could not write to "${folder.name}": ${errorMessage(err)}. The recording is kept and can be saved again.` });
    }
    await deleteStagedFile(record.stagingName);
    return {
      status: 'completed',
      location: { kind: 'folder', folderId: folder.id, folderName: folder.name, displayPath: folder.displayPath, fileName: name },
      fileName: name,
      sizeBytes: blob.size,
      durationMs,
      stagingKept: false,
      note: patched ? undefined : 'Duration metadata could not be added (file still plays).',
    };
  }

  // downloads mode
  const sub = sanitizeRelativeFolder(opts.downloadsSubfolder);
  const filename = sub ? `${sub}/${desiredName}` : desiredName;
  let outcome: DownloadOutcome;
  try {
    outcome = await env.download(blob, filename, env.downloadsSaveAs);
  } catch (err) {
    return base('interrupted', { error: `Download failed: ${errorMessage(err)}. The recording is kept and can be saved again.` });
  }
  if (outcome.state !== 'complete') {
    return base('interrupted', { error: `Download ${outcome.error ? `failed (${outcome.error})` : 'was interrupted'}. The recording is kept and can be saved again.` });
  }
  await deleteStagedFile(record.stagingName);
  const fileName = outcome.path ? baseName(outcome.path) : desiredName;
  return {
    status: 'completed',
    location: { kind: 'download', downloadId: outcome.downloadId, path: outcome.path, fileName },
    fileName,
    sizeBytes: blob.size,
    durationMs,
    stagingKept: false,
  };
}
