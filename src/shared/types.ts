/**
 * Shared domain types used by every extension context
 * (service worker, offscreen document, popup, options, player).
 */

export type QualityPreset = 'low' | 'medium' | 'high';

/** Where finished recordings end up. */
export type StorageMode = 'folder' | 'downloads';

/**
 * How chunks reach the disk while recording.
 *  - staged: crash-safe, in-place writes into the extension's Origin Private File
 *    System (OPFS); the file is moved into the destination when the recording ends.
 *  - direct: stream straight into the chosen folder (no second copy, but Chrome only
 *    commits the file on close, so an interrupted recording cannot be recovered).
 */
export type WriteMode = 'staged' | 'direct';

export interface Settings {
  storageMode: StorageMode;
  writeMode: WriteMode;
  /** id of the folder record (IndexedDB `folders` store) used for new recordings. */
  currentFolderId: string | null;
  /** Sub-folder inside the Chrome Downloads directory (downloads mode). */
  downloadsSubfolder: string;
  /** Ask where to save every file (downloads mode). */
  downloadsSaveAs: boolean;
  quality: QualityPreset;
  /** 'auto' or an explicit MediaRecorder mime type. */
  mimeType: string;
  captureTabAudio: boolean;
  captureMicrophone: boolean;
  /** Keep the captured tab audible to the user while it is recorded. */
  playTabAudio: boolean;
  notifications: boolean;
  autoRecover: boolean;
  /** Filename template. Tokens: {title} {domain} {date} {time} {id} */
  filenameTemplate: string;
  /** Warn when the browser-reported free space drops below this many MB. */
  lowDiskWarningMb: number;
}

export interface TabInfo {
  id: number;
  windowId: number;
  title: string;
  url: string;
  favIconUrl?: string;
  active: boolean;
  audible: boolean;
}

export type SessionStatus =
  | 'starting'
  | 'recording'
  | 'paused'
  | 'stopping'
  | 'finalizing'
  | 'completed'
  | 'failed';

export interface RecordingConfig {
  quality: QualityPreset;
  mimeType: string;
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
  maxWidth: number;
  maxHeight: number;
  maxFrameRate: number;
  captureTabAudio: boolean;
  captureMicrophone: boolean;
  playTabAudio: boolean;
  writeMode: WriteMode;
  storageMode: StorageMode;
}

/** Live view of a recording session (offscreen -> UI). */
export interface SessionSnapshot {
  id: string;
  tabId: number;
  tabTitle: string;
  tabUrl: string;
  favIconUrl?: string;
  status: SessionStatus;
  startedAt: number;
  /** Accumulated recording time while not paused, at `snapshotAt`. */
  activeMs: number;
  snapshotAt: number;
  bytesWritten: number;
  fileName: string;
  config: RecordingConfig;
  error?: string;
  warning?: string;
  /** Video resolution actually delivered by tab capture. */
  width?: number;
  height?: number;
  hasAudio: boolean;
  hasMicrophone: boolean;
}

export type RecordStatus =
  | 'recording'
  | 'paused'
  | 'finalizing'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'pending-save';

export type StoredLocation =
  | { kind: 'folder'; folderId: string; folderName: string; displayPath: string; fileName: string }
  | { kind: 'download'; downloadId: number; path: string; fileName: string }
  | { kind: 'none' };

/** Persistent library entry (IndexedDB `recordings` store). Metadata only. */
export interface RecordingRecord {
  id: string;
  fileName: string;
  tabTitle: string;
  tabUrl: string;
  favIconUrl?: string;
  startedAt: number;
  endedAt?: number;
  durationMs: number;
  sizeBytes: number;
  status: RecordStatus;
  mimeType: string;
  quality: QualityPreset;
  hasAudio: boolean;
  hasMicrophone: boolean;
  width?: number;
  height?: number;
  location: StoredLocation;
  /** Present while the bytes live in the OPFS staging area. */
  stagingName?: string;
  /** Destination chosen when recording started (folder id), used when finalizing later. */
  targetFolderId?: string | null;
  targetStorageMode: StorageMode;
  writeMode: WriteMode;
  error?: string;
  note?: string;
  recovered?: boolean;
  updatedAt: number;
}

export interface FolderRecord {
  id: string;
  name: string;
  /** Optional absolute path typed by the user (the File System Access API never exposes it). */
  displayPath: string;
  handle: FileSystemDirectoryHandle;
  addedAt: number;
}

export type PermissionStateLite = 'granted' | 'prompt' | 'denied' | 'missing';

export interface StorageStatus {
  mode: StorageMode;
  folderName?: string;
  displayPath?: string;
  folderPermission: PermissionStateLite;
  /** Bytes the browser reports as still available to the extension origin (staging area). */
  availableBytes?: number;
  lowSpace: boolean;
}

export type ErrorCode =
  | 'NOT_INVOKED'
  | 'RESTRICTED_PAGE'
  | 'ALREADY_RECORDING'
  | 'TAB_NOT_FOUND'
  | 'CAPTURE_FAILED'
  | 'NO_FOLDER_PERMISSION'
  | 'OFFSCREEN_UNAVAILABLE'
  | 'UNSUPPORTED'
  | 'WRITE_FAILED'
  | 'UNKNOWN';

export interface ApiError {
  code: ErrorCode;
  message: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: ApiError };

export type SessionEventKind = 'started' | 'paused' | 'resumed' | 'completed' | 'failed' | 'warning';

export interface SessionEvent {
  kind: SessionEventKind;
  session: SessionSnapshot;
  message?: string;
}
