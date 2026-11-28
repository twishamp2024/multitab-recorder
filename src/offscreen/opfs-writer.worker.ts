/// <reference lib="webworker" />
/**
 * Dedicated worker that writes recording chunks into the Origin Private File
 * System using FileSystemSyncAccessHandle.
 *
 * Sync access handles write *in place* (no swap file, no buffering of the
 * whole recording in RAM) and `flush()` persists the bytes, so whatever was
 * written survives a crash of the offscreen document or of Chrome itself and
 * can be recovered later. Sync access handles are only available in dedicated
 * workers, which is why this lives in a worker.
 */
import { STAGING_DIR } from '../shared/constants';

interface SyncHandle {
  write(buffer: ArrayBufferView | ArrayBuffer, opts?: { at?: number }): number;
  flush(): void;
  close(): void;
  getSize(): number;
  truncate(size: number): void;
}

interface OpenFile {
  handle: SyncHandle;
  offset: number;
  writesSinceFlush: number;
  lastFlush: number;
}

export type WorkerRequest =
  | { reqId: number; op: 'open'; key: string; name: string }
  | { reqId: number; op: 'write'; key: string; data: ArrayBuffer }
  | { reqId: number; op: 'close'; key: string }
  | { reqId: number; op: 'abort'; key: string };

export type WorkerResponse =
  | { reqId: number; ok: true; value: number }
  | { reqId: number; ok: false; error: { name: string; message: string } };

const FLUSH_EVERY_WRITES = 5;
const FLUSH_EVERY_MS = 3000;

const files = new Map<string, OpenFile>();
let stagingDir: Promise<FileSystemDirectoryHandle> | null = null;

function getStagingDir(): Promise<FileSystemDirectoryHandle> {
  stagingDir ??= navigator.storage.getDirectory().then((root) => root.getDirectoryHandle(STAGING_DIR, { create: true }));
  return stagingDir;
}

async function handle(req: WorkerRequest): Promise<number> {
  switch (req.op) {
    case 'open': {
      if (files.has(req.key)) throw new DOMException(`Staging file ${req.key} already open`, 'InvalidStateError');
      const dir = await getStagingDir();
      const fh = await dir.getFileHandle(req.name, { create: true });
      const sync = (await (fh as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle());
      sync.truncate(0);
      files.set(req.key, { handle: sync, offset: 0, writesSinceFlush: 0, lastFlush: Date.now() });
      return 0;
    }
    case 'write': {
      const f = files.get(req.key);
      if (!f) throw new DOMException(`Staging file ${req.key} is not open`, 'InvalidStateError');
      const view = new Uint8Array(req.data);
      let written = 0;
      while (written < view.byteLength) {
        const n = f.handle.write(view.subarray(written), { at: f.offset + written });
        if (n <= 0) throw new DOMException('Short write to staging file (disk full?)', 'QuotaExceededError');
        written += n;
      }
      f.offset += written;
      f.writesSinceFlush++;
      const now = Date.now();
      if (f.writesSinceFlush >= FLUSH_EVERY_WRITES || now - f.lastFlush >= FLUSH_EVERY_MS) {
        f.handle.flush();
        f.writesSinceFlush = 0;
        f.lastFlush = now;
      }
      return f.offset;
    }
    case 'close': {
      const f = files.get(req.key);
      if (!f) return 0;
      files.delete(req.key);
      try {
        f.handle.flush();
      } finally {
        f.handle.close();
      }
      return f.offset;
    }
    case 'abort': {
      const f = files.get(req.key);
      files.delete(req.key);
      if (f) {
        try {
          f.handle.flush();
        } catch {
          /* ignore */
        }
        f.handle.close();
      }
      return f?.offset ?? 0;
    }
  }
}

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  handle(req).then(
    (value) => (self as unknown as Worker).postMessage({ reqId: req.reqId, ok: true, value } satisfies WorkerResponse),
    (err: unknown) => {
      const e = err as { name?: string; message?: string };
      (self as unknown as Worker).postMessage({
        reqId: req.reqId,
        ok: false,
        error: { name: e?.name ?? 'Error', message: e?.message ?? String(err) },
      } satisfies WorkerResponse);
    },
  );
};
