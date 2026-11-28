/**
 * Concurrent recording engine.
 *
 * Every recorded tab gets its own RecordingSession with its own MediaStream,
 * MediaRecorder, chunk sink, write queue, timers and error state. Sessions
 * never share mutable state, so pausing, stopping or failing one has no effect
 * on the others, and the currently active tab is irrelevant once a session has
 * started (capture is bound to the tab id that produced the stream id).
 *
 * There is no artificial cap on the number of sessions; the browser and the
 * hardware decide. Resource failures surface per session.
 */
import { RecorderError } from '../messaging/message-handler';
import { METADATA_PERSIST_INTERVAL_MS, RECORDER_TIMESLICE_MS, WRITE_BACKLOG_WARN_BYTES, DISK_CHECK_INTERVAL_MS } from '../shared/constants';
import { formatBytes } from '../shared/utilities';
import type { FolderRecord, RecordingRecord, SessionSnapshot, SessionStatus } from '../shared/types';
import { errorMessage, SerialQueue } from '../shared/utilities';
import type { ChunkSink } from './chunk-sink';
import type { FinalizeOutcome, RecorderLike, SessionManagerDeps, StartSessionInput } from './recording-types';
import type { AcquiredMedia } from './tab-capture';

/** Completed/failed sessions stay visible in the live list for a moment. */
export const FINISHED_LINGER_MS = 8000;

export class RecordingSession {
  status: SessionStatus = 'starting';
  readonly startedAt: number;
  private activeAccumMs = 0;
  private resumedAt: number | null = null;
  bytesWritten = 0;
  pendingBytes = 0;
  writeFailed = false;
  /** Name reserved in the destination folder (released exactly once). */
  reservedName?: string;
  /** A stop arrived while the session was still starting. */
  stopRequested = false;
  recordPersisted = false;
  error?: string;
  warning?: string;
  fileName: string;
  folder: FolderRecord | undefined;
  media!: AcquiredMedia;
  recorder!: RecorderLike;
  sink!: ChunkSink;
  readonly queue = new SerialQueue();
  record!: RecordingRecord;
  timers: unknown[] = [];
  private stopped!: Promise<void>;
  private resolveStopped!: () => void;
  finalized: Promise<FinalizeOutcome | null>;
  private resolveFinalized!: (v: FinalizeOutcome | null) => void;
  finishedAt?: number;
  lowSpaceWarned = false;

  constructor(
    readonly input: StartSessionInput,
    private readonly now: () => number,
  ) {
    this.startedAt = now();
    this.fileName = input.fileName;
    this.stopped = new Promise((r) => (this.resolveStopped = r));
    this.finalized = new Promise((r) => (this.resolveFinalized = r));
  }

  get id(): string {
    return this.input.sessionId;
  }
  get tabId(): number {
    return this.input.tab.id;
  }

  /** Recording time excluding pauses. */
  activeMs(at = this.now()): number {
    return this.activeAccumMs + (this.resumedAt !== null ? Math.max(0, at - this.resumedAt) : 0);
  }

  markRunning(at = this.now()): void {
    if (this.resumedAt === null) this.resumedAt = at;
  }

  markHalted(at = this.now()): void {
    if (this.resumedAt !== null) {
      this.activeAccumMs += Math.max(0, at - this.resumedAt);
      this.resumedAt = null;
    }
  }

  signalStopped(): void {
    this.resolveStopped();
  }
  waitStopped(): Promise<void> {
    return this.stopped;
  }
  signalFinalized(v: FinalizeOutcome | null): void {
    this.resolveFinalized(v);
  }

  get isLive(): boolean {
    return this.status === 'recording' || this.status === 'paused';
  }

  snapshot(): SessionSnapshot {
    const at = this.now();
    const settings = this.media?.videoTrack?.getSettings?.();
    return {
      id: this.id,
      tabId: this.tabId,
      tabTitle: this.input.tab.title,
      tabUrl: this.input.tab.url,
      favIconUrl: this.input.tab.favIconUrl,
      status: this.status,
      startedAt: this.startedAt,
      activeMs: this.activeMs(at),
      snapshotAt: at,
      bytesWritten: this.bytesWritten,
      fileName: this.fileName,
      config: this.input.config,
      error: this.error,
      warning: this.warning,
      width: settings?.width,
      height: settings?.height,
      hasAudio: !!this.media?.hasTabAudio,
      hasMicrophone: !!this.media?.hasMicrophone,
    };
  }
}

