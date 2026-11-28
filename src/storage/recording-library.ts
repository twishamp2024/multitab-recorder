/**
 * Persistent recording history (metadata only) in IndexedDB.
 * Survives popup closure, service-worker shutdown and Chrome restarts.
 */
import type { RecordingRecord, RecordStatus } from '../shared/types';
import { idbDelete, idbGet, idbGetAll, idbPut, idbUpdate } from './indexeddb';

export const ACTIVE_STATUSES: readonly RecordStatus[] = ['recording', 'paused', 'finalizing'];

export async function putRecord(record: RecordingRecord): Promise<RecordingRecord> {
  const next = { ...record, updatedAt: Date.now() };
  await idbPut('recordings', next);
  return next;
}

export function getRecord(id: string): Promise<RecordingRecord | undefined> {
  return idbGet<RecordingRecord>('recordings', id);
}

/** Newest first. */
export async function listRecords(): Promise<RecordingRecord[]> {
  const all = await idbGetAll<RecordingRecord>('recordings');
  return all.sort((a, b) => b.startedAt - a.startedAt);
}

export async function updateRecord(
  id: string,
  patch: Partial<RecordingRecord> | ((r: RecordingRecord) => Partial<RecordingRecord>),
): Promise<RecordingRecord | undefined> {
  return idbUpdate<RecordingRecord>('recordings', id, (cur) => {
    if (!cur) return undefined;
    const p = typeof patch === 'function' ? patch(cur) : patch;
    return { ...cur, ...p, id: cur.id, updatedAt: Date.now() };
  });
}

export function deleteRecord(id: string): Promise<undefined> {
  return idbDelete('recordings', id);
}

/** File names already used by library entries in a given folder (for collision checks). */
export async function namesInFolder(folderId: string, excludeId?: string): Promise<Set<string>> {
  const all = await idbGetAll<RecordingRecord>('recordings');
  const names = new Set<string>();
  for (const r of all) {
    if (r.id === excludeId) continue;
    if (r.location.kind === 'folder' && r.location.folderId === folderId) names.add(r.location.fileName.toLowerCase());
    else if (r.targetFolderId === folderId && ACTIVE_STATUSES.includes(r.status)) names.add(r.fileName.toLowerCase());
  }
  return names;
}

/**
 * Mark every record that claims to be in progress, but is not backed by a live
 * session, as interrupted. Returns the affected records.
 */
export async function markStaleAsInterrupted(isLive: (id: string) => boolean, reason: string): Promise<RecordingRecord[]> {
  const all = await idbGetAll<RecordingRecord>('recordings');
  const changed: RecordingRecord[] = [];
  for (const r of all) {
    if (!ACTIVE_STATUSES.includes(r.status) || isLive(r.id)) continue;
    const updated = await updateRecord(r.id, {
      status: r.stagingName ? 'interrupted' : 'failed',
      error: r.stagingName ? reason : `${reason} The recording was written directly and could not be recovered.`,
      endedAt: r.endedAt ?? r.updatedAt,
    });
    if (updated) changed.push(updated);
  }
  return changed;
}
