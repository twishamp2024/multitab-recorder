import { beforeEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { setIndexedDbFactoryForTesting } from '../../src/storage/indexeddb';
import {
  deleteRecord,
  getRecord,
  listRecords,
  markStaleAsInterrupted,
  namesInFolder,
  putRecord,
  updateRecord,
} from '../../src/storage/recording-library';
import { getSettings, updateSettings } from '../../src/storage/settings';
import { DEFAULT_SETTINGS } from '../../src/shared/constants';
import { uniqueNameInFolder, reserveName, releaseName, renameFileInFolder } from '../../src/storage/filesystem';
import { recordingPath } from '../../src/storage/library-actions';
import type { RecordingRecord } from '../../src/shared/types';

function rec(id: string, extra: Partial<RecordingRecord> = {}): RecordingRecord {
  return {
    id,
    fileName: `${id}.webm`,
    tabTitle: 'T',
    tabUrl: 'https://x.test',
    startedAt: Number(id.replace(/\D/g, '')) || 1,
    durationMs: 0,
    sizeBytes: 0,
    status: 'completed',
    mimeType: 'video/webm',
    quality: 'medium',
    hasAudio: true,
    hasMicrophone: false,
    location: { kind: 'none' },
    targetStorageMode: 'folder',
    targetFolderId: 'dir1',
    writeMode: 'staged',
    updatedAt: 0,
    ...extra,
  };
}

beforeEach(() => {
  setIndexedDbFactoryForTesting(new IDBFactory());
});

describe('settings', () => {
  it('returns defaults and persists patches', async () => {
    expect(await getSettings()).toEqual(DEFAULT_SETTINGS);
    await updateSettings({ quality: 'high', storageMode: 'folder' });
    expect(await getSettings()).toMatchObject({ quality: 'high', storageMode: 'folder', captureTabAudio: true });
  });
});

describe('recording library', () => {
  it('stores, lists newest first, updates and deletes metadata', async () => {
    await putRecord(rec('r1'));
    await putRecord(rec('r3'));
    await putRecord(rec('r2'));
    expect((await listRecords()).map((r) => r.id)).toEqual(['r3', 'r2', 'r1']);
    const u = await updateRecord('r2', { sizeBytes: 99, id: 'hijack' } as Partial<RecordingRecord>);
    expect(u).toMatchObject({ id: 'r2', sizeBytes: 99 });
    expect(await updateRecord('missing', { sizeBytes: 1 })).toBeUndefined();
    await deleteRecord('r1');
    expect(await getRecord('r1')).toBeUndefined();
  });

  it('concurrent updates of different records do not clobber each other', async () => {
    await putRecord(rec('a1'));
    await putRecord(rec('b2'));
    await Promise.all([updateRecord('a1', { sizeBytes: 1 }), updateRecord('b2', { sizeBytes: 2 }), updateRecord('a1', { durationMs: 5 })]);
    expect(await getRecord('a1')).toMatchObject({ sizeBytes: 1, durationMs: 5 });
    expect(await getRecord('b2')).toMatchObject({ sizeBytes: 2 });
  });

  it('marks stale in-progress records as interrupted (staged) or failed (direct)', async () => {
    await putRecord(rec('s1', { status: 'recording', stagingName: 's1.webm' }));
    await putRecord(rec('s2', { status: 'paused', writeMode: 'direct' }));
    await putRecord(rec('s3', { status: 'recording', stagingName: 's3.webm' }));
    await putRecord(rec('s4', { status: 'completed' }));
    const changed = await markStaleAsInterrupted((id) => id === 's3', 'Chrome closed.');
    expect(changed.map((r) => r.id).sort()).toEqual(['s1', 's2']);
    expect((await getRecord('s1'))!.status).toBe('interrupted');
    expect((await getRecord('s2'))!.status).toBe('failed');
    expect((await getRecord('s3'))!.status).toBe('recording');
    expect((await getRecord('s4'))!.status).toBe('completed');
  });

  it('collects names already used in a folder', async () => {
    await putRecord(rec('n1', { location: { kind: 'folder', folderId: 'dir1', folderName: 'F', displayPath: '', fileName: 'Lecture.webm' } }));
    await putRecord(rec('n2', { status: 'recording', fileName: 'Meet.webm' }));
    await putRecord(rec('n3', { location: { kind: 'folder', folderId: 'other', folderName: 'G', displayPath: '', fileName: 'Else.webm' } }));
    expect(await namesInFolder('dir1')).toEqual(new Set(['lecture.webm', 'meet.webm']));
  });
});

// Minimal in-memory FileSystemDirectoryHandle for collision / rename logic.
class MemFile {
  constructor(
    public name: string,
    public data = '',
  ) {}
  async getFile() {
    return new File([this.data], this.name);
  }
  async isSameEntry(o: MemFile) {
    return o === this;
  }
  async createWritable() {
    let buf = '';
    const self = this;
    return new WritableStream({
      write(c) {
        buf += typeof c === 'string' ? c : new TextDecoder().decode(c);
      },
      close() {
        self.data = buf;
      },
    });
  }
}
class MemDir {
  files = new Map<string, MemFile>();
  supportsMove = true;
  async getFileHandle(name: string, opts?: { create?: boolean }) {
    const key = name.toLowerCase();
    let f = this.files.get(key);
    if (!f && opts?.create) this.files.set(key, (f = new MemFile(name)));
    if (!f) throw new DOMException('nope', 'NotFoundError');
    const dir = this;
    if (dir.supportsMove)
      (f as unknown as { move: (n: string) => Promise<void> }).move = async (n: string) => {
        dir.files.delete(f!.name.toLowerCase());
        f!.name = n;
        dir.files.set(n.toLowerCase(), f!);
      };
    return f;
  }
  async removeEntry(name: string) {
    if (!this.files.delete(name.toLowerCase())) throw new DOMException('nope', 'NotFoundError');
  }
}

describe('filesystem helpers', () => {
  it('finds a free name considering disk, concurrent reservations and the library', async () => {
    const dir = new MemDir();
    await dir.getFileHandle('Lecture.webm', { create: true });
    await dir.getFileHandle('Lecture (3).webm', { create: true });
    reserveName('dirX', 'lecture (2).webm');
    const name = await uniqueNameInFolder(dir as unknown as FileSystemDirectoryHandle, 'Lecture.webm', 'dirX', new Set(['lecture (4).webm']));
    expect(name).toBe('Lecture (5).webm');
    releaseName('dirX', 'lecture (2).webm');
    expect(await uniqueNameInFolder(dir as unknown as FileSystemDirectoryHandle, 'Lecture.webm', 'dirX')).toBe('Lecture (2).webm');
  });

  it('renames with move() and falls back to copy + delete', async () => {
    const dir = new MemDir();
    (await dir.getFileHandle('a.webm', { create: true })).data = 'AAA';
    await renameFileInFolder(dir as unknown as FileSystemDirectoryHandle, 'a.webm', 'b.webm');
    expect(Array.from(dir.files.keys())).toEqual(['b.webm']);

    const dir2 = new MemDir();
    dir2.supportsMove = false;
    (await dir2.getFileHandle('a.webm', { create: true })).data = 'BBB';
    await renameFileInFolder(dir2 as unknown as FileSystemDirectoryHandle, 'a.webm', 'c.webm');
    expect(Array.from(dir2.files.keys())).toEqual(['c.webm']);
    expect(dir2.files.get('c.webm')!.data).toBe('BBB');
  });

  it('keeps the file on a case-only rename without move() support', async () => {
    const dir = new MemDir();
    dir.supportsMove = false;
    (await dir.getFileHandle('talk.webm', { create: true })).data = 'DATA';
    await renameFileInFolder(dir as unknown as FileSystemDirectoryHandle, 'talk.webm', 'Talk.webm');
    expect(Array.from(dir.files.values()).map((f) => [f.name, f.data])).toEqual([['Talk.webm', 'DATA']]);
  });

  it('refuses to overwrite another file when renaming', async () => {
    const dir = new MemDir();
    await dir.getFileHandle('a.webm', { create: true });
    await dir.getFileHandle('b.webm', { create: true });
    await expect(renameFileInFolder(dir as unknown as FileSystemDirectoryHandle, 'a.webm', 'b.webm')).rejects.toThrow(/already exists/);
  });
});

describe('library paths', () => {
  it('builds a copyable path from the folder label', () => {
    expect(recordingPath(rec('p1', { location: { kind: 'folder', folderId: 'd', folderName: 'ChromeRecordings', displayPath: 'D:\\MyRecordings\\ChromeRecordings\\', fileName: 'x.webm' } }))).toBe(
      'D:\\MyRecordings\\ChromeRecordings\\x.webm',
    );
    expect(recordingPath(rec('p2', { location: { kind: 'folder', folderId: 'd', folderName: 'Rec', displayPath: '/home/me/Rec', fileName: 'x.webm' } }))).toBe('/home/me/Rec/x.webm');
    expect(recordingPath(rec('p3', { location: { kind: 'download', downloadId: 3, path: 'C:\\Users\\me\\Downloads\\x.webm', fileName: 'x.webm' } }))).toBe(
      'C:\\Users\\me\\Downloads\\x.webm',
    );
    expect(recordingPath(rec('p4'))).toBeNull();
  });
});
