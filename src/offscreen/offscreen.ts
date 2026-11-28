/**
 * Offscreen document: the long-lived home of every recording session.
 * It outlives the popup and is independent of the service worker's lifetime.
 * Only chrome.runtime is available here; anything else goes through the
 * service worker.
 */
import { listen } from '../messaging/message-handler';
import { engine, reconcile, recoverRecord, refreshSettingsCache } from './recording-engine';

listen('offscreen', {
  'offscreen/ping': () => 'pong',
  'offscreen/start': async (req) => {
    await refreshSettingsCache();
    return engine.start(req);
  },
  'offscreen/stop': ({ sessionId }) => engine.stop(sessionId),
  'offscreen/pause': ({ sessionId }) => engine.pause(sessionId),
  'offscreen/resume': ({ sessionId }) => engine.resume(sessionId),
  'offscreen/stop-tab': ({ tabId }) => engine.stopByTab(tabId),
  'offscreen/get-sessions': () => engine.list(),
  'offscreen/recover': ({ recordId, ...dest }) => recoverRecord(recordId, dest),
  'offscreen/reconcile': () => reconcile(),
});

// Expose for automated end-to-end tests (no effect on normal use).
(globalThis as unknown as { __mtrEngine: typeof engine }).__mtrEngine = engine;

void refreshSettingsCache();
// Pick up anything left behind by a crash or restart.
void reconcile().catch((err) => console.warn('[MultiTab Recorder] reconcile failed', err));
