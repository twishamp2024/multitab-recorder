/**
 * Chunk sinks receive MediaRecorder blobs (one per timeslice) and put them on
 * disk immediately, so memory usage stays flat no matter how long a recording
 * runs.
 */
import type { WorkerRequest, WorkerResponse } from '../offscreen/opfs-writer.worker';
import { STAGING_DIR } from '../shared/constants';

export interface ChunkSink {
  readonly kind: 'staged' | 'direct';
  /** Append one chunk. Rejects on write failure (disk full, permission revoked...). */
  write(chunk: Blob): Promise<void>;
  /** Flush and close. After this the bytes are durable. Returns total bytes. */
  close(): Promise<number>;
  /** Best-effort close after a failure; keeps what was written. Resolves true if the written bytes are durable. */
  abort(): Promise<boolean>;
  /** Close and throw away everything (failed start). */
  discard(): Promise<void>;
  readonly bytesWritten: number;
}

// ---------------------------------------------------------------------------
// Staged sink: OPFS + sync access handle in a dedicated worker
// ---------------------------------------------------------------------------

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Promise-based RPC client for opfs-writer.worker.ts (one worker shared by all sessions). */
export class OpfsWriterClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: number) => void; reject: (e: Error) => void }>();

  constructor(worker: Worker) {
    this.worker = worker;
    this.worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const res = ev.data;
      const p = this.pending.get(res.reqId);
      if (!p) return;
      this.pending.delete(res.reqId);
      if (res.ok) p.resolve(res.value);
      else p.reject(Object.assign(new Error(res.error.message), { name: res.error.name }));
    };
    this.worker.onerror = (ev) => {
      const err = new Error(`Staging writer crashed: ${ev.message}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
  }

  call(req: DistributiveOmit<WorkerRequest, 'reqId'>, transfer: Transferable[] = []): Promise<number> {
    const reqId = this.nextId++;
    return new Promise<number>((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      this.worker.postMessage({ ...req, reqId } as WorkerRequest, transfer);
    });
  }
}

export class StagedSink implements ChunkSink {
  readonly kind = 'staged' as const;
  private _bytes = 0;
  private closed = false;

  private constructor(
    private client: OpfsWriterClient,
    private key: string,
    private stagingName: string,
  ) {}

  static async open(client: OpfsWriterClient, key: string, stagingName: string): Promise<StagedSink> {
    await client.call({ op: 'open', key, name: stagingName });
    return new StagedSink(client, key, stagingName);
  }

  get bytesWritten(): number {
    return this._bytes;
  }

  async write(chunk: Blob): Promise<void> {
    if (this.closed) throw new DOMException('Sink closed', 'InvalidStateError');
    if (chunk.size === 0) return;
    const data = await chunk.arrayBuffer();
    this._bytes = await this.client.call({ op: 'write', key: this.key, data }, [data]);
  }

  async close(): Promise<number> {
    if (this.closed) return this._bytes;
    this.closed = true;
    const size = await this.client.call({ op: 'close', key: this.key });
    this._bytes = size || this._bytes;
    return this._bytes;
  }

  async abort(): Promise<boolean> {
    if (this.closed) return true;
    this.closed = true;
    try {
      await this.client.call({ op: 'abort', key: this.key });
    } catch {
      /* handle may already be gone; bytes written in place stay on disk */
    }
    return true; // in-place writes: everything written so far is kept
  }

  async discard(): Promise<void> {
    await this.abort();
    await deleteStagedFile(this.stagingName);
  }
}

// ---------------------------------------------------------------------------
// Direct sink: FileSystemWritableFileStream on the destination file
// ---------------------------------------------------------------------------

export class DirectSink implements ChunkSink {
  readonly kind = 'direct' as const;
  private _bytes = 0;
  private closed = false;

  private constructor(
    private writable: FileSystemWritableFileStream,
    private dir: FileSystemDirectoryHandle,
    private fileName: string,
  ) {}

  static async open(dir: FileSystemDirectoryHandle, fileName: string): Promise<DirectSink> {
    const fh = await dir.getFileHandle(fileName, { create: true });
    const writable = await fh.createWritable({ keepExistingData: false });
    return new DirectSink(writable, dir, fileName);
  }

  get bytesWritten(): number {
    return this._bytes;
  }

  async write(chunk: Blob): Promise<void> {
    if (this.closed) throw new DOMException('Sink closed', 'InvalidStateError');
    if (chunk.size === 0) return;
    // Chrome spools the written bytes to a swap file on disk, not to memory.
    await this.writable.write(chunk);
    this._bytes += chunk.size;
  }

  async close(): Promise<number> {
    if (this.closed) return this._bytes;
    this.closed = true;
    await this.writable.close(); // atomically commits the swap file to the real file
    return this._bytes;
  }

  async abort(): Promise<boolean> {
    if (this.closed) return this._bytes > 0;
    this.closed = true;
    // Commit what we have instead of discarding it. After a failed write the
    // stream is errored: close() rejects and Chrome drops the swap file.
    try {
      await this.writable.close();
      return true;
    } catch {
      await this.writable.abort().catch(() => undefined);
      this._bytes = 0;
      await this.dir.removeEntry(this.fileName).catch(() => undefined); // empty placeholder
      return false;
    }
  }

  async discard(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      await this.writable.abort().catch(() => undefined);
    }
    await this.dir.removeEntry(this.fileName).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Staging area helpers (usable from any window context of the extension)
// ---------------------------------------------------------------------------

export async function getStagingDirectory(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(STAGING_DIR, { create: true });
}

export async function getStagedFile(stagingName: string): Promise<File | null> {
  try {
    const dir = await getStagingDirectory();
    const fh = await dir.getFileHandle(stagingName);
    return await fh.getFile();
  } catch {
    return null;
  }
}

export async function deleteStagedFile(stagingName: string): Promise<void> {
  try {
    const dir = await getStagingDirectory();
    await dir.removeEntry(stagingName);
  } catch {
    /* already gone */
  }
}

export async function listStagedFiles(): Promise<string[]> {
  const dir = await getStagingDirectory();
  const names: string[] = [];
  for await (const [name, handle] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
    if (handle.kind === 'file') names.push(name);
  }
  return names;
}
