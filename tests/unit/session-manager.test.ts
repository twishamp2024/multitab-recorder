import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChunkSink } from '../../src/recording/chunk-sink';
import type { FinalizeInput, FinalizeOutcome, RecorderLike, SessionManagerDeps, StartSessionInput } from '../../src/recording/recording-types';
import { SessionManager, FINISHED_LINGER_MS } from '../../src/recording/session-manager';
import type { AcquiredMedia } from '../../src/recording/tab-capture';
import { DEFAULT_SETTINGS } from '../../src/shared/constants';
import { buildRecordingConfig } from '../../src/recording/media-recorder';
import type { RecordingRecord, SessionEvent, SessionSnapshot } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------

class FakeTrack extends EventTarget {
  stopped = false;
  constructor(readonly kind: 'video' | 'audio') {
    super();
  }
  stop() {
    this.stopped = true;
  }
  getSettings() {
    return { width: 1280, height: 720 };
  }
  end() {
    this.dispatchEvent(new Event('ended'));
  }
}

class FakeRecorder implements RecorderLike {
  state: RecorderLike['state'] = 'inactive';
  mimeType: string;
  ondataavailable: RecorderLike['ondataavailable'] = null;
  onstop: RecorderLike['onstop'] = null;
  onerror: RecorderLike['onerror'] = null;
  calls: string[] = [];
  constructor(mime: string) {
    this.mimeType = mime || 'video/webm';
  }
  start() {
    this.state = 'recording';
    this.calls.push('start');
  }
  pause() {
    this.state = 'paused';
    this.calls.push('pause');
  }
  resume() {
    this.state = 'recording';
    this.calls.push('resume');
  }
  stop() {
    this.calls.push('stop');
    this.state = 'inactive';
    // Like the real thing: final dataavailable, then stop – asynchronously.
    setTimeout(() => {
      this.ondataavailable?.({ data: new Blob(['final']) });
      this.onstop?.();
    }, 0);
  }
  emit(text: string) {
    this.ondataavailable?.({ data: new Blob([text]) });
  }
  fail(name = 'UnknownError') {
    this.onerror?.({ error: { name, message: 'encoder exploded' } });
  }
}

class FakeSink implements ChunkSink {
  readonly kind: 'staged' | 'direct';
  chunks: string[] = [];
  closed = false;
  aborted = false;
  failNext = false;
  constructor(kind: 'staged' | 'direct' = 'staged') {
    this.kind = kind;
  }
  get bytesWritten() {
    return this.chunks.reduce((n, c) => n + c.length, 0);
  }
  async write(b: Blob) {
    if (this.failNext) throw new DOMException('disk full', 'QuotaExceededError');
    this.chunks.push(await b.text());
  }
  async close() {
    this.closed = true;
    return this.bytesWritten;
  }
  /** Simulates Chrome dropping the swap file of an errored direct writable. */
  loseOnAbort = false;
  discarded = false;
  async abort() {
    this.aborted = true;
    if (this.loseOnAbort) {
      this.chunks = [];
      return false;
    }
    return true;
  }
  async discard() {
    this.discarded = true;
  }
}

interface Harness {
  manager: SessionManager;
  recorders: Map<string, FakeRecorder>;
  sinks: Map<string, FakeSink>;
  tracks: Map<string, FakeTrack>;
  records: Map<string, RecordingRecord>;
  events: SessionEvent[];
  finalizeCalls: FinalizeInput[];
  clock: { t: number };
  deps: SessionManagerDeps;
  releases: string[];
}

