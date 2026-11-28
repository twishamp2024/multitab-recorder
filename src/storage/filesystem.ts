/**
 * File System Access API helpers for the user-selected recording folder.
 *
 * Constraints (see docs/ARCHITECTURE.md):
 *  - showDirectoryPicker() needs a visible extension page + user gesture, so it
 *    is only called from the options page.
 *  - The FileSystemDirectoryHandle is persisted in IndexedDB and can be
 *    re-used by any context of the extension origin, including the offscreen
 *    document.
 *  - requestPermission() also needs a user gesture; background contexts may
 *    only call queryPermission().
 *  - The API never exposes absolute OS paths, so an optional user-typed
 *    "display path" is stored next to the handle for display / copy.
 */
import type { FolderRecord, PermissionStateLite } from '../shared/types';
import { uniquifyFileName } from '../shared/filename';
import { uid } from '../shared/utilities';
import { idbDelete, idbGet, idbGetAll, idbPut } from './indexeddb';
import { getSettings, updateSettings } from './settings';

type PermissionMode = { mode: 'read' | 'readwrite' };
interface PermissionCapableHandle {
  queryPermission?(d: PermissionMode): Promise<PermissionState>;
  requestPermission?(d: PermissionMode): Promise<PermissionState>;
}

export async function saveFolder(handle: FileSystemDirectoryHandle, displayPath = ''): Promise<FolderRecord> {
  // Re-use the existing record when the same directory is picked again.
  for (const f of await listFolders()) {
    try {
      if (await f.handle.isSameEntry(handle)) {
        const updated = { ...f, handle, displayPath: displayPath || f.displayPath };
        await idbPut('folders', updated);
        await updateSettings({ currentFolderId: f.id });
        return updated;
      }
    } catch {
      /* stale handle – ignore */
    }
  }
  const rec: FolderRecord = { id: uid('dir-'), name: handle.name, displayPath, handle, addedAt: Date.now() };
  await idbPut('folders', rec);
  await updateSettings({ currentFolderId: rec.id });
  return rec;
}

export function getFolder(id: string): Promise<FolderRecord | undefined> {
  return idbGet<FolderRecord>('folders', id);
}

export function listFolders(): Promise<FolderRecord[]> {
  return idbGetAll<FolderRecord>('folders');
}

export async function setFolderDisplayPath(id: string, displayPath: string): Promise<void> {
  const f = await getFolder(id);
  if (f) await idbPut('folders', { ...f, displayPath: displayPath.trim() });
}

export function removeFolder(id: string): Promise<undefined> {
  return idbDelete('folders', id);
}

export async function getCurrentFolder(): Promise<FolderRecord | undefined> {
  const s = await getSettings();
  return s.currentFolderId ? getFolder(s.currentFolderId) : undefined;
}

/** Permission state without prompting (safe in any context). */
export async function queryFolderPermission(handle: FileSystemDirectoryHandle | undefined): Promise<PermissionStateLite> {
  if (!handle) return 'missing';
  const h = handle as unknown as PermissionCapableHandle;
  if (!h.queryPermission) return 'granted';
  try {
    return (await h.queryPermission({ mode: 'readwrite' })) as PermissionStateLite;
  } catch {
    return 'missing';
  }
}

/** Ask for readwrite permission; must be called during a user gesture in a visible page. */
export async function requestFolderPermission(handle: FileSystemDirectoryHandle): Promise<PermissionStateLite> {
  const h = handle as unknown as PermissionCapableHandle;
  if (!h.requestPermission) return 'granted';
  const current = await queryFolderPermission(handle);
  if (current === 'granted') return current;
  try {
    return (await h.requestPermission({ mode: 'readwrite' })) as PermissionStateLite;
  } catch {
    return 'denied';
  }
}

export async function fileExists(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (err) {
    if ((err as DOMException)?.name === 'NotFoundError') return false;
    if ((err as DOMException)?.name === 'TypeMismatchError') return true; // a directory with that name
    throw err;
  }
}

