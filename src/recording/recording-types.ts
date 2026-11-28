import type { ChunkSink } from './chunk-sink';
import type { AcquiredMedia } from './tab-capture';
import type {
  FolderRecord,
  PermissionStateLite,
  RecordingConfig,
  RecordingRecord,
  RecordStatus,
  SessionEvent,
  SessionSnapshot,
  StoredLocation,
  TabInfo,
} from '../shared/types';

/** The subset of MediaRecorder the engine relies on (lets tests inject fakes). */
export interface RecorderLike {
  readonly state: 'inactive' | 'recording' | 'paused';
  readonly mimeType: string;
  ondataavailable: ((ev: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((ev: { error?: { name?: string; message?: string } }) => void) | null;
  start(timeslice?: number): void;
  stop(): void;
  pause(): void;
  resume(): void;
}

export interface RecorderOptions {
  mimeType: string;
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
}

export interface StartSessionInput {
  sessionId: string;
  streamId: string;
  tab: TabInfo;
  config: RecordingConfig;
  fileName: string;
  folderId: string | null;
  downloadsSubfolder: string;
}

/** Result of moving finished bytes to their final home. */
export interface FinalizeOutcome {
  status: Extract<RecordStatus, 'completed' | 'pending-save' | 'interrupted' | 'failed'>;
  location: StoredLocation;
  fileName: string;
  sizeBytes: number;
  /** Duration written into the file (may be corrected for recovered files). */
  durationMs?: number;
  /** Whether the staging copy still exists (pending-save / interrupted). */
  stagingKept: boolean;
  note?: string;
  error?: string;
}

export interface FinalizeInput {
  record: RecordingRecord;
  sinkKind: 'staged' | 'direct';
  durationMs: number;
  /** For the direct sink: where the file was written. */
  directLocation?: StoredLocation;
  downloadsSubfolder: string;
}

export interface SessionManagerDeps {
  acquireMedia(streamId: string, config: RecordingConfig): Promise<AcquiredMedia>;
  pickMimeType(preferred: string, withAudio: boolean): string;
  createRecorder(stream: MediaStream, options: RecorderOptions): RecorderLike;
  /** Resolve the folder record for a folder id (null = none / downloads mode). */
  getFolder(folderId: string | null): Promise<FolderRecord | undefined>;
  queryPermission(folder: FolderRecord | undefined): Promise<PermissionStateLite>;
  /** Choose a non-colliding file name in the destination. */
  uniqueName(folder: FolderRecord | undefined, desired: string): Promise<string>;
  releaseName(folder: FolderRecord | undefined, name: string): void;
  openStagedSink(sessionId: string, stagingName: string): Promise<ChunkSink>;
  openDirectSink(folder: FolderRecord, fileName: string): Promise<ChunkSink>;
  finalize(input: FinalizeInput): Promise<FinalizeOutcome>;
  library: {
    put(record: RecordingRecord): Promise<unknown>;
    update(id: string, patch: Partial<RecordingRecord>): Promise<unknown>;
  };
  /** Free bytes reported by the browser for the extension origin, if known. */
  estimateAvailableBytes(): Promise<number | undefined>;
  lowDiskThresholdBytes: number;
  onChange(sessions: SessionSnapshot[]): void;
  onEvent(event: SessionEvent): void;
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout(fn: () => void, ms: number): unknown;
}
