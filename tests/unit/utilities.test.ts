import { describe, expect, it } from 'vitest';
import { classifyCaptureError, formatBytes, formatDuration, isRestrictedUrl, SerialQueue } from '../../src/shared/utilities';

describe('formatting', () => {
  it('formats durations as HH:MM:SS', () => {
    expect(formatDuration(0)).toBe('00:00:00');
    expect(formatDuration(755_000)).toBe('00:12:35');
    expect(formatDuration(3_600_000 * 26 + 61_999)).toBe('26:01:01');
  });
  it('formats bytes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(5 * 1024 ** 3)).toBe('5.0 GB');
  });
});

describe('restricted pages and capture errors', () => {
  it('detects pages Chrome never lets extensions capture', () => {
    expect(isRestrictedUrl('chrome://settings')).toBe(true);
    expect(isRestrictedUrl('https://chromewebstore.google.com/detail/x')).toBe(true);
    expect(isRestrictedUrl('chrome-extension://abc/popup.html')).toBe(true);
    expect(isRestrictedUrl('https://www.youtube.com')).toBe(false);
    expect(isRestrictedUrl(undefined)).toBe(true);
  });
  it('maps Chrome error strings to codes', () => {
    expect(classifyCaptureError('Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.')).toBe('NOT_INVOKED');
    expect(classifyCaptureError('Cannot capture a tab with an active stream.')).toBe('ALREADY_RECORDING');
    expect(classifyCaptureError('Cannot capture this page.')).toBe('RESTRICTED_PAGE');
    expect(classifyCaptureError('weird')).toBe('CAPTURE_FAILED');
  });
});

describe('SerialQueue', () => {
  it('runs tasks strictly in order and survives failures', async () => {
    const q = new SerialQueue();
    const out: number[] = [];
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    void q.push(async () => {
      await delay(20);
      out.push(1);
    });
    void q.push(async () => {
      throw new Error('boom');
    }).catch(() => out.push(-1));
    void q.push(async () => {
      out.push(3);
    });
    await q.drain();
    expect(out).toEqual([1, -1, 3]);
    expect(q.size).toBe(0);
  });
});
