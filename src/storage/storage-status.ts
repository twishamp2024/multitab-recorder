import { sanitizeRelativeFolder } from '../shared/filename';
import type { Settings, StorageStatus } from '../shared/types';
import { getCurrentFolder, queryFolderPermission } from './filesystem';

/** Storage indicator data. Must run in a window/worker context (not the service worker). */
export async function computeStorageStatus(settings: Settings): Promise<StorageStatus> {
  let availableBytes: number | undefined;
  try {
    const est = await navigator.storage.estimate();
    if (est.quota !== undefined && est.usage !== undefined) availableBytes = Math.max(0, est.quota - est.usage);
  } catch {
    /* not supported */
  }
  const lowSpace = availableBytes !== undefined && availableBytes < settings.lowDiskWarningMb * 1024 * 1024;
  if (settings.storageMode === 'downloads') {
    const sub = sanitizeRelativeFolder(settings.downloadsSubfolder);
    return {
      mode: 'downloads',
      folderName: sub ? `Downloads/${sub}` : 'Downloads',
      displayPath: sub ? `Downloads\\${sub.replace(/\//g, '\\')}` : 'Downloads',
      folderPermission: 'granted',
      availableBytes,
      lowSpace,
    };
  }
  const folder = await getCurrentFolder();
  return {
    mode: 'folder',
    folderName: folder?.name,
    displayPath: folder ? folder.displayPath || folder.name : undefined,
    folderPermission: await queryFolderPermission(folder?.handle),
    availableBytes,
    lowSpace,
  };
}