export class SessionManager {
  private sessions = new Map<string, RecordingSession>();

  constructor(private readonly deps: SessionManagerDeps) {}

  list(): SessionSnapshot[] {
    return Array.from(this.sessions.values(), (s) => s.snapshot()).sort((a, b) => a.startedAt - b.startedAt);
  }

  get(id: string): RecordingSession | undefined {
    return this.sessions.get(id);
  }

  findByTab(tabId: number): RecordingSession | undefined {
    for (const s of this.sessions.values()) {
      if (s.tabId === tabId && !['completed', 'failed'].includes(s.status)) return s;
    }
    return undefined;
  }

  /** IDs of sessions whose bytes are still being produced or finalized. */
  liveIds(): Set<string> {
    const ids = new Set<string>();
    for (const s of this.sessions.values()) if (s.status !== 'completed' && s.status !== 'failed') ids.add(s.id);
    return ids;
  }

  private changed(): void {
    this.deps.onChange(this.list());
  }

  // -------------------------------------------------------------------------
  // start
  // -------------------------------------------------------------------------

  async start(input: StartSessionInput): Promise<SessionSnapshot> {
    if (this.sessions.has(input.sessionId)) throw new RecorderError('ALREADY_RECORDING', 'Session id already in use.');
    if (this.findByTab(input.tab.id)) throw new RecorderError('ALREADY_RECORDING', 'This tab is already being recorded.');

    const s = new RecordingSession(input, this.deps.now);
    this.sessions.set(s.id, s);
    this.changed();

    try {
      await this.setUp(s);
    } catch (err) {
      // Nothing was recorded: clean up and forget the session entirely.
      this.sessions.delete(s.id);
      s.media?.release();
      if (s.sink) await s.sink.discard().catch(() => undefined);
      this.releaseReserved(s);
      if (s.recordPersisted) {
        await this.deps.library
          .update(s.id, { status: 'failed', error: `Could not start recording: ${errorMessage(err)}`, endedAt: this.deps.now(), stagingName: undefined, location: { kind: 'none' } })
          .catch(() => undefined);
      }
      this.changed();
      if (err instanceof RecorderError) throw err;
      throw new RecorderError('CAPTURE_FAILED', `Could not start recording: ${errorMessage(err)}`);
    }

    s.status = 'recording';
    s.markRunning();
    this.startTimers(s);
    this.changed();
    this.deps.onEvent({ kind: 'started', session: s.snapshot() });
    if (s.warning) this.deps.onEvent({ kind: 'warning', session: s.snapshot(), message: s.warning });
    // A stop (or tab close) that arrived while we were still starting.
    if (s.stopRequested || s.media.videoTrack.readyState === 'ended') {
      void this.stopInternal(s, s.stopRequested ? undefined : 'The tab was closed or stopped being captured.');
    }
    return s.snapshot();
  }

