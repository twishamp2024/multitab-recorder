/**
 * Typed wrapper around chrome.runtime messaging.
 *
 * Every message is an envelope `{ __mtr: true, target, type, payload }`.
 * chrome.runtime.sendMessage delivers a message to *every* extension context
 * (service worker, offscreen document, popup, options page) except the sender,
 * so each context only answers messages addressed to its own `target`.
 *
 * Handlers return values (or Promises); failures are serialised as
 * `{ ok: false, error }` and re-thrown on the calling side as `RecorderError`.
 */
import type { ApiError, ErrorCode } from '../shared/types';
import { errorMessage } from '../shared/utilities';
import type { MessageMap, MessageTarget, MessageType } from './messages';

export interface Envelope<K extends MessageType = MessageType> {
  __mtr: true;
  target: MessageTarget;
  type: K;
  payload: MessageMap[K]['req'];
}

type Wire<T> = { ok: true; value: T } | { ok: false; error: ApiError };

export class RecorderError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'RecorderError';
    this.code = code;
  }
  toApiError(): ApiError {
    return { code: this.code, message: this.message };
  }
}

export function toApiError(err: unknown): ApiError {
  if (err instanceof RecorderError) return err.toApiError();
  if (err && typeof err === 'object' && 'code' in err && 'message' in err) {
    const e = err as { code: unknown; message: unknown };
    if (typeof e.code === 'string') return { code: e.code as ErrorCode, message: String(e.message) };
  }
  return { code: 'UNKNOWN', message: errorMessage(err) };
}

export function isEnvelope(msg: unknown): msg is Envelope {
  return !!msg && typeof msg === 'object' && (msg as { __mtr?: unknown }).__mtr === true;
}

export function makeEnvelope<K extends MessageType>(target: MessageTarget, type: K, payload: MessageMap[K]['req']): Envelope<K> {
  return { __mtr: true, target, type, payload };
}

/** Minimal surface of chrome.runtime used here (lets tests inject a fake). */
export interface RuntimeLike {
  sendMessage(message: unknown): Promise<unknown>;
  onMessage: {
    addListener(
      cb: (message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r?: unknown) => void) => boolean | void,
    ): void;
  };
}

let runtimeOverride: RuntimeLike | null = null;
export function setRuntimeForTesting(rt: RuntimeLike | null): void {
  runtimeOverride = rt;
}
function runtime(): RuntimeLike {
  return runtimeOverride ?? (chrome.runtime as unknown as RuntimeLike);
}

/** Send a request and wait for the typed response. Throws RecorderError on failure. */
export async function request<K extends MessageType>(
  target: MessageTarget,
  type: K,
  payload: MessageMap[K]['req'],
): Promise<MessageMap[K]['res']> {
  let raw: unknown;
  try {
    raw = await runtime().sendMessage(makeEnvelope(target, type, payload));
  } catch (err) {
    const msg = errorMessage(err);
    if (/receiving end does not exist|could not establish connection/i.test(msg)) {
      throw new RecorderError(target === 'offscreen' ? 'OFFSCREEN_UNAVAILABLE' : 'UNKNOWN', msg);
    }
    throw new RecorderError('UNKNOWN', msg);
  }
  const wire = raw as Wire<MessageMap[K]['res']> | undefined;
  if (!wire || typeof wire !== 'object' || !('ok' in wire)) {
    throw new RecorderError(target === 'offscreen' ? 'OFFSCREEN_UNAVAILABLE' : 'UNKNOWN', `No response for ${type}`);
  }
  if (!wire.ok) throw new RecorderError(wire.error.code, wire.error.message);
  return wire.value;
}

/** Fire-and-forget notification (e.g. state broadcasts). Never throws. */
export function notify<K extends MessageType>(target: MessageTarget, type: K, payload: MessageMap[K]['req']): void {
  try {
    const p = runtime().sendMessage(makeEnvelope(target, type, payload));
    if (p && typeof (p as Promise<unknown>).catch === 'function') (p as Promise<unknown>).catch(() => undefined);
  } catch {
    /* no listener – fine */
  }
}

export type Handler<K extends MessageType> = (
  payload: MessageMap[K]['req'],
  sender: chrome.runtime.MessageSender,
) => MessageMap[K]['res'] | Promise<MessageMap[K]['res']>;

export type HandlerTable = { [K in MessageType]?: Handler<K> };

/**
 * Register handlers for one target. Only messages addressed to `target`
 * (or to 'all' for broadcasts) are processed; unhandled types are ignored so
 * another context may answer them.
 */
export function listen(target: MessageTarget, handlers: HandlerTable): void {
  runtime().onMessage.addListener((message, sender, sendResponse) => {
    if (!isEnvelope(message)) return false;
    if (message.target !== target && message.target !== 'all') return false;
    const handler = handlers[message.type] as Handler<MessageType> | undefined;
    if (!handler) return false;
    Promise.resolve()
      .then(() => handler(message.payload, sender))
      .then(
        (value) => sendResponse({ ok: true, value } satisfies Wire<unknown>),
        (err) => sendResponse({ ok: false, error: toApiError(err) } satisfies Wire<unknown>),
      );
    return true; // keep the channel open for the async response
  });
}
