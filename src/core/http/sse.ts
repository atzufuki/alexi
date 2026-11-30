/**
 * Server-Sent Events (SSE) primitives for Alexi HTTP.
 *
 * Provides {@link EventStreamResponse}, {@link sseResponse}, and wire-format
 * helpers built purely on Web Standard APIs (`ReadableStream`, `Response`,
 * `TextEncoder`, `AbortController`, `setInterval`) so they run identically on
 * Deno, Deno Deploy, and browser Service Workers.
 *
 * @module @alexi/core/http/sse
 */

// =============================================================================
// Constants
// =============================================================================

/** Default keep-alive heartbeat interval in milliseconds (15 seconds). */
const DEFAULT_KEEP_ALIVE_MS = 15_000;

/** Default keep-alive SSE comment text. */
const DEFAULT_KEEP_ALIVE_COMMENT = "keep-alive";

const _textEncoder = new TextEncoder();

// =============================================================================
// Types
// =============================================================================

/**
 * Structured Server-Sent Event frame.
 *
 * Mirrors the WHATWG HTML Server-Sent Events wire format (`id:`, `event:`,
 * `data:`, `retry:`, and `: comment` lines).
 */
export interface ServerSentEvent {
  /**
   * Event payload.
   *
   * Strings are emitted verbatim (split across multiple `data:` lines on line
   * breaks). All other values are serialized with `JSON.stringify()`.
   */
  data: unknown;

  /**
   * Optional event type (`event: <name>`).
   *
   * When omitted, `EventSource` clients dispatch the event under the default
   * `"message"` listener.
   */
  event?: string;

  /**
   * Optional event identifier (`id: <id>`).
   *
   * Sent back by reconnecting `EventSource` clients in the `Last-Event-ID`
   * request header.
   */
  id?: string | number;

  /**
   * Optional client reconnection delay in milliseconds (`retry: <ms>`).
   */
  retry?: number;

  /**
   * Optional SSE comment line(s) emitted immediately before the event fields.
   */
  comment?: string;
}

/**
 * Accepted input for an SSE frame: either a structured {@link ServerSentEvent}
 * or a plain string shorthand (equivalent to `{ data: value }`).
 */
export type ServerSentEventInput = ServerSentEvent | string;

/**
 * Imperative controller passed to push-based {@link EventStreamSetup}
 * callbacks.
 */
export interface EventStreamController {
  /**
   * Enqueue a formatted Server-Sent Event frame.
   *
   * @returns `true` if the frame was enqueued, or `false` if the stream is
   *   already closed.
   */
  send(event: ServerSentEventInput): boolean;

  /**
   * Enqueue an SSE comment frame (`: <text>\n\n`), useful for custom
   * keep-alive pings or diagnostics.
   *
   * @returns `true` if the comment was enqueued, or `false` if the stream is
   *   already closed.
   */
  comment(text?: string): boolean;

  /**
   * Close the event stream cleanly and run any registered cleanup hooks.
   */
  close(): void;

  /**
   * `AbortSignal` that aborts when the client disconnects, the response stream
   * is cancelled, `close()` is called, or the linked request signal aborts.
   */
  readonly signal: AbortSignal;

  /**
   * Whether the stream has been closed or cancelled.
   */
  readonly closed: boolean;
}

/**
 * Optional teardown callback returned by {@link EventStreamSetup}.
 */
export type EventStreamCleanup = () => void | Promise<void>;

/**
 * Push-based setup callback for {@link EventStreamResponse} /
 * {@link sseResponse}.
 *
 * May optionally return a cleanup function invoked when the stream closes or
 * the client disconnects.
 */
export type EventStreamSetup = (
  controller: EventStreamController,
) => void | EventStreamCleanup | Promise<void | EventStreamCleanup>;

/**
 * Data source accepted by {@link EventStreamResponse} and {@link sseResponse}.
 *
 * - An `AsyncIterable` (e.g. an `async function*` generator)
 * - A synchronous `Iterable` (e.g. an array or generator)
 * - A push-based {@link EventStreamSetup} callback receiving an
 *   {@link EventStreamController}
 */
export type EventStreamSource =
  | AsyncIterable<ServerSentEventInput>
  | Iterable<ServerSentEventInput>
  | EventStreamSetup;

/**
 * Options for configuring {@link EventStreamResponse} and {@link sseResponse}.
 */
export interface EventStreamOptions {
  /**
   * HTTP status code.
   * @default 200
   */
  status?: number;

  /**
   * Optional HTTP status text.
   */
  statusText?: string;

  /**
   * Additional HTTP headers merged into the response.
   *
   * `Content-Type: text/event-stream; charset=utf-8`,
   * `Cache-Control: no-cache`, and `X-Accel-Buffering: no` are set by default
   * unless explicitly provided here.
   */
  headers?: HeadersInit;

