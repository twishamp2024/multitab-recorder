import { domainOf, pad } from './utilities';

const INVALID_CHARS = /[<>:"/\\|?*\u0000-\u001F\u007F]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
export const MAX_BASENAME_LENGTH = 120;

/**
 * Make an arbitrary string safe as a file name on Windows, macOS and Linux.
 * Never returns an empty string.
 */
export function sanitizeFileName(input: string, fallback = 'Recording'): string {
  let name = (input ?? '')
    .normalize('NFC')
    .replace(INVALID_CHARS, ' ')
    .replace(/[​-‏‪-‮⁦-⁩﻿]/g, '') // zero-width / bidi controls
    .replace(/\s+/g, ' ')
    .trim();
  // Windows forbids trailing dots and spaces; leading dots create hidden files.
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (name.length > MAX_BASENAME_LENGTH) {
    name = truncateByCodePoints(name, MAX_BASENAME_LENGTH).replace(/[.\s]+$/, '');
  }
  if (!name) name = fallback;
  const stem = name.split('.')[0] ?? name;
  if (WINDOWS_RESERVED.test(stem)) name = `_${name}`;
  return name;
}

function truncateByCodePoints(s: string, max: number): string {
  const cps = Array.from(s);
  return cps.length <= max ? s : cps.slice(0, max).join('');
}

export function formatDateToken(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatTimeToken(d: Date): string {
  return `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

export interface FileNameInput {
  title: string;
  url: string;
  startedAt: number;
  id?: string;
  template?: string;
  extension?: string;
}

/**
 * Build the recording file name from a template.
 * Default: `{title}_{YYYY-MM-DD}_{HH-mm-ss}.webm`
 */
export function buildRecordingFileName(input: FileNameInput): string {
  const template = input.template?.trim() || '{title}_{date}_{time}';
  const d = new Date(input.startedAt);
  const title = (input.title || domainOf(input.url) || 'Recording').trim();
  const raw = template
    .replace(/\{title\}/g, title)
    .replace(/\{domain\}/g, domainOf(input.url) || 'tab')
    .replace(/\{date\}/g, formatDateToken(d))
    .replace(/\{time\}/g, formatTimeToken(d))
    .replace(/\{id\}/g, (input.id ?? '').slice(-6));
  const ext = (input.extension ?? 'webm').replace(/^\./, '');
  return `${sanitizeFileName(raw)}.${ext}`;
}

export function splitExtension(fileName: string): { base: string; ext: string } {
  const i = fileName.lastIndexOf('.');
  if (i <= 0) return { base: fileName, ext: '' };
  return { base: fileName.slice(0, i), ext: fileName.slice(i) };
}

/**
 * Return a name that does not collide with `taken` (case-insensitive, as on
 * Windows/macOS file systems): "a.webm" -> "a (2).webm" -> "a (3).webm".
 */
export function uniquifyFileName(fileName: string, taken: Iterable<string> | ((name: string) => boolean)): string {
  const isTaken =
    typeof taken === 'function'
      ? taken
      : (() => {
          const set = new Set(Array.from(taken, (t) => t.toLowerCase()));
          return (n: string) => set.has(n.toLowerCase());
        })();
  if (!isTaken(fileName)) return fileName;
  const { base, ext } = splitExtension(fileName);
  const cleanBase = base.replace(/ \(\d+\)$/, '');
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${cleanBase} (${i})${ext}`;
    if (!isTaken(candidate)) return candidate;
  }
  return `${cleanBase} (${Date.now()})${ext}`;
}

/** Name used for a recording rescued from the staging area after an interruption. */
export function recoveredFileName(fileName: string): string {
  const { base, ext } = splitExtension(fileName);
  return `${base}_recovered${ext || '.webm'}`;
}

/** Validate a user supplied rename target; returns a sanitized name keeping the extension. */
export function normalizeRename(newName: string, currentName: string): string {
  const { ext } = splitExtension(currentName);
  const trimmed = newName.trim();
  const withoutExt = ext && trimmed.toLowerCase().endsWith(ext.toLowerCase()) ? trimmed.slice(0, -ext.length) : trimmed;
  return `${sanitizeFileName(withoutExt)}${ext}`;
}

/** Sanitize a relative sub-folder path for chrome.downloads (each segment). */
export function sanitizeRelativeFolder(path: string): string {
  return path
    .split(/[\\/]+/)
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => sanitizeFileName(seg, 'Recordings'))
    .join('/');
}