  private async setUp(s: RecordingSession): Promise<void> {
    const { config } = s.input;
    s.media = await this.deps.acquireMedia(s.input.streamId, config);
    const warnings = [...s.media.warnings];
    // Tab closed / capture revoked -> finish this session only. Attached
    // immediately so an early 'ended' is not missed while setting up.
    s.media.videoTrack.addEventListener('ended', () => {
      if (s.isLive) void this.stopInternal(s, 'The tab was closed or stopped being captured.');
      else if (s.status === 'starting') s.stopRequested = true;
    });

    const withAudio = s.media.recordStream.getAudioTracks().length > 0;
    const mimeType = this.deps.pickMimeType(config.mimeType, withAudio);

    // Destination
    let folder: FolderRecord | undefined;
    let permission: Awaited<ReturnType<SessionManagerDeps['queryPermission']>> = 'missing';
    if (config.storageMode === 'folder') {
      folder = await this.deps.getFolder(s.input.folderId);
      permission = await this.deps.queryPermission(folder);
      if (!folder) warnings.push('No recording folder is configured; the file will be kept until you choose one.');
      else if (permission !== 'granted')
        warnings.push(`Write access to "${folder.name}" must be confirmed; you will be asked when the recording is saved.`);
    }
    s.folder = folder;
    s.fileName = await this.deps.uniqueName(folder && permission === 'granted' ? folder : undefined, s.input.fileName);
    s.reservedName = s.fileName;

    let useDirect = config.writeMode === 'direct';
    if (useDirect && !(config.storageMode === 'folder' && folder && permission === 'granted')) {
      useDirect = false;
      warnings.push('Direct writing needs a granted recording folder; using crash-safe staging instead.');
    }
    const stagingName = `${s.id}.webm`;
    s.sink = useDirect ? await this.deps.openDirectSink(folder!, s.fileName) : await this.deps.openStagedSink(s.id, stagingName);

    s.record = {
      id: s.id,
      fileName: s.fileName,
      tabTitle: s.input.tab.title,
      tabUrl: s.input.tab.url,
      favIconUrl: s.input.tab.favIconUrl,
      startedAt: s.startedAt,
      durationMs: 0,
      sizeBytes: 0,
      status: 'recording',
      mimeType,
      quality: config.quality,
      hasAudio: s.media.hasTabAudio,
      hasMicrophone: s.media.hasMicrophone,
      location:
        useDirect && folder
          ? { kind: 'folder', folderId: folder.id, folderName: folder.name, displayPath: folder.displayPath, fileName: s.fileName }
          : { kind: 'none' },
      stagingName: useDirect ? undefined : stagingName,
      targetFolderId: folder?.id ?? null,
      targetStorageMode: config.storageMode,
      writeMode: useDirect ? 'direct' : 'staged',
      updatedAt: this.deps.now(),
    };
    await this.deps.library.put(s.record);
    s.recordPersisted = true;

    s.recorder = this.deps.createRecorder(s.media.recordStream, {
      mimeType,
      videoBitsPerSecond: config.videoBitsPerSecond,
      audioBitsPerSecond: config.audioBitsPerSecond,
    });
    s.record.mimeType = s.recorder.mimeType || mimeType || 'video/webm';
    this.wireRecorder(s);

    s.recorder.start(RECORDER_TIMESLICE_MS);
    if (warnings.length) s.warning = warnings.join(' ');
  }

  private wireRecorder(s: RecordingSession): void {
    s.recorder.ondataavailable = (ev) => {
      const blob = ev.data;
      if (!blob || blob.size === 0) return;
      s.pendingBytes += blob.size;
      if (s.pendingBytes > WRITE_BACKLOG_WARN_BYTES && !s.warning?.includes('falling behind')) {
        s.warning = `${s.warning ? s.warning + ' ' : ''}Disk writes are falling behind (${formatBytes(s.pendingBytes)} queued).`;
      }
      void s.queue
        .push(async () => {
          if (s.writeFailed) return;
          await s.sink.write(blob);
          s.bytesWritten = s.sink.bytesWritten;
        })
        .then(
          () => {
            s.pendingBytes -= blob.size;
          },
          (err) => {
            s.pendingBytes -= blob.size;
            s.writeFailed = true;
            void this.fail(s, `Writing to disk failed: ${errorMessage(err)}`);
          },
        );
    };
    s.recorder.onerror = (ev) => {
      const e = ev?.error;
      void this.fail(s, `Recorder error: ${e?.name ?? 'Error'}${e?.message ? ` – ${e.message}` : ''}`);
    };
    s.recorder.onstop = () => s.signalStopped();
  }

  private startTimers(s: RecordingSession): void {
    s.timers.push(
      this.deps.setInterval(() => {
        if (!s.isLive) return;
        void this.deps.library
          .update(s.id, { durationMs: s.activeMs(), sizeBytes: s.bytesWritten, status: s.status === 'paused' ? 'paused' : 'recording' })
          .catch(() => undefined);
        this.changed();
      }, METADATA_PERSIST_INTERVAL_MS),
      this.deps.setInterval(() => void this.checkDisk(s), DISK_CHECK_INTERVAL_MS),
    );
  }

  private clearTimers(s: RecordingSession): void {
    for (const t of s.timers) this.deps.clearInterval(t);
    s.timers = [];
  }

  private async checkDisk(s: RecordingSession): Promise<void> {
    if (!s.isLive || s.lowSpaceWarned) return;
    const avail = await this.deps.estimateAvailableBytes().catch(() => undefined);
    if (avail !== undefined && avail < this.deps.lowDiskThresholdBytes) {
      s.lowSpaceWarned = true;
      s.warning = `Low disk space: about ${formatBytes(avail)} left for recordings.`;
      this.changed();
      this.deps.onEvent({ kind: 'warning', session: s.snapshot(), message: s.warning });
    }
  }

