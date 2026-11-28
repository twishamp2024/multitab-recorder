import type { QualityPreset, Settings } from './types';

export const APP_NAME = 'MultiTab Recorder';

export const DB_NAME = 'multitab-recorder';
export const DB_VERSION = 1;

/** OPFS directory used for crash-safe staging of in-progress recordings. */
export const STAGING_DIR = 'staging';

/** MediaRecorder timeslice: one chunk per second is written to disk. */
export const RECORDER_TIMESLICE_MS = 1000;

/** How often in-progress metadata (duration/size) is persisted for recovery. */
export const METADATA_PERSIST_INTERVAL_MS = 5000;

/** How often the offscreen engine re-checks free space while recording. */
export const DISK_CHECK_INTERVAL_MS = 30_000;

/** Pending (not yet written) bytes per session that trigger a warning. */
export const WRITE_BACKLOG_WARN_BYTES = 64 * 1024 * 1024;

export interface PresetDefinition {
  label: string;
  description: string;
  maxWidth: number;
  maxHeight: number;
  maxFrameRate: number;
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
}

export const QUALITY_PRESETS: Record<QualityPreset, PresetDefinition> = {
  low: {
    label: 'Low',
    description: 'Up to 720p · 30 fps · ~2.5 Mbps',
    maxWidth: 1280,
    maxHeight: 720,
    maxFrameRate: 30,
    videoBitsPerSecond: 2_500_000,
    audioBitsPerSecond: 96_000,
  },
  medium: {
    label: 'Balanced',
    description: 'Up to 1080p · 30 fps · ~5 Mbps',
    maxWidth: 1920,
    maxHeight: 1080,
    maxFrameRate: 30,
    videoBitsPerSecond: 5_000_000,
    audioBitsPerSecond: 128_000,
  },
  high: {
    label: 'High',
    description: 'Up to 4K · 60 fps · ~16 Mbps',
    maxWidth: 3840,
    maxHeight: 2160,
    maxFrameRate: 60,
    videoBitsPerSecond: 16_000_000,
    audioBitsPerSecond: 192_000,
  },
};

/** Preference order for automatic container/codec selection. */
export const MIME_CANDIDATES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=av1,opus',
  'video/webm;codecs=h264,opus',
  'video/webm',
] as const;

export const VIDEO_ONLY_MIME_CANDIDATES = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm;codecs=av1',
  'video/webm;codecs=h264',
  'video/webm',
] as const;

export const DEFAULT_SETTINGS: Settings = {
  storageMode: 'downloads',
  writeMode: 'staged',
  currentFolderId: null,
  downloadsSubfolder: 'MultiTab Recorder',
  downloadsSaveAs: false,
  quality: 'medium',
  mimeType: 'auto',
  captureTabAudio: true,
  captureMicrophone: false,
  playTabAudio: true,
  notifications: true,
  autoRecover: true,
  filenameTemplate: '{title}_{date}_{time}',
  lowDiskWarningMb: 2048,
};

/** URL prefixes Chrome never allows an extension to capture. */
export const RESTRICTED_URL_PREFIXES = [
  'chrome://',
  'chrome-untrusted://',
  'chrome-search://',
  'devtools://',
  'edge://',
  'about:',
  'view-source:',
  'chrome-extension://',
  'https://chrome.google.com/webstore',
  'https://chromewebstore.google.com',
];
