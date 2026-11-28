/**
 * Turning a tabCapture stream id into the MediaStream that gets recorded.
 * Runs in the offscreen document.
 *
 *  - The stream id comes from chrome.tabCapture.getMediaStreamId({targetTabId})
 *    in the service worker. It is single-use and expires within seconds, so it
 *    is consumed immediately with one getUserMedia() call.
 *  - Capturing a tab's audio mutes it for the user; we route it back to the
 *    speakers through Web Audio (playTabAudio).
 *  - Microphone audio is mixed only into the *recording*, never into the
 *    speaker output, so there is no feedback loop.
 */
import type { RecordingConfig } from '../shared/types';
import { errorMessage } from '../shared/utilities';

export interface AcquiredMedia {
  /** Stream given to MediaRecorder: 1 video track + at most 1 audio track. */
  recordStream: MediaStream;
  videoTrack: MediaStreamTrack;
  hasTabAudio: boolean;
  hasMicrophone: boolean;
  warnings: string[];
  /** Stop every track and disconnect audio nodes. Idempotent. */
  release(): void;
}

let sharedContext: AudioContext | null = null;

/** One AudioContext is shared by all sessions; each session owns its own nodes. */
export async function getAudioContext(): Promise<AudioContext> {
  if (!sharedContext || sharedContext.state === 'closed') sharedContext = new AudioContext({ latencyHint: 'playback' });
  if (sharedContext.state === 'suspended') {
    try {
      await sharedContext.resume();
    } catch {
      /* reported by caller via state */
    }
  }
  return sharedContext;
}

type ChromeTabConstraints = MediaTrackConstraints & {
  mandatory: Record<string, string | number>;
};

export function buildTabConstraints(streamId: string, config: RecordingConfig): MediaStreamConstraints {
  const video: ChromeTabConstraints = {
    mandatory: {
      chromeMediaSource: 'tab',
      chromeMediaSourceId: streamId,
      // min (2x2) and max have different aspect ratios -> Chrome uses the
      // ANY_WITHIN_LIMIT resolution policy: frames follow the tab's own aspect
      // ratio (no letterboxing), scaled down to fit inside max.
      minWidth: 2,
      minHeight: 2,
      maxWidth: config.maxWidth,
      maxHeight: config.maxHeight,
      maxFrameRate: config.maxFrameRate,
    },
  };
  const audio: ChromeTabConstraints | false = config.captureTabAudio
    ? { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } }
    : false;
  return { video, audio } as MediaStreamConstraints;
}

export async function acquireTabMedia(streamId: string, config: RecordingConfig): Promise<AcquiredMedia> {
  const warnings: string[] = [];
  const tabStream = await navigator.mediaDevices.getUserMedia(buildTabConstraints(streamId, config));
  const videoTrack = tabStream.getVideoTracks()[0];
  if (!videoTrack) {
    tabStream.getTracks().forEach((t) => t.stop());
    throw new Error('The tab did not provide a video stream.');
  }
  // Hint to the encoder that this is screen-like content.
  try {
    videoTrack.contentHint = 'detail';
  } catch {
    /* ignore */
  }

  const tabAudioTrack = tabStream.getAudioTracks()[0] ?? null;
  let micStream: MediaStream | null = null;
  if (config.captureMicrophone) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (err) {
      warnings.push(
        `Microphone unavailable (${errorMessage(err)}). Grant microphone access on the Settings page; recording continues without it.`,
      );
    }
  }
  const micTrack = micStream?.getAudioTracks()[0] ?? null;

  const nodes: AudioNode[] = [];
  let recordAudioTrack: MediaStreamTrack | null = tabAudioTrack;

  if (tabAudioTrack || micTrack) {
    const needsGraph = (tabAudioTrack && config.playTabAudio) || micTrack;
    if (needsGraph) {
      const ctx = await getAudioContext();
      if (ctx.state !== 'running') warnings.push('Audio output is suspended by the browser; the tab may sound muted while recording.');
      let tabSource: MediaStreamAudioSourceNode | null = null;
      if (tabAudioTrack) {
        tabSource = ctx.createMediaStreamSource(new MediaStream([tabAudioTrack]));
        nodes.push(tabSource);
        // Keep the tab audible to the user (tab capture mutes it otherwise).
        if (config.playTabAudio) tabSource.connect(ctx.destination);
      }
      if (micTrack) {
        // Mix tab + mic into a dedicated destination that only feeds the recorder.
        const mixDest = ctx.createMediaStreamDestination();
        nodes.push(mixDest);
        if (tabSource) tabSource.connect(mixDest);
        const micSource = ctx.createMediaStreamSource(new MediaStream([micTrack]));
        nodes.push(micSource);
        micSource.connect(mixDest); // never connected to ctx.destination -> no feedback loop
        recordAudioTrack = mixDest.stream.getAudioTracks()[0] ?? tabAudioTrack;
      }
    }
  }

  const recordStream = new MediaStream(recordAudioTrack ? [videoTrack, recordAudioTrack] : [videoTrack]);
  let released = false;
  return {
    recordStream,
    videoTrack,
    hasTabAudio: !!tabAudioTrack,
    hasMicrophone: !!micTrack,
    warnings,
    release() {
      if (released) return;
      released = true;
      for (const n of nodes) {
        try {
          n.disconnect();
        } catch {
          /* ignore */
        }
      }
      tabStream.getTracks().forEach((t) => t.stop());
      micStream?.getTracks().forEach((t) => t.stop());
      recordStream.getTracks().forEach((t) => t.stop());
    },
  };
}