  // -------------------------------------------------------------------------
  // pause / resume / stop
  // -------------------------------------------------------------------------

  private require(id: string): RecordingSession {
    const s = this.sessions.get(id);
    if (!s) throw new RecorderError('UNKNOWN', 'Recording session not found.');
    return s;
  }

  pause(id: string): SessionSnapshot {
    const s = this.require(id);
    if (s.status !== 'recording') throw new RecorderError('UNKNOWN', `Cannot pause a session that is ${s.status}.`);
    s.recorder.pause();
    s.markHalted();
    s.status = 'paused';
    void this.deps.library.update(s.id, { status: 'paused', durationMs: s.activeMs(), sizeBytes: s.bytesWritten }).catch(() => undefined);
    this.changed();
    this.deps.onEvent({ kind: 'paused', session: s.snapshot() });
    return s.snapshot();
  }

  resume(id: string): SessionSnapshot {
    const s = this.require(id);
    if (s.status !== 'paused') throw new RecorderError('UNKNOWN', `Cannot resume a session that is ${s.status}.`);
    s.recorder.resume();
    s.markRunning();
    s.status = 'recording';
    void this.deps.library.update(s.id, { status: 'recording' }).catch(() => undefined);
    this.changed();
    this.deps.onEvent({ kind: 'resumed', session: s.snapshot() });
    return s.snapshot();
  }

  /** Request a stop. Returns immediately; finalization continues in the background. */
  stop(id: string): SessionSnapshot {
    const s = this.require(id);
    if (s.status === 'starting') s.stopRequested = true;
    if (!s.isLive) return s.snapshot();
    void this.stopInternal(s);
    return s.snapshot();
  }

  stopByTab(tabId: number): SessionSnapshot | null {
    const s = this.findByTab(tabId);
    if (s?.status === 'starting') {
      s.stopRequested = true;
      return s.snapshot();
    }
    if (!s || !s.isLive) return null;
    void this.stopInternal(s, 'The tab was closed.');
    return s.snapshot();
  }

  async stopAll(): Promise<number> {
    const live = Array.from(this.sessions.values()).filter((s) => s.isLive);
    await Promise.all(live.map((s) => this.stopInternal(s)));
    return live.length;
  }

  /** Resolves when the given session has been fully finalized. */
  whenFinalized(id: string): Promise<FinalizeOutcome | null> {
    return this.sessions.get(id)?.finalized ?? Promise.resolve(null);
  }

  private async stopInternal(s: RecordingSession, note?: string): Promise<void> {
    if (!s.isLive) return;
    s.markHalted();
    s.status = 'stopping';
    this.clearTimers(s);
    this.changed();
    try {
      if (s.recorder.state !== 'inactive') s.recorder.stop();
      else s.signalStopped();
    } catch {
      s.signalStopped();
    }
    await s.waitStopped(); // final dataavailable has been queued
    await s.queue.drain();
    s.media.release();
    if ((s.status as SessionStatus) === 'failed') return; // a write failure took over
    try {
      s.bytesWritten = await s.sink.close();
    } catch (err) {
      await this.fail(s, `Could not close the recording file: ${errorMessage(err)}`);
      return;
    }
    await this.finalize(s, 'completed', note);
  }