function harness(overrides: Partial<SessionManagerDeps> = {}): Harness {
  const recorders = new Map<string, FakeRecorder>();
  const sinks = new Map<string, FakeSink>();
  const tracks = new Map<string, FakeTrack>();
  const records = new Map<string, RecordingRecord>();
  const events: SessionEvent[] = [];
  const finalizeCalls: FinalizeInput[] = [];
  const releases: string[] = [];
  const clock = { t: 1_000_000 };
  let lastStream = '';
  const deps: SessionManagerDeps = {
    acquireMedia: async (streamId): Promise<AcquiredMedia> => {
      if (streamId === 'bad') throw new Error('Permission dismissed');
      lastStream = streamId;
      const video = new FakeTrack('video');
      const audio = new FakeTrack('audio');
      tracks.set(streamId, video);
      return {
        recordStream: { getAudioTracks: () => [audio], getTracks: () => [video, audio] } as unknown as MediaStream,
        videoTrack: video as unknown as MediaStreamTrack,
        hasTabAudio: true,
        hasMicrophone: false,
        warnings: [],
        release: () => releases.push(streamId),
      };
    },
    pickMimeType: (_p, withAudio) => (withAudio ? 'video/webm;codecs=vp9,opus' : 'video/webm;codecs=vp9'),
    createRecorder: (_stream, opts) => {
      const r = new FakeRecorder(opts.mimeType);
      recorders.set(lastStream, r);
      return r;
    },
    getFolder: async () => undefined,
    queryPermission: async () => 'missing',
    uniqueName: async (_f, d) => d,
    releaseName: () => undefined,
    openStagedSink: async (id) => {
      const s = new FakeSink('staged');
      sinks.set(id, s);
      return s;
    },
    openDirectSink: async () => new FakeSink('direct'),
    finalize: async (input): Promise<FinalizeOutcome> => {
      finalizeCalls.push(input);
      return {
        status: 'completed',
        location: { kind: 'download', downloadId: 1, path: `C:/Downloads/${input.record.fileName}`, fileName: input.record.fileName },
        fileName: input.record.fileName,
        sizeBytes: input.record.sizeBytes,
        stagingKept: false,
      };
    },
    library: {
      put: async (r) => void records.set(r.id, { ...r }),
      update: async (id, patch) => {
        const cur = records.get(id);
        if (cur) records.set(id, { ...cur, ...patch });
      },
    },
    estimateAvailableBytes: async () => 10 * 1024 ** 3,
    lowDiskThresholdBytes: 1024 ** 3,
    onChange: () => undefined,
    onEvent: (e) => events.push(e),
    now: () => clock.t,
    setInterval: () => 0,
    clearInterval: () => undefined,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    ...overrides,
  };
  return { manager: new SessionManager(deps), recorders, sinks, tracks, records, events, finalizeCalls, clock, deps, releases };
}

function input(n: number, extra: Partial<StartSessionInput> = {}): StartSessionInput {
  return {
    sessionId: `s${n}`,
    streamId: `stream${n}`,
    tab: { id: 100 + n, windowId: 1, title: `Tab ${n}`, url: `https://site${n}.test/`, active: n === 1, audible: true },
    config: buildRecordingConfig(DEFAULT_SETTINGS, () => true),
    fileName: `Tab ${n}.webm`,
    folderId: null,
    downloadsSubfolder: 'MultiTab Recorder',
    ...extra,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 5));

async function finished(h: Harness, id: string) {
  return h.manager.whenFinalized(id);
}

// ---------------------------------------------------------------------------

