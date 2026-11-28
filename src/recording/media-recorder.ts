/**
 * Codec selection and recording configuration.
 * Codecs are detected at runtime with MediaRecorder.isTypeSupported(); no
 * Chrome installation is assumed to support the same set.
 */
import { MIME_CANDIDATES, QUALITY_PRESETS, VIDEO_ONLY_MIME_CANDIDATES } from '../shared/constants';
import type { RecordingConfig, Settings } from '../shared/types';

export type TypeSupportFn = (mime: string) => boolean;

function defaultIsTypeSupported(mime: string): boolean {
  return typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime);
}

/** Every candidate MIME type the current browser can record. */
export function supportedMimeTypes(isSupported: TypeSupportFn = defaultIsTypeSupported): string[] {
  const all = [...MIME_CANDIDATES, ...VIDEO_ONLY_MIME_CANDIDATES, 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4'];
  return Array.from(new Set(all)).filter((m) => {
    try {
      return isSupported(m);
    } catch {
      return false;
    }
  });
}

/**
 * Choose the MIME type for a recording.
 * `preferred` may be 'auto' or a concrete type chosen in settings; if the
 * concrete type is unsupported we fall back to automatic selection. When the
 * recording has no audio track a video-only codec string is used.
 */
export function pickMimeType(preferred: string, withAudio: boolean, isSupported: TypeSupportFn = defaultIsTypeSupported): string {
  const safe = (m: string) => {
    try {
      return isSupported(m);
    } catch {
      return false;
    }
  };
  if (preferred && preferred !== 'auto') {
    const adjusted = withAudio ? preferred : stripAudioCodec(preferred);
    if (safe(adjusted)) return adjusted;
  }
  const list = withAudio ? MIME_CANDIDATES : VIDEO_ONLY_MIME_CANDIDATES;
  for (const m of list) if (safe(m)) return m;
  return ''; // let the browser decide
}

/** "video/webm;codecs=vp9,opus" -> "video/webm;codecs=vp9" */
export function stripAudioCodec(mime: string): string {
  const m = /^([^;]+);\s*codecs=["']?([^"']+)["']?$/i.exec(mime);
  if (!m) return mime;
  const codecs = m[2]!
    .split(',')
    .map((c) => c.trim())
    .filter((c) => !/^(opus|vorbis|mp4a|aac|pcm)/i.test(c));
  return codecs.length ? `${m[1]};codecs=${codecs.join(',')}` : m[1]!;
}

export function fileExtensionFor(mime: string): string {
  if (/mp4/i.test(mime)) return 'mp4';
  if (/matroska/i.test(mime)) return 'mkv';
  return 'webm';
}

export function buildRecordingConfig(settings: Settings, isSupported: TypeSupportFn = defaultIsTypeSupported): RecordingConfig {
  const preset = QUALITY_PRESETS[settings.quality] ?? QUALITY_PRESETS.medium;
  const withAudio = settings.captureTabAudio || settings.captureMicrophone;
  return {
    quality: settings.quality,
    mimeType: pickMimeType(settings.mimeType, withAudio, isSupported),
    videoBitsPerSecond: preset.videoBitsPerSecond,
    audioBitsPerSecond: preset.audioBitsPerSecond,
    maxWidth: preset.maxWidth,
    maxHeight: preset.maxHeight,
    maxFrameRate: preset.maxFrameRate,
    captureTabAudio: settings.captureTabAudio,
    captureMicrophone: settings.captureMicrophone,
    playTabAudio: settings.playTabAudio,
    writeMode: settings.writeMode,
    storageMode: settings.storageMode,
  };
}