  /**
   * `AbortSignal` (typically `request.signal`) whose abort closes the stream
   * and triggers cleanup when the client disconnects.
   */
  signal?: AbortSignal;

  /**
   * Optional incoming `Request` shorthand; if `signal` is not provided,
   * `request.signal` is used automatically.
   */
  request?: Request;

  /**
   * Interval in milliseconds for automatic keep-alive comment frames
   * (`: keep-alive\n\n`). Set to `false` or `0` to disable automatic
   * heartbeats.
   *
   * @default 15000
   */
  keepAliveMs?: number | false;

  /**
   * Comment text used for automatic keep-alive frames.
   * @default "keep-alive"
   */
  keepAliveComment?: string;

  /**
   * Initial `retry: <ms>` directive emitted as soon as the stream opens.
   */
  retry?: number;

  /**
   * Optional callback invoked once when the stream closes or disconnects.
   */
  onClose?: () => void | Promise<void>;
}

// =============================================================================
// Formatting Helpers
// =============================================================================

/**
 * Strip newline characters from single-line SSE fields (`event`, `id`) to
 * prevent frame/header injection.
 */
function _sanitizeFieldValue(value: string, stripNull = false): string {
  const cleaned = value.replace(/[\r\n]+/g, "");
  return stripNull ? cleaned.replace(/\0/g, "") : cleaned;
}

/**
 * Format an SSE comment frame (`: <text>\n\n`).
 *
 * Multiline comments are split across individual `: <line>\n` lines.
 *
 * @param text - Optional comment text (defaults to empty comment `:\n\n`).
 */
export function formatSseComment(text = ""): string {
  if (text.length === 0) {
    return ":\n\n";
  }
  const lines = text.split(/\r\n|\r|\n/);
  return lines.map((line) => `: ${line}\n`).join("") + "\n";
}

/**
 * Format a {@link ServerSentEventInput} into a WHATWG-compliant Server-Sent
 * Events wire frame terminated by `\n\n`.
 *
 * - `comment` is emitted as `: <line>\n`
 * - `id` is emitted as `id: <id>\n` (with `\r`, `\n`, `\0` stripped)
 * - `event` is emitted as `event: <name>\n` (with `\r`, `\n` stripped)
 * - `retry` is emitted as `retry: <ms>\n` (non-negative integer)
 * - `data` strings are split on line breaks into one `data:` line per line;
 *   non-string values are JSON-serialized.
 *
 * @param input - Structured event object or plain string payload.
 */
export function formatServerSentEvent(input: ServerSentEventInput): string {
  if (typeof input === "string") {
    const lines = input.split(/\r\n|\r|\n/);
    return lines.map((line) => `data: ${line}\n`).join("") + "\n";
  }

  let frame = "";

  if (input.comment !== undefined && input.comment.length > 0) {
    for (const line of input.comment.split(/\r\n|\r|\n/)) {
      frame += `: ${line}\n`;
    }
  }

  if (input.id !== undefined) {
    const id = _sanitizeFieldValue(String(input.id), true);
    frame += `id: ${id}\n`;
  }

  if (input.event !== undefined && input.event.length > 0) {
    const eventName = _sanitizeFieldValue(input.event);
    if (eventName.length > 0) {
      frame += `event: ${eventName}\n`;
    }
  }

  if (input.retry !== undefined && Number.isFinite(input.retry)) {
    const retryMs = Math.max(0, Math.floor(input.retry));
    frame += `retry: ${retryMs}\n`;
  }

  const serializedData = typeof input.data === "string"
    ? input.data
    : input.data === undefined
    ? ""
    : (JSON.stringify(input.data) ?? "");

  for (const line of serializedData.split(/\r\n|\r|\n/)) {
    frame += `data: ${line}\n`;
  }

  return `${frame}\n`;
}

// =============================================================================
// Stream Construction
// =============================================================================

function _isAsyncIterable(
  source: EventStreamSource,
): source is AsyncIterable<ServerSentEventInput> {
  return (
    typeof source === "object" &&
    source !== null &&
    Symbol.asyncIterator in source &&
    typeof (source as AsyncIterable<ServerSentEventInput>)[
        Symbol.asyncIterator
      ] === "function"
  );
}

function _isSyncIterable(
  source: EventStreamSource,
): source is Iterable<ServerSentEventInput> {
  return (
    typeof source === "object" &&
    source !== null &&
    Symbol.iterator in source &&
    typeof (source as Iterable<ServerSentEventInput>)[Symbol.iterator] ===
      "function"
  );
}

/**
 * Build the underlying `ReadableStream<Uint8Array>` for an SSE response.
 */
