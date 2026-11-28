/**
 * Library actions available in extension pages (need full chrome.* APIs and,
 * for folder files, a user gesture to (re)confirm write permission).
 */
import { deleteStagedFile } from '../recording/chunk-sink';
import { normalizeRename } from '../shared/filename';
import type { RecordingRecord } from '../shared/types';
import { deleteFileInFolder, fileExists, getCurrentFolder, getFolder, renameFileInFolder, requestFolderPermission } from './filesystem';
import { deleteRecord, updateRecord } from './recording-library';

export class ActionError extends Error {}

/**
 * Resolve where an unsaved recording will be written (its own target, or the
 * current folder if that one is gone) and confirm write access to exactly that
 * folder. Must be called from a click handler (user gesture).
 */
export async function prepareSave(r: RecordingRecord): Promise<{ storageMode: 'folder' | 'downloads'; folderId: string | null }> {
  if (r.targetStorageMode === 'downloads') return { storageMode: 'downloads', folderId: null };
  const folder = (r.targetFolderId ? await getFolder(r.targetFolderId) : undefined) ?? (await getCurrentFolder());
  if (!folder) throw new ActionError('Choose a recording folder in Settings first.');
  const perm = await requestFolderPermission(folder.handle);
  if (perm !== 'granted') throw new ActionError(`Write access to "${folder.name}" was not granted.`);
  return { storageMode: 'folder', folderId: folder.id };
}

export function canOpen(r: RecordingRecord): boolean {
  return r.location.kind !== 'none' || !!r.stagingName;
}
export function canReveal(r: RecordingRecord): boolean {
  return r.location.kind === 'download';
}
export function canRename(r: RecordingRecord): boolean {
  return r.location.kind === 'folder';
}

/** Best available textual path for "Copy path". */
export function recordingPath(r: RecordingRecord): string | null {
  if (r.location.kind === 'download') return r.location.path || null;
  if (r.location.kind === 'folder') {
    const base = r.location.displayPath || r.location.folderName;
    const sep = base.includes('/') && !base.includes('\\') ? '/' : '\\';
    return `${base.replace(/[\\/]+$/, '')}${sep}${r.location.fileName}`;
  }
  return null;
}

export async function openRecording(r: RecordingRecord): Promise<void> {
  if (r.location.kind === 'download') {
    try {
      await chrome.downloads.open(r.location.downloadId);
      return;
    } catch (err) {
      throw new ActionError(`Chrome could not open the file (it may have been moved or deleted): ${(err as Error).message}`);
    }
  }
  // Folder files and unsaved staging data play in the built-in player.
  await chrome.tabs.create({ url: chrome.runtime.getURL(`player/player.html?id=${encodeURIComponent(r.id)}`) });
}

export async function revealRecording(r: RecordingRecord): Promise<void> {
  if (r.location.kind !== 'download') {
    throw new ActionError('Chrome does not allow extensions to open a file manager for folders chosen with the folder picker. Use “Copy path” instead.');
  }
  chrome.downloads.show(r.location.downloadId);
}

async function folderFor(r: RecordingRecord) {
  if (r.location.kind !== 'folder') throw new ActionError('This recording is not stored in a picked folder.');
  const folder = await getFolder(r.location.folderId);
  if (!folder) throw new ActionError('The folder of this recording is no longer known to the extension.');
  const perm = await requestFolderPermission(folder.handle);
  if (perm !== 'granted') throw new ActionError(`Write access to "${folder.name}" was not granted.`);
  return folder;
}

export async function renameRecording(r: RecordingRecord, requested: string): Promise<RecordingRecord> {
  if (r.location.kind !== 'folder') {
    throw new ActionError('Files saved through Chrome downloads cannot be renamed by extensions. Rename it in your file manager.');
  }
  const loc = r.location;
  const target = normalizeRename(requested, loc.fileName);
  if (target === loc.fileName) return r;
  const folder = await folderFor(r);
  if (!(await fileExists(folder.handle, loc.fileName))) throw new ActionError('The file no longer exists in its folder.');
  if (target.toLowerCase() !== loc.fileName.toLowerCase() && (await fileExists(folder.handle, target))) {
    throw new ActionError(`A file named "${target}" already exists.`);
  }
  await renameFileInFolder(folder.handle, loc.fileName, target);
  const updated = await updateRecord(r.id, { fileName: target, location: { ...loc, fileName: target } });
  return updated ?? r;
}

export interface DeleteOptions {
  deleteFile: boolean;
}

export async function deleteRecording(r: RecordingRecord, opts: DeleteOptions): Promise<void> {
  if (opts.deleteFile) {
    if (r.location.kind === 'folder') {
      const folder = await folderFor(r);
      await deleteFileInFolder(folder.handle, r.location.fileName);
    } else if (r.location.kind === 'download') {
      const id = r.location.downloadId;
      try {
        await chrome.downloads.removeFile(id);
      } catch {
        /* file already gone */
      }
      try {
        await chrome.downloads.erase({ id });
      } catch {
        /* ignore */
      }
    }
  }
  // Unsaved staging data belongs to the library entry; without the entry it
  // would be re-adopted as an orphan on the next start, so it goes too.
  if (r.stagingName) await deleteStagedFile(r.stagingName);
  await deleteRecord(r.id);
}
