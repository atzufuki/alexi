/**
 * Alexi Signal Dispatcher
 *
 * Django-aligned synchronous/asynchronous signal dispatcher (`django.dispatch`)
 * and standard framework signals (`preSave`, `postSave`, `preDelete`,
 * `postDelete`, `requestStarted`, `requestFinished`).
 *
 * @module @alexi/core/signals
 */

// =============================================================================
// Types
// =============================================================================

/**
 * A signal receiver callback.
 *
 * Receives the `sender` that emitted the signal along with a typed `payload`.
 */
export type SignalReceiver<TPayload = Record<string, unknown>> = (
  sender: unknown,
  payload: TPayload,
) => void | Promise<void>;

/**
 * Options for connecting or disconnecting a signal receiver.
 */
export interface SignalConnectOptions {
  /**
   * Restrict this receiver to events emitted by a specific `sender`
   * (e.g. a specific `Model` class). When omitted, receives from all senders.
   */
  sender?: unknown;

  /**
   * Optional unique identifier to prevent duplicate registrations of the same
   * receiver (mirrors Django's `dispatch_uid`).
   */
  dispatchUid?: string;
}

interface ReceiverEntry<TPayload> {
  receiver: SignalReceiver<TPayload>;
  sender?: unknown;
  dispatchUid?: string;
}

// =============================================================================
// Signal Class
// =============================================================================

/**
 * Base class for all Alexi signals.
 *
 * Mirrors `django.dispatch.Signal`. Receivers can be synchronous or async and
 * are invoked in registration order when `await signal.send(sender, payload)`
 * is called.
 *
 * @example
 * ```ts
 * import { Signal } from "@alexi/core/signals";
 *
 * const userSignedUp = new Signal<{ userId: number }>();
 * userSignedUp.connect((_sender, { userId }) => {
 *   console.log("Welcome user", userId);
 * });
 * await userSignedUp.send(null, { userId: 42 });
 * ```
 */
export class Signal<
  TPayload extends Record<string, unknown> = Record<string, unknown>,
> {
  private _receivers: ReceiverEntry<TPayload>[] = [];

  /**
   * Connect a receiver to this signal.
   */
  connect(
    receiver: SignalReceiver<TPayload>,
    options: SignalConnectOptions = {},
  ): void {
    const { sender, dispatchUid } = options;

    if (dispatchUid !== undefined) {
      const exists = this._receivers.some(
        (entry) => entry.dispatchUid === dispatchUid && entry.sender === sender,
      );
      if (exists) return;
    } else {
      const exists = this._receivers.some(
        (entry) => entry.receiver === receiver && entry.sender === sender,
      );
      if (exists) return;
    }

    this._receivers.push({ receiver, sender, dispatchUid });
  }

  /**
   * Disconnect a receiver from this signal.
   *
   * Returns `true` if a matching receiver was removed, `false` otherwise.
   */
  disconnect(
    receiver?: SignalReceiver<TPayload>,
    options: SignalConnectOptions = {},
  ): boolean {
    const { sender, dispatchUid } = options;
    const before = this._receivers.length;

    this._receivers = this._receivers.filter((entry) => {
      if (dispatchUid !== undefined) {
        return !(entry.dispatchUid === dispatchUid && entry.sender === sender);
      }
      return !(entry.receiver === receiver && entry.sender === sender);
    });

    return this._receivers.length < before;
  }

  /**
   * Check whether any receivers are currently connected (optionally filtered
   * by `sender`).
   */
  hasListeners(sender?: unknown): boolean {
    if (sender === undefined) {
      return this._receivers.length > 0;
    }
    return this._receivers.some(
      (entry) => entry.sender === undefined || entry.sender === sender,
    );
  }

  /**
   * Send the signal to all matching receivers and return `[receiver, result]`
   * pairs (matching Django's `Signal.send()` return shape).
   */
  async send(
    sender: unknown,
    payload: TPayload,
  ): Promise<Array<[SignalReceiver<TPayload>, unknown]>> {
    const matching = this._receivers.filter(
      (entry) => entry.sender === undefined || entry.sender === sender,
    );

    const responses: Array<[SignalReceiver<TPayload>, unknown]> = [];
    for (const entry of matching) {
      const result = await entry.receiver(sender, payload);
      responses.push([entry.receiver, result]);
    }
    return responses;
  }

  /**
   * Remove all connected receivers (useful in tests).
   */
  clear(): void {
    this._receivers = [];
  }
}

// =============================================================================
// Standard Framework Signals
// =============================================================================

export interface ModelSavePayload extends Record<string, unknown> {
  instance: unknown;
  created?: boolean;
  updateFields?: string[];
  using?: string;
}

export interface ModelDeletePayload extends Record<string, unknown> {
  instance: unknown;
  using?: string;
}

export interface RequestSignalPayload extends Record<string, unknown> {
  request: Request;
}

/** Sent at the beginning of a model's `save()` method. */
export const preSave: Signal<ModelSavePayload> = new Signal<ModelSavePayload>();

/** Sent at the end of a model's `save()` method. */
export const postSave: Signal<ModelSavePayload> = new Signal<
  ModelSavePayload
>();

/** Sent at the beginning of a model's `delete()` method. */
export const preDelete: Signal<ModelDeletePayload> = new Signal<
  ModelDeletePayload
>();

/** Sent at the end of a model's `delete()` method. */
export const postDelete: Signal<ModelDeletePayload> = new Signal<
  ModelDeletePayload
>();

/** Sent when Alexi starts processing an HTTP request. */
export const requestStarted: Signal<RequestSignalPayload> = new Signal<
  RequestSignalPayload
>();

/** Sent when Alexi finishes processing an HTTP request. */
export const requestFinished: Signal<RequestSignalPayload> = new Signal<
  RequestSignalPayload
>();