/** Names reserved in-memory by sessions that have not created their file yet. */
const reservedNames = new Map<string, Set<string>>();

export function reserveName(folderKey: string, name: string): void {
  let s = reservedNames.get(folderKey);
  if (!s) reservedNames.set(folderKey, (s = new Set()));
  s.add(name.toLowerCase());
}

export function releaseName(folderKey: string, name: string): void {
  reservedNames.get(folderKey)?.delete(name.toLowerCase());
}

/**
 * Pick a non-colliding name in `dir`, taking into account files on disk,
 * names reserved by concurrent sessions and an optional extra set.
 */
export async function uniqueNameInFolder(
  dir: FileSystemDirectoryHandle,
  desired: string,
  folderKey: string,
  extraTaken?: Set<string>,
  /** A name reserved by the caller itself (not a collision). */
  ownName?: string,
): Promise<string> {
  const reserved = reservedNames.get(folderKey) ?? new Set<string>();
  const own = ownName?.toLowerCase();
  const checked = new Set<string>();
  // uniquifyFileName walks "a.webm", "a (2).webm", "a (3).webm"... and asks us
  // whether each is taken; names we already found on disk are remembered.
  for (let guard = 0; guard < 1000; guard++) {
    const candidate = uniquifyFileName(desired, (n) => {
      const l = n.toLowerCase();
      if (l === own && !checked.has(l)) return false;
      return checked.has(l) || reserved.has(l) || !!extraTaken?.has(l);
    });
    if (!(await fileExists(dir, candidate))) return candidate;
    checked.add(candidate.toLowerCase());
  }
  throw new Error('Could not find a free file name');
}

export async function getFileInFolder(dir: FileSystemDirectoryHandle, name: string): Promise<File> {
  const fh = await dir.getFileHandle(name);
  return fh.getFile();
}

export async function deleteFileInFolder(dir: FileSystemDirectoryHandle, name: string): Promise<void> {
  try {
    await dir.removeEntry(name);
  } catch (err) {
    if ((err as DOMException)?.name !== 'NotFoundError') throw err;
  }
}

/**
 * Rename a file inside `dir`. Uses FileSystemHandle.move() when the browser
 * supports it for local files; otherwise streams a copy and removes the original.
 */
export async function renameFileInFolder(dir: FileSystemDirectoryHandle, from: string, to: string): Promise<void> {
  if (from === to) return;
  if (await fileExists(dir, to)) {
    // Case-only rename on case-insensitive file systems: isSameEntry tells us it's the same file.
    const a = await dir.getFileHandle(from);
    const b = await dir.getFileHandle(to);
    if (!(await a.isSameEntry(b))) {
      throw new DOMException(`A file named "${to}" already exists`, 'InvalidModificationError');
    }
  }
  const handle = await dir.getFileHandle(from);
  const movable = handle as unknown as { move?: (name: string) => Promise<void> };
  if (typeof movable.move === 'function') {
    try {
      await movable.move(to);
      return;
    } catch (err) {
      const name = (err as DOMException)?.name;
      if (name !== 'NotSupportedError' && name !== 'TypeError' && name !== 'NotAllowedError') throw err;
    }
  }
  const copy = async (src: string, dst: string) => {
    const file = await (await dir.getFileHandle(src)).getFile();
    const w = await (await dir.getFileHandle(dst, { create: true })).createWritable();
    await file.stream().pipeTo(w);
    await dir.removeEntry(src);
  };
  if (from.toLowerCase() === to.toLowerCase()) {
    // On case-insensitive file systems "a" and "A" are the same entry:
    // copying onto it and deleting the source would delete the file.
    const tmp = `${to}.renaming-${Date.now()}`;
    await copy(from, tmp);
    await copy(tmp, to);
  } else {
    await copy(from, to);
  }
}
