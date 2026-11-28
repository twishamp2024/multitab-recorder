import { DEFAULT_SETTINGS } from '../shared/constants';
import type { Settings } from '../shared/types';
import { idbGet, idbPut } from './indexeddb';

const KEY = 'settings';

export async function getSettings(): Promise<Settings> {
  const stored = await idbGet<Partial<Settings>>('kv', KEY);
  return { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await getSettings()), ...patch };
  await idbPut('kv', next, KEY);
  return next;
}