describe('SessionManager – concurrency', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it('runs five independent sessions, each with its own recorder, sink and file', async () => {
    for (let i = 1; i <= 5; i++) await h.manager.start(input(i));
    expect(h.manager.list().map((s) => s.status)).toEqual(Array(5).fill('recording'));
    expect(new Set(h.recorders.values()).size).toBe(5);
    expect(new Set(h.sinks.values()).size).toBe(5);

    h.recorders.get('stream1')!.emit('a1');
    h.recorders.get('stream3')!.emit('c1');
    h.recorders.get('stream1')!.emit('a2');
    await flush();
    expect(h.sinks.get('s1')!.chunks).toEqual(['a1', 'a2']);
    expect(h.sinks.get('s3')!.chunks).toEqual(['c1']);
    expect(h.sinks.get('s2')!.chunks).toEqual([]);
  });

  it('rejects a second recording of the same tab but allows other tabs', async () => {
    await h.manager.start(input(1));
    await expect(h.manager.start(input(9, { tab: input(1).tab }))).rejects.toMatchObject({ code: 'ALREADY_RECORDING' });
    await expect(h.manager.start(input(2))).resolves.toMatchObject({ status: 'recording' });
  });

  it('pausing one session does not affect the others; paused time is excluded', async () => {
    await h.manager.start(input(1));
    await h.manager.start(input(2));
    h.clock.t += 10_000;
    h.manager.pause('s1');
    h.clock.t += 5_000;
    const snaps = Object.fromEntries(h.manager.list().map((s) => [s.id, s]));
    expect(snaps.s1!.status).toBe('paused');
    expect(snaps.s1!.activeMs).toBe(10_000);
    expect(snaps.s2!.status).toBe('recording');
    expect(snaps.s2!.activeMs).toBe(15_000);
    expect(h.recorders.get('stream2')!.calls).toEqual(['start']);

    h.manager.resume('s1');
    h.clock.t += 2_000;
    expect(h.manager.get('s1')!.activeMs()).toBe(12_000);
    expect(h.events.map((e) => `${e.kind}:${e.session.id}`)).toEqual(['started:s1', 'started:s2', 'paused:s1', 'resumed:s1']);
  });

  it('stopping one session finalizes only that session', async () => {
    await h.manager.start(input(1));
    await h.manager.start(input(2));
    await h.manager.start(input(3));
    h.recorders.get('stream2')!.emit('b1');
    h.clock.t += 3_000;
    h.manager.stop('s2');
    const outcome = await finished(h, 's2');
    expect(outcome?.status).toBe('completed');
    expect(h.sinks.get('s2')!.chunks).toEqual(['b1', 'final']);
    expect(h.sinks.get('s2')!.closed).toBe(true);
    expect(h.releases).toEqual(['stream2']);
    expect(h.finalizeCalls).toHaveLength(1);
    expect(h.finalizeCalls[0]!.durationMs).toBe(3_000);
    expect(h.records.get('s2')!.status).toBe('completed');
    const statuses = Object.fromEntries(h.manager.list().map((s) => [s.id, s.status]));
    expect(statuses).toMatchObject({ s1: 'recording', s2: 'completed', s3: 'recording' });
    expect(h.recorders.get('stream1')!.state).toBe('recording');
    expect(h.recorders.get('stream3')!.state).toBe('recording');
  });

  it('never claims "saved" before finalization finished', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = harness({
      finalize: async (inp) => {
        await gate;
        return { status: 'completed', location: { kind: 'none' }, fileName: inp.record.fileName, sizeBytes: 1, stagingKept: false };
      },
    });
    await slow.manager.start(input(1));
    slow.manager.stop('s1');
    await flush();
    expect(slow.manager.get('s1')!.status).toBe('finalizing');
    expect(slow.events.some((e) => e.kind === 'completed')).toBe(false);
    release();
    await slow.manager.whenFinalized('s1');
    expect(slow.manager.get('s1')!.status).toBe('completed');
    expect(slow.events.at(-1)!.kind).toBe('completed');
  });

  it('stops a session when its tab closes (track ended) without touching others', async () => {
    await h.manager.start(input(1));
    await h.manager.start(input(2));
    h.tracks.get('stream1')!.end();
    const outcome = await finished(h, 's1');
    expect(outcome?.status).toBe('completed');
    expect(h.records.get('s1')!.note).toMatch(/tab was closed/i);
    expect(h.manager.get('s2')!.status).toBe('recording');
  });

  it('removes finished sessions from the live list after a delay', async () => {
    vi.useFakeTimers();
    try {
      const hh = harness({ setTimeout: (fn, ms) => setTimeout(fn, ms) });
      await hh.manager.start(input(1));
      hh.manager.stop('s1');
      await vi.runAllTimersAsync();
      expect(hh.manager.list()).toHaveLength(0);
      expect(FINISHED_LINGER_MS).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SessionManager – error isolation', () => {
  it('a failed start leaves no session behind and other sessions keep running', async () => {
    const h = harness();
    await h.manager.start(input(1));
    await expect(h.manager.start(input(2, { streamId: 'bad' }))).rejects.toMatchObject({ code: 'CAPTURE_FAILED' });
    expect(h.manager.list().map((s) => s.id)).toEqual(['s1']);
    expect(h.records.has('s2')).toBe(false);
  });

  it('a disk write failure fails only that session and keeps the partial data', async () => {
    const h = harness();
    await h.manager.start(input(1));
    await h.manager.start(input(2));
    h.recorders.get('stream1')!.emit('ok1');
    await flush();
    h.sinks.get('s1')!.failNext = true;
    h.recorders.get('stream1')!.emit('boom');
    h.recorders.get('stream2')!.emit('fine');
    await h.manager.whenFinalized('s1');
    const s1 = h.manager.get('s1')!;
    expect(s1.status).toBe('failed');
    expect(s1.error).toMatch(/disk full/);
    expect(h.sinks.get('s1')!.aborted).toBe(true);
    expect(h.records.get('s1')!.status).toBe('failed');
    // partial bytes were handed to finalize
    expect(h.finalizeCalls[0]!.record.id).toBe('s1');
    expect(h.manager.get('s2')!.status).toBe('recording');
    expect(h.sinks.get('s2')!.chunks).toEqual(['fine']);
    expect(h.events.find((e) => e.kind === 'failed')?.session.id).toBe('s1');
  });

  it('a MediaRecorder error fails only that session', async () => {
    const h = harness();
    await h.manager.start(input(1));
    await h.manager.start(input(2));
    h.recorders.get('stream2')!.emit('x');
    await flush();
    h.recorders.get('stream2')!.fail('EncodingError');
    await h.manager.whenFinalized('s2');
    expect(h.manager.get('s2')!.status).toBe('failed');
    expect(h.manager.get('s2')!.error).toMatch(/EncodingError/);
    expect(h.manager.get('s1')!.status).toBe('recording');
  });

  it('a failure with no data marks the record failed without finalizing', async () => {
    const h = harness();
    await h.manager.start(input(1));
    h.sinks.get('s1')!.failNext = true;
    h.recorders.get('stream1')!.emit('boom');
    await h.manager.whenFinalized('s1');
    // the final chunk after stop() is skipped once writes failed
    expect(h.finalizeCalls).toHaveLength(0);
    expect(h.records.get('s1')!.status).toBe('failed');
  });

  it('a finalize exception keeps staged data recoverable (interrupted)', async () => {
    const h = harness({
      finalize: async () => {
        throw new Error('folder vanished');
      },
    });
    await h.manager.start(input(1));
    h.manager.stop('s1');
    const out = await h.manager.whenFinalized('s1');
    expect(out?.status).toBe('interrupted');
    expect(h.records.get('s1')!.status).toBe('interrupted');
    expect(h.records.get('s1')!.stagingName).toBe('s1.webm');
  });

  it('pending-save outcome is reported as a warning, not as saved', async () => {
    const h = harness({
      finalize: async (inp) => ({ status: 'pending-save', location: { kind: 'none' }, fileName: inp.record.fileName, sizeBytes: 5, stagingKept: true, note: 'confirm access' }),
    });
    await h.manager.start(input(1));
    h.manager.stop('s1');
    await h.manager.whenFinalized('s1');
    expect(h.records.get('s1')!.status).toBe('pending-save');
    expect(h.events.some((e) => e.kind === 'completed')).toBe(false);
    expect(h.events.at(-1)).toMatchObject({ kind: 'warning', message: 'confirm access' });
  });
});

describe('SessionManager – edge cases found in review', () => {
  it('direct-mode write failure that loses the swap file is reported as nothing saved', async () => {
    const folder = { id: 'dir1', name: 'F', displayPath: '', handle: {} as FileSystemDirectoryHandle, addedAt: 0 };
    const sink = new FakeSink('direct');
    sink.loseOnAbort = true;
    const h = harness({ getFolder: async () => folder, queryPermission: async () => 'granted', openDirectSink: async () => sink });
    const cfg = buildRecordingConfig({ ...DEFAULT_SETTINGS, storageMode: 'folder', writeMode: 'direct' }, () => true);
    await h.manager.start(input(1, { config: cfg, folderId: 'dir1' }));
    h.recorders.get('stream1')!.emit('ok');
    await flush();
    sink.failNext = true;
    h.recorders.get('stream1')!.emit('boom');
    await h.manager.whenFinalized('s1');
    expect(h.finalizeCalls).toHaveLength(0);
    expect(h.records.get('s1')).toMatchObject({ status: 'failed', sizeBytes: 0, location: { kind: 'none' } });
    expect(h.records.get('s1')!.error).toMatch(/Nothing could be saved/);
  });

  it('a stop requested while the session is still starting is honoured', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness();
    const origPut = h.deps.library.put;
    h.deps.library.put = async (r) => {
      await gate;
      return origPut(r);
    };
    const started = h.manager.start(input(1));
    await flush();
    expect(h.manager.get('s1')!.status).toBe('starting');
    h.manager.stopByTab(101);
    release();
    await started;
    const out = await h.manager.whenFinalized('s1');
    expect(out?.status).toBe('completed');
  });

  it('a start failing after the record was written marks it failed and discards the sink', async () => {
    const h = harness({
      createRecorder: () => {
        throw new DOMException('codec not supported', 'NotSupportedError');
      },
    });
    await expect(h.manager.start(input(1))).rejects.toMatchObject({ code: 'CAPTURE_FAILED' });
    expect(h.records.get('s1')).toMatchObject({ status: 'failed', location: { kind: 'none' } });
    expect(h.sinks.get('s1')!.discarded).toBe(true);
    expect(h.releases).toEqual(['stream1']);
  });
});

