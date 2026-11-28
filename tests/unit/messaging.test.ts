import { afterEach, describe, expect, it } from 'vitest';
import { listen, notify, RecorderError, request, setRuntimeForTesting, type RuntimeLike } from '../../src/messaging/message-handler';

type Listener = Parameters<RuntimeLike['onMessage']['addListener']>[0];

/**
 * Simulates chrome.runtime messaging between several extension contexts:
 * a message goes to every *other* context; the first sendResponse wins.
 */
function bus() {
  const contexts: Listener[][] = [];
  function context(): RuntimeLike {
    const mine: Listener[] = [];
    contexts.push(mine);
    return {
      onMessage: { addListener: (cb) => void mine.push(cb) },
      sendMessage: (message) =>
        new Promise((resolve, reject) => {
          let responded = false;
          let pending = 0;
          for (const ctx of contexts) {
            if (ctx === mine) continue;
            for (const l of ctx) {
              const keep = l(message, {} as chrome.runtime.MessageSender, (r) => {
                if (!responded) {
                  responded = true;
                  resolve(r);
                }
              });
              if (keep === true) pending++;
            }
          }
          if (!pending && !responded) reject(new Error('Could not establish connection. Receiving end does not exist.'));
        }),
    };
  }
  return { context };
}

afterEach(() => setRuntimeForTesting(null));

describe('typed messaging', () => {
  it('routes requests to the addressed context only and returns values', async () => {
    const b = bus();
    const sw = b.context();
    const offscreen = b.context();
    const popup = b.context();

    setRuntimeForTesting(offscreen);
    listen('offscreen', { 'offscreen/ping': () => 'pong' });
    setRuntimeForTesting(sw);
    listen('sw', { 'sw/stop-all': async () => 3 });

    setRuntimeForTesting(popup);
    expect(await request('sw', 'sw/stop-all', {})).toBe(3);
    expect(await request('offscreen', 'offscreen/ping', {})).toBe('pong');
  });

  it('serialises errors with codes and rethrows them as RecorderError', async () => {
    const b = bus();
    const sw = b.context();
    const ui = b.context();
    setRuntimeForTesting(sw);
    listen('sw', {
      'sw/start': () => {
        throw new RecorderError('NOT_INVOKED', 'open the popup on that tab');
      },
      'sw/stop': () => {
        throw new Error('plain failure');
      },
    });
    setRuntimeForTesting(ui);
    await expect(request('sw', 'sw/start', { tabId: 1 })).rejects.toMatchObject({ code: 'NOT_INVOKED', message: 'open the popup on that tab' });
    const err = await request('sw', 'sw/stop', { sessionId: 'x' }).catch((e) => e);
    expect(err).toBeInstanceOf(RecorderError);
    expect(err.code).toBe('UNKNOWN');
  });

  it('reports a missing offscreen document as OFFSCREEN_UNAVAILABLE', async () => {
    const b = bus();
    const ui = b.context();
    setRuntimeForTesting(ui);
    await expect(request('offscreen', 'offscreen/ping', {})).rejects.toMatchObject({ code: 'OFFSCREEN_UNAVAILABLE' });
  });

  it('ignores foreign messages and unknown types; broadcasts reach every UI', async () => {
    const b = bus();
    const a = b.context();
    const c = b.context();
    const d = b.context();
    const got: string[] = [];
    setRuntimeForTesting(a);
    listen('ui', { 'ui/sessions': () => void got.push('a') });
    setRuntimeForTesting(c);
    listen('ui', { 'ui/sessions': () => void got.push('c') });
    setRuntimeForTesting(d);
    notify('all', 'ui/sessions', { sessions: [] });
    notify('ui', 'ui/library-changed', {}); // nobody handles it – must not throw
    await new Promise((r) => setTimeout(r, 0));
    expect(got.sort()).toEqual(['a', 'c']);
    // a raw non-envelope message is not answered
    await expect(d.sendMessage({ hello: 1 })).rejects.toThrow(/Receiving end/);
  });
});
