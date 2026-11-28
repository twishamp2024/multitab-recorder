/**
 * chrome.downloads fallback: used when no folder is configured or the user
 * prefers the browser's download location. Only usable in contexts with full
 * extension APIs (service worker, extension pages) – the offscreen document
 * asks the service worker to do it.
 */
import type { DownloadOutcome, DownloadRequest } from '../messaging/messages';

const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

export async function startDownload(req: DownloadRequest): Promise<number> {
  const downloadId = await chrome.downloads.download({
    url: req.url,
    filename: req.filename,
    saveAs: req.saveAs,
    conflictAction: 'uniquify',
  });
  if (downloadId === undefined) {
    throw new Error(chrome.runtime.lastError?.message ?? 'Download could not be started');
  }
  return downloadId;
}

/** Current state of a download (cheap; safe to poll). */
export async function downloadStatus(downloadId: number): Promise<DownloadOutcome | { state: 'in_progress' }> {
  const [item] = await chrome.downloads.search({ id: downloadId });
  if (!item) return { downloadId, state: 'interrupted', path: '', error: 'Download disappeared' };
  if (item.state === 'complete') return { downloadId, state: 'complete', path: item.filename };
  if (item.state === 'interrupted') return { downloadId, state: 'interrupted', path: item.filename, error: item.error };
  return { state: 'in_progress' };
}

/** For extension pages (which are not subject to worker lifetime limits). */
export async function downloadAndWait(req: DownloadRequest): Promise<DownloadOutcome> {
  return waitForDownload(await startDownload(req));
}

export function waitForDownload(downloadId: number): Promise<DownloadOutcome> {
  return new Promise<DownloadOutcome>((resolve) => {
    let settled = false;
    const finish = async (state: 'complete' | 'interrupted', error?: string) => {
      if (settled) return;
      settled = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      const [item] = await chrome.downloads.search({ id: downloadId });
      resolve({ downloadId, state, path: item?.filename ?? '', error: error ?? item?.error });
    };
    const onChanged = (delta: chrome.downloads.DownloadDelta) => {
      if (delta.id !== downloadId || !delta.state) return;
      if (delta.state.current === 'complete') void finish('complete');
      else if (delta.state.current === 'interrupted') void finish('interrupted', delta.error?.current);
    };
    chrome.downloads.onChanged.addListener(onChanged);
    const timer = setTimeout(() => void finish('interrupted', 'Timed out waiting for the download to finish'), DOWNLOAD_TIMEOUT_MS);
    // It may already be finished (small files complete very quickly).
    void chrome.downloads.search({ id: downloadId }).then(([item]) => {
      if (item?.state === 'complete') void finish('complete');
      else if (item?.state === 'interrupted') void finish('interrupted', item.error);
    });
  });
}

export function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}
