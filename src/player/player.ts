/**
 * Built-in player for recordings stored in a picked folder (or still in the
 * staging area). Reads the file through the File System Access handle – the
 * extension cannot open file:// URLs of arbitrary folders.
 */
import './player.css';
import { getStagedFile } from '../recording/chunk-sink';
import { $, h, icon } from '../shared/dom';
import { formatBytes, formatDateTime, formatDuration } from '../shared/utilities';
import { getFileInFolder, getFolder, queryFolderPermission, requestFolderPermission } from '../storage/filesystem';
import { getRecord } from '../storage/recording-library';

function show(file: Blob): void {
  const url = URL.createObjectURL(file);
  const video = h('video', { controls: true, autoplay: true, src: url, preload: 'metadata' }) as HTMLVideoElement;
  $('#stage').replaceChildren(video);
  window.addEventListener('unload', () => URL.revokeObjectURL(url));
}

function message(text: string, action?: HTMLElement): void {
  $('#stage').replaceChildren(h('div', { class: 'notice notice-warn' }, icon('warn'), h('div', { style: 'flex:1' }, text), action ?? null));
}

async function main(): Promise<void> {
  const id = new URLSearchParams(location.search).get('id') ?? '';
  const record = await getRecord(id);
  if (!record) return message('Recording not found in the library.');
  document.title = `${record.fileName} – MultiTab Recorder`;
  $('#title').textContent = record.fileName;
  $('#meta').textContent = `${record.tabTitle} · ${formatDateTime(record.startedAt)} · ${formatDuration(record.durationMs)} · ${formatBytes(record.sizeBytes)}`;

  if (record.location.kind === 'folder') {
    const loc = record.location;
    const folder = await getFolder(loc.folderId);
    if (!folder) return message('The folder of this recording is no longer known to the extension.');
    const play = async () => {
      try {
        show(await getFileInFolder(folder.handle, loc.fileName));
      } catch (err) {
        message(`Could not read “${loc.fileName}” from “${folder.name}”: ${(err as Error).message}`);
      }
    };
    if ((await queryFolderPermission(folder.handle)) === 'granted') return play();
    return message(
      `Chrome needs you to confirm access to “${folder.name}”.`,
      h(
        'button',
        {
          class: 'btn btn-primary btn-sm',
          onclick: async () => {
            if ((await requestFolderPermission(folder.handle)) === 'granted') await play();
          },
        },
        'Allow access',
      ),
    );
  }
  if (record.stagingName) {
    const staged = await getStagedFile(record.stagingName);
    if (staged) return show(staged);
  }
  message('This recording is not available for playback here.');
}

void main();
