import { describe, expect, it } from 'vitest';
import {
  buildRecordingFileName,
  normalizeRename,
  recoveredFileName,
  sanitizeFileName,
  sanitizeRelativeFolder,
  uniquifyFileName,
} from '../../src/shared/filename';

describe('sanitizeFileName', () => {
  it('removes characters invalid on Windows/macOS/Linux', () => {
    expect(sanitizeFileName('a<b>c:d"e/f\\g|h?i*j')).toBe('a b c d e f g h i j');
  });
  it('strips control and bidi characters and collapses whitespace', () => {
    expect(sanitizeFileName('  hello\u0000\u0007   world‮ ')).toBe('hello world');
  });
  it('removes leading dots and trailing dots/spaces', () => {
    expect(sanitizeFileName('...hidden. . ')).toBe('hidden');
  });
  it('prefixes Windows reserved device names', () => {
    expect(sanitizeFileName('CON')).toBe('_CON');
    expect(sanitizeFileName('lpt1')).toBe('_lpt1');
    expect(sanitizeFileName('console')).toBe('console');
  });
  it('falls back when nothing is left', () => {
    expect(sanitizeFileName('???')).toBe('Recording');
    expect(sanitizeFileName('')).toBe('Recording');
  });
  it('limits the length without splitting surrogate pairs', () => {
    const long = '😀'.repeat(300);
    const out = sanitizeFileName(long);
    expect(Array.from(out).length).toBe(120);
    expect(out).not.toMatch(/[\uD800-\uDBFF]$/);
  });
});

describe('buildRecordingFileName', () => {
  const startedAt = new Date(2026, 10, 28, 9, 5, 7).getTime();
  it('uses {title}_{date}_{time}.webm by default', () => {
    expect(buildRecordingFileName({ title: 'YouTube: ML Lecture', url: 'https://youtube.com', startedAt })).toBe(
      'YouTube ML Lecture_2026-11-28_09-05-07.webm',
    );
  });
  it('supports domain and id tokens and custom extensions', () => {
    expect(
      buildRecordingFileName({ title: 'x', url: 'https://www.example.org/a', startedAt, id: 'rec-123456789', template: '{domain}-{id}', extension: 'mp4' }),
    ).toBe('example.org-456789.mp4');
  });
  it('falls back to the domain when the title is empty', () => {
    expect(buildRecordingFileName({ title: '', url: 'https://meet.google.com/abc', startedAt })).toMatch(/^meet\.google\.com_2026/);
  });
});

describe('uniquifyFileName', () => {
  it('returns the name unchanged when free', () => {
    expect(uniquifyFileName('a.webm', [])).toBe('a.webm');
  });
  it('appends a counter before the extension, case-insensitively', () => {
    expect(uniquifyFileName('a.webm', ['A.webm', 'a (2).webm'])).toBe('a (3).webm');
  });
  it('accepts a predicate', () => {
    const taken = new Set(['x.webm', 'x (2).webm', 'x (3).webm']);
    expect(uniquifyFileName('x.webm', (n) => taken.has(n))).toBe('x (4).webm');
  });
  it('does not stack counters', () => {
    expect(uniquifyFileName('x (2).webm', ['x (2).webm'])).toBe('x (3).webm');
  });
});

describe('rename helpers', () => {
  it('keeps the original extension and sanitizes', () => {
    expect(normalizeRename('my: talk', 'old.webm')).toBe('my talk.webm');
    expect(normalizeRename('my talk.webm', 'old.webm')).toBe('my talk.webm');
  });
  it('recovered names get a suffix', () => {
    expect(recoveredFileName('Lecture_2026.webm')).toBe('Lecture_2026_recovered.webm');
  });
  it('sanitizes relative download folders and drops traversal', () => {
    expect(sanitizeRelativeFolder('../Videos\\Rec:ordings//./x')).toBe('Videos/Rec ordings/x');
  });
});
