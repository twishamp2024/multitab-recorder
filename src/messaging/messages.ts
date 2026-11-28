import type {
  RecordingConfig,
  RecordingRecord,
  SessionEvent,
  SessionSnapshot,
  StorageStatus,
  TabInfo,
} from '../shared/types';

export type MessageTarget = 'sw' | 'offscreen' | 'ui' | 'all';

export interface StartRequest {
  tabId: number;
}

export interface OffscreenStartRequest {
  sessionId: string;
  streamId: string;
  tab: TabInfo;
  config: RecordingConfig;
  fileName: string;
  folderId: string | null;
  downloadsSubfolder: string;
}

export interface Overview {
  sessions: SessionSnapshot[];
  storage: StorageStatus;
  /** Tabs the user has invoked the extension on (tab capture is allowed for them). */
  invokedTabIds: number[];
  offscreenAlive: boolean;
}

export interface DownloadRequest {
  url: string;
  filename: string;
  saveAs: boolean;
}

export interface DownloadOutcome {
  downloadId: number;
  state: 'complete' | 'interrupted';
  path: string;
  error?: string;
}

/** Request/response pairs for every message type. */
export interface MessageMap {
  // ---- UI -> service worker -------------------------------------------
  'sw/get-overview': { req: { activeTabId?: number }; res: Overview };
  'sw/start': { req: StartRequest; res: SessionSnapshot };
  'sw/stop': { req: { sessionId: string }; res: SessionSnapshot };
  'sw/pause': { req: { sessionId: string }; res: SessionSnapshot };
  'sw/resume': { req: { sessionId: string }; res: SessionSnapshot };
  'sw/stop-all': { req: Record<string, never>; res: number };
  'sw/recover': { req: { recordId: string; folderId?: string | null; storageMode?: 'folder' | 'downloads' }; res: RecordingRecord };
  'sw/settings-changed': { req: Record<string, never>; res: void };

  // ---- offscreen -> service worker ------------------------------------
  'sw/download': { req: DownloadRequest; res: { downloadId: number } };
  'sw/download-status': { req: { downloadId: number }; res: DownloadOutcome | { state: 'in_progress' } };
  'sw/session-event': { req: SessionEvent; res: void };

  // ---- service worker -> offscreen ------------------------------------
  'offscreen/start': { req: OffscreenStartRequest; res: SessionSnapshot };
  'offscreen/stop': { req: { sessionId: string }; res: SessionSnapshot };
  'offscreen/pause': { req: { sessionId: string }; res: SessionSnapshot };
  'offscreen/resume': { req: { sessionId: string }; res: SessionSnapshot };
  'offscreen/stop-tab': { req: { tabId: number }; res: SessionSnapshot | null };
  'offscreen/get-sessions': { req: Record<string, never>; res: SessionSnapshot[] };
  'offscreen/recover': { req: { recordId: string; folderId?: string | null; storageMode?: 'folder' | 'downloads' }; res: RecordingRecord };
  'offscreen/reconcile': { req: Record<string, never>; res: number };
  'offscreen/ping': { req: Record<string, never>; res: 'pong' };

  // ---- broadcasts (offscreen/sw -> every UI) ----------------------------
  'ui/sessions': { req: { sessions: SessionSnapshot[] }; res: void };
  'ui/library-changed': { req: { recordId?: string }; res: void };
  'ui/invoked-tabs': { req: { tabIds: number[] }; res: void };
}

export type MessageType = keyof MessageMap;