  /** Handle a fatal error in one session. Other sessions are untouched. */
  private async fail(s: RecordingSession, message: string): Promise<void> {
    if (s.status === 'failed' || s.status === 'completed' || s.status === 'finalizing') return;
    const wasLive = s.isLive || s.status === 'stopping';
    s.markHalted();
    s.status = 'failed';
    s.error = message;
    this.clearTimers(s);
    this.changed();
    if (wasLive && s.recorder) {
      try {
        if (s.recorder.state !== 'inactive') s.recorder.stop();
        else s.signalStopped();
      } catch {
        s.signalStopped();
      }
      // Wait (bounded) for the final dataavailable so its chunk is queued.
      await Promise.race([s.waitStopped(), new Promise((r) => this.deps.setTimeout(() => r(undefined), 3000))]);
    }
    // Let already-queued chunks land (skipped after a write failure), then
    // keep whatever made it to disk.
    await s.queue.drain();
    s.media?.release();
    const kept = await s.sink.abort().catch(() => false);
    s.bytesWritten = kept ? Math.max(s.bytesWritten, s.sink.bytesWritten) : 0;
    if (!kept && s.sink.kind === 'direct') {
      // Chrome discards the swap file of an errored writable: nothing was saved.
      await this.deps.library
        .update(s.id, { status: 'failed', error: `${message} Nothing could be saved (direct mode).`, location: { kind: 'none' }, sizeBytes: 0, endedAt: this.deps.now(), durationMs: s.activeMs() })
        .catch(() => undefined);
      this.releaseReserved(s);
      this.finish(s, null);
      this.deps.onEvent({ kind: 'failed', session: s.snapshot(), message });
      return;
    }
    if (s.bytesWritten > 0) {
      await this.finalize(s, 'failed', 'Recording failed – the part recorded before the failure was saved.');
    } else {
      await this.deps.library.update(s.id, { status: 'failed', error: message, endedAt: this.deps.now(), durationMs: s.activeMs() }).catch(() => undefined);
      this.releaseReserved(s);
      this.finish(s, null);
      this.deps.onEvent({ kind: 'failed', session: s.snapshot(), message });
    }
  }

  private async finalize(s: RecordingSession, intended: 'completed' | 'failed', note?: string): Promise<void> {
    if (intended === 'completed') s.status = 'finalizing';
    this.changed();
    const durationMs = s.activeMs();
    await this.deps.library
      .update(s.id, { status: intended === 'completed' ? 'finalizing' : 'failed', durationMs, sizeBytes: s.bytesWritten, endedAt: this.deps.now() })
      .catch(() => undefined);
    let outcome: FinalizeOutcome;
    try {
      outcome = await this.deps.finalize({
        record: { ...s.record, fileName: s.fileName, durationMs, sizeBytes: s.bytesWritten },
        sinkKind: s.sink.kind,
        durationMs,
        directLocation: s.record.location.kind === 'folder' ? s.record.location : undefined,
        downloadsSubfolder: s.input.downloadsSubfolder,
      });
    } catch (err) {
      outcome = {
        status: s.sink.kind === 'staged' ? 'interrupted' : 'failed',
        location: { kind: 'none' },
        fileName: s.fileName,
        sizeBytes: s.bytesWritten,
        stagingKept: s.sink.kind === 'staged',
        error: `Saving failed: ${errorMessage(err)}`,
      };
    }
    const finalStatus = intended === 'failed' && outcome.status === 'completed' ? 'failed' : outcome.status;
    s.fileName = outcome.fileName;
    await this.deps.library
      .update(s.id, {
        status: finalStatus,
        fileName: outcome.fileName,
        location: outcome.location,
        sizeBytes: outcome.sizeBytes,
        durationMs,
        stagingName: outcome.stagingKept ? s.record.stagingName : undefined,
        note: [note, outcome.note].filter(Boolean).join(' ') || undefined,
        error: intended === 'failed' ? s.error : outcome.error,
        endedAt: this.deps.now(),
      })
      .catch(() => undefined);
    this.releaseReserved(s);

    if (finalStatus === 'completed') {
      s.status = 'completed';
      this.deps.onEvent({ kind: 'completed', session: s.snapshot(), message: outcome.note });
    } else if (finalStatus === 'pending-save') {
      s.status = 'completed';
      s.warning = outcome.note ?? 'Recording is waiting to be saved.';
      this.deps.onEvent({ kind: 'warning', session: s.snapshot(), message: s.warning });
    } else {
      s.status = 'failed';
      s.error = s.error ?? outcome.error;
      this.deps.onEvent({ kind: 'failed', session: s.snapshot(), message: s.error });
    }
    this.finish(s, outcome);
  }

  private releaseReserved(s: RecordingSession): void {
    if (s.reservedName) this.deps.releaseName(s.folder, s.reservedName);
    s.reservedName = undefined;
  }

  private finish(s: RecordingSession, outcome: FinalizeOutcome | null): void {
    s.finishedAt = this.deps.now();
    this.changed();
    s.signalFinalized(outcome);
    this.deps.setTimeout(() => {
      if (this.sessions.get(s.id) === s) {
        this.sessions.delete(s.id);
        this.changed();
      }
    }, FINISHED_LINGER_MS);
  }
}
