import { describe, expect, it } from 'vitest';
import { buildRecordingConfig, fileExtensionFor, pickMimeType, stripAudioCodec, supportedMimeTypes } from '../../src/recording/media-recorder';
import { DEFAULT_SETTINGS } from '../../src/shared/constants';

const only = (...types: string[]) => (m: string) => types.includes(m);

describe('codec selection', () => {
  it('prefers VP9/Opus, then VP8/Opus', () => {
    expect(pickMimeType('auto', true, only('video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus'))).toBe('video/webm;codecs=vp9,opus');
    expect(pickMimeType('auto', true, only('video/webm;codecs=vp8,opus', 'video/webm'))).toBe('video/webm;codecs=vp8,opus');
  });
  it('uses video-only codec strings when there is no audio', () => {
    expect(pickMimeType('auto', false, only('video/webm;codecs=vp9', 'video/webm;codecs=vp9,opus'))).toBe('video/webm;codecs=vp9');
    expect(pickMimeType('video/webm;codecs=vp8,opus', false, only('video/webm;codecs=vp8'))).toBe('video/webm;codecs=vp8');
  });
  it('honours an explicit supported choice and falls back when unsupported', () => {
    expect(pickMimeType('video/webm;codecs=vp8,opus', true, only('video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus'))).toBe('video/webm;codecs=vp8,opus');
    expect(pickMimeType('video/mp4', true, only('video/webm;codecs=vp8,opus'))).toBe('video/webm;codecs=vp8,opus');
  });
  it('returns empty string (browser default) when nothing matches and survives throwing probes', () => {
    expect(pickMimeType('auto', true, () => false)).toBe('');
    expect(
      pickMimeType('auto', true, () => {
        throw new Error('x');
      }),
    ).toBe('');
  });
  it('lists supported types without duplicates', () => {
    const list = supportedMimeTypes(only('video/webm', 'video/webm;codecs=vp9'));
    expect(list).toEqual(['video/webm', 'video/webm;codecs=vp9']);
  });
  it('strips audio codecs and picks extensions', () => {
    expect(stripAudioCodec('video/webm;codecs=vp9,opus')).toBe('video/webm;codecs=vp9');
    expect(stripAudioCodec('video/mp4;codecs=avc1,mp4a.40.2')).toBe('video/mp4;codecs=avc1');
    expect(stripAudioCodec('video/webm')).toBe('video/webm');
    expect(fileExtensionFor('video/mp4;codecs=avc1')).toBe('mp4');
    expect(fileExtensionFor('video/webm;codecs=vp9')).toBe('webm');
  });
});

describe('buildRecordingConfig', () => {
  it('applies the quality preset and audio settings', () => {
    const c = buildRecordingConfig({ ...DEFAULT_SETTINGS, quality: 'low', captureTabAudio: false }, only('video/webm;codecs=vp9'));
    expect(c.maxWidth).toBe(1280);
    expect(c.maxHeight).toBe(720);
    expect(c.videoBitsPerSecond).toBe(2_500_000);
    expect(c.mimeType).toBe('video/webm;codecs=vp9');
    expect(c.captureTabAudio).toBe(false);
    const high = buildRecordingConfig({ ...DEFAULT_SETTINGS, quality: 'high' }, () => true);
    expect(high.maxWidth).toBe(3840);
    expect(high.maxFrameRate).toBe(60);
  });
});