function _createEventStream(
  source: EventStreamSource,
  options: EventStreamOptions,
): ReadableStream<Uint8Array> {
  const externalSignal = options.signal ?? options.request?.signal;
  const internalAbort = new AbortController();

  let closed = false;
  let teardownRan = false;
  let heartbeatStarted = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let cleanupFn: EventStreamCleanup | undefined;
  let asyncIterator: AsyncIterator<ServerSentEventInput> | undefined;
  let syncIterator: Iterator<ServerSentEventInput> | undefined;
  let streamController!: ReadableStreamDefaultController<Uint8Array>;

  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const runTeardown = (): void => {
    if (teardownRan) return;
    teardownRan = true;
    stopHeartbeat();

    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }

    if (!internalAbort.signal.aborted) {
      internalAbort.abort();
    }

    if (cleanupFn) {
      const fn = cleanupFn;
      cleanupFn = undefined;
      try {
        Promise.resolve(fn()).catch(() => {});
      } catch {
        // Ignore teardown errors to prevent unhandled rejections on disconnect.
      }
    }

    if (asyncIterator) {
      const iter = asyncIterator;
      asyncIterator = undefined;
      if (typeof iter.return === "function") {
        try {
          Promise.resolve(iter.return()).catch(() => {});
        } catch {
          // Ignore iterator cleanup errors.
        }
      }
    }

    if (syncIterator) {
      const iter = syncIterator;
      syncIterator = undefined;
      if (typeof iter.return === "function") {
        try {
          iter.return();
        } catch {
          // Ignore iterator cleanup errors.
        }
      }
    }

    if (options.onClose) {
      const onClose = options.onClose;
      try {
        Promise.resolve(onClose()).catch(() => {});
      } catch {
        // Ignore onClose errors.
      }
    }
  };

  const closeStream = (): void => {
    if (closed) return;
    closed = true;
    try {
      streamController.close();
    } catch {
      // Stream may already be closed or cancelled.
    }
    runTeardown();
  };

  const errorStream = (error: unknown): void => {
    if (closed) return;
    closed = true;
    try {
      streamController.error(error);
    } catch {
      // Stream may already be closed or cancelled.
    }
    runTeardown();
  };

  const enqueueText = (text: string): boolean => {
    if (closed) return false;
    try {
      streamController.enqueue(_textEncoder.encode(text));
      return true;
    } catch {
      closeStream();
      return false;
    }
  };

  const startHeartbeat = (): void => {
    if (heartbeatStarted || closed) return;
    heartbeatStarted = true;

    const interval = options.keepAliveMs === undefined
      ? DEFAULT_KEEP_ALIVE_MS
      : options.keepAliveMs;

    if (
      typeof interval === "number" &&
      interval > 0 &&
      Number.isFinite(interval)
    ) {
      const comment = options.keepAliveComment ?? DEFAULT_KEEP_ALIVE_COMMENT;
      const frame = _textEncoder.encode(formatSseComment(comment));
      heartbeatTimer = setInterval(() => {
        if (closed) {
          stopHeartbeat();
          return;
        }
        try {
          streamController.enqueue(frame);
        } catch {
          closeStream();
        }
      }, interval);
    }
  };

  const onExternalAbort = (): void => {
    if (!internalAbort.signal.aborted) {
      internalAbort.abort(externalSignal?.reason);
    }
    closeStream();
  };

  const isSetupFn = typeof source === "function";

  // Use highWaterMark: 0 so pull() (and therefore heartbeat timers / lazy
  // generator iteration) only starts once a consumer actually reads the body.
  return new ReadableStream<Uint8Array>(
    {
      start(controller: ReadableStreamDefaultController<Uint8Array>): void {
        streamController = controller;

        if (externalSignal?.aborted) {
          closed = true;
          internalAbort.abort(externalSignal.reason);
          try {
            controller.close();
          } catch {
            // Already closed.
          }
          return;
        }

        if (externalSignal) {
          externalSignal.addEventListener("abort", onExternalAbort, {
            once: true,
          });
        }

        if (options.retry !== undefined && Number.isFinite(options.retry)) {
          const retryMs = Math.max(0, Math.floor(options.retry));
          enqueueText(`retry: ${retryMs}\n\n`);
        }

        if (isSetupFn) {
          const sseController: EventStreamController = {
            send(event: ServerSentEventInput): boolean {
              return enqueueText(formatServerSentEvent(event));
            },
            comment(text?: string): boolean {
              return enqueueText(formatSseComment(text ?? ""));
            },
            close(): void {
              closeStream();
            },
            get signal(): AbortSignal {
              return internalAbort.signal;
            },
            get closed(): boolean {
              return closed;
            },
          };

          try {
            const result = source(sseController);
            if (typeof result === "function") {
              if (closed) {
                Promise.resolve(result()).catch(() => {});
              } else {
                cleanupFn = result;
              }
            } else if (
              result !== undefined &&
              typeof (result as PromiseLike<void | EventStreamCleanup>).then ===
                "function"
            ) {
              Promise.resolve(result).then(
                (cleanup) => {
                  if (typeof cleanup === "function") {
                    if (closed) {
                      Promise.resolve(cleanup()).catch(() => {});
                    } else {
                      cleanupFn = cleanup;
                    }
                  }
                },
                (err) => {
                  if (!closed) {
                    errorStream(err);
                  }
                },
              );
            }
          } catch (err) {
            errorStream(err);
          }
        }
      },

      async pull(): Promise<void> {
        if (closed) return;

        startHeartbeat();

        if (isSetupFn) {
          // Push-based stream: events arrive via controller.send() or heartbeats.
          return;
        }

        try {
          if (_isAsyncIterable(source)) {
            if (!asyncIterator) {
              asyncIterator = source[Symbol.asyncIterator]();
            }
            const next = await asyncIterator.next();
            if (closed) return;
            if (next.done) {
              asyncIterator = undefined;
              closeStream();
              return;
            }
            enqueueText(formatServerSentEvent(next.value));
          } else if (_isSyncIterable(source)) {
            if (!syncIterator) {
              syncIterator = source[Symbol.iterator]();
            }
            const next = syncIterator.next();
            if (closed) return;
            if (next.done) {
              syncIterator = undefined;
              closeStream();
              return;
            }
            enqueueText(formatServerSentEvent(next.value));
          } else {
            closeStream();
          }
        } catch (err) {
          errorStream(err);
        }
      },

      cancel(): void {
        if (closed) return;
        closed = true;
        runTeardown();
      },
    },
    { highWaterMark: 0 },
  );
}