describe('SessionManager – destinations', () => {
  const folder = { id: 'dir1', name: 'ChromeRecordings', displayPath: 'D:\\MyRecordings\\ChromeRecordings', handle: {} as FileSystemDirectoryHandle, addedAt: 0 };

  it('uses the direct sink only with a granted folder', async () => {
    const direct = vi.fn(async () => new FakeSink('direct'));
    const h = harness({ getFolder: async () => folder, queryPermission: async () => 'granted', openDirectSink: direct });
    const cfg = { ...buildRecordingConfig({ ...DEFAULT_SETTINGS, storageMode: 'folder', writeMode: 'direct' }, () => true) };
    await h.manager.start(input(1, { config: cfg, folderId: 'dir1' }));
    expect(direct).toHaveBeenCalledOnce();
    expect(h.records.get('s1')!.location).toMatchObject({ kind: 'folder', folderId: 'dir1' });
    expect(h.records.get('s1')!.stagingName).toBeUndefined();
  });

  it('falls back to staging (with a warning) when folder access is not granted', async () => {
    const direct = vi.fn(async () => new FakeSink('direct'));
    const h = harness({ getFolder: async () => folder, queryPermission: async () => 'prompt', openDirectSink: direct });
    const cfg = buildRecordingConfig({ ...DEFAULT_SETTINGS, storageMode: 'folder', writeMode: 'direct' }, () => true);
    const snap = await h.manager.start(input(1, { config: cfg, folderId: 'dir1' }));
    expect(direct).not.toHaveBeenCalled();
    expect(h.records.get('s1')!.stagingName).toBe('s1.webm');
    expect(snap.warning).toMatch(/crash-safe staging/);
  });

  it('asks for a unique file name in the destination', async () => {
    const h = harness({
      getFolder: async () => folder,
      queryPermission: async () => 'granted',
      uniqueName: async (_f, d) => d.replace('.webm', ' (2).webm'),
    });
    const cfg = buildRecordingConfig({ ...DEFAULT_SETTINGS, storageMode: 'folder' }, () => true);
    const snap = await h.manager.start(input(1, { config: cfg, folderId: 'dir1' }));
    expect(snap.fileName).toBe('Tab 1 (2).webm');
  });

  it('emits a low disk space warning', async () => {
    let tick: (() => void) | null = null;
    let n = 0;
    const h = harness({
      estimateAvailableBytes: async () => 10,
      setInterval: (fn) => {
        if (n++ === 1) tick = fn; // second interval is the disk check
        return n;
      },
    });
    await h.manager.start(input(1));
    tick!();
    await flush();
    expect(h.events.some((e) => e.kind === 'warning' && /Low disk space/.test(e.message ?? ''))).toBe(true);
  });
});

describe('snapshots', () => {
  it('expose per-session state for the UI', async () => {
    const h = harness();
    const snap: SessionSnapshot = await h.manager.start(input(1));
    expect(snap).toMatchObject({ id: 's1', tabId: 101, status: 'recording', fileName: 'Tab 1.webm', hasAudio: true, width: 1280, height: 720 });
  });
});