// =============================================================================
// EventStreamResponse & sseResponse()
// =============================================================================

/**
 * HTTP `Response` subclass for Server-Sent Events (`text/event-stream`).
 *
 * Accepts either an `AsyncIterable` / `Iterable` of events or a push-based
 * setup callback receiving an {@link EventStreamController}. Sets standard SSE
 * headers (`Content-Type: text/event-stream; charset=utf-8`,
 * `Cache-Control: no-cache`, `X-Accel-Buffering: no`), emits automatic
 * keep-alive heartbeats, and cleans up resources on client disconnect via
 * `request.signal` or stream cancellation.
 *
 * 100% isomorphic — works on Deno, Deno Deploy, and browser Service Workers.
 *
 * @example Async generator source
 * ```ts
 * import { EventStreamResponse } from "@alexi/core/http";
 *
 * export function eventsView(request: Request): Response {
 *   return new EventStreamResponse(
 *     async function* () {
 *       yield { id: 1, event: "greeting", data: { message: "hello" } };
 *       yield { id: 2, event: "done", data: "bye" };
 *     }(),
 *     { signal: request.signal },
 *   );
 * }
 * ```
 */
export class EventStreamResponse extends Response {
  /**
   * Create a new Server-Sent Events response.
   *
   * @param source - Async/sync iterable of events or push-based setup callback.
   * @param options - Optional status, headers, abort signal, and heartbeat settings.
   */
  constructor(
    source: EventStreamSource,
    options: EventStreamOptions = {},
  ) {
    const stream = _createEventStream(source, options);
    const headers = new Headers(options.headers);

    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", "text/event-stream; charset=utf-8");
    }
    if (!headers.has("Cache-Control")) {
      headers.set("Cache-Control", "no-cache");
    }
    if (!headers.has("X-Accel-Buffering")) {
      headers.set("X-Accel-Buffering", "no");
    }

    super(stream, {
      status: options.status ?? 200,
      statusText: options.statusText,
      headers,
    });
  }
}

/**
 * Convenience factory that creates an {@link EventStreamResponse}.
 *
 * @param source - Async/sync iterable of events or push-based setup callback.
 * @param options - Optional status, headers, abort signal, and heartbeat settings.
 * @returns An {@link EventStreamResponse} ready to return from any Alexi view.
 *
 * @example Push-based SSE with cleanup on disconnect
 * ```ts
 * import { sseResponse } from "@alexi/core/http";
 *
 * export function notificationsView(request: Request): Response {
 *   return sseResponse(
 *     (stream) => {
 *       stream.send({ event: "connected", data: { ok: true } });
 *       const timer = setInterval(() => {
 *         stream.send({ event: "tick", data: { ts: Date.now() } });
 *       }, 1000);
 *       return () => clearInterval(timer);
 *     },
 *     { signal: request.signal },
 *   );
 * }
 * ```
 */
export function sseResponse(
  source: EventStreamSource,
  options: EventStreamOptions = {},
): EventStreamResponse {
  return new EventStreamResponse(source, options);
}
