/**
 * Alexi Views - Class-Based Views: WebSocketView
 *
 * Provides a Django-style class-based view wrapping `Deno.upgradeWebSocket()`
 * with ergonomic lifecycle hooks (`onConnect`, `onMessage`, `onClose`,
 * `onError`), `RequestContext`-based authentication and permission checks,
 * subprotocol negotiation, and a graceful HTTP `501 Not Implemented` fallback
 * on runtimes without `Deno.upgradeWebSocket` (such as browser Service
 * Workers).
 *
 * @module @alexi/core/views/websocket_view
 */

import { getRequestContext } from "../../context.ts";
import type { RequestContext, RequestContextUser } from "../../context.ts";
import { View } from "./base.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Options forwarded to `Deno.upgradeWebSocket(request, options)`.
 */
export interface WebSocketUpgradeOptions {
  /** Negotiated `Sec-WebSocket-Protocol` subprotocol to accept. */
  protocol?: string;
  /** Idle connection timeout in seconds before closing the socket. */
  idleTimeout?: number;
}

/**
 * Pair returned by `Deno.upgradeWebSocket(request, options)`.
 */
export interface WebSocketUpgradeResult {
  /** The server-side `WebSocket` instance. */
  socket: WebSocket;
  /** The HTTP `101 Switching Protocols` upgrade `Response`. */
  response: Response;
}

/**
 * Contextual metadata passed to every {@link WebSocketView} lifecycle hook.
 */
export interface WebSocketContext {
  /** The originating HTTP upgrade `Request`. */
  readonly request: Request;
  /** URL route parameters captured by the URL resolver. */
  readonly params: Record<string, string>;
  /** Unified per-request context (authenticated `user`, `session`, etc.). */
  readonly requestContext: RequestContext;
  /** Negotiated WebSocket subprotocol, if any. */
  readonly protocol?: string;
}

type UpgradeWebSocketFn = (
  request: Request,
  options?: WebSocketUpgradeOptions,
) => WebSocketUpgradeResult;

// =============================================================================
// Helpers
// =============================================================================

/**
 * Parse a comma-separated `Sec-WebSocket-Protocol` request header into
 * trimmed, non-empty protocol names.
 */
function _parseRequestedProtocols(request: Request): string[] {
  const header = request.headers.get("sec-websocket-protocol");
  if (!header) return [];
  return header
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/**
 * Convert an arbitrary thrown error into an `ErrorEvent` suitable for
 * {@link WebSocketView.onError}.
 */
function _toErrorEvent(error: unknown): ErrorEvent {
  const message = error instanceof Error ? error.message : String(error);
  return new ErrorEvent("error", { error, message });
}

// =============================================================================
// WebSocketView
// =============================================================================

/**
 * Class-based view for handling WebSocket connections via
 * `Deno.upgradeWebSocket()`.
 *
 * Mount on any Alexi URL pattern using `MyWebSocketView.asView()` just like
 * any other class-based view. Each incoming WebSocket connection gets a fresh
 * view instance, preserving per-connection isolation.
 *
 * Authentication and authorization run **before** upgrading the HTTP
 * connection, allowing normal `401 Unauthorized` / `403 Forbidden` responses
 * to be returned when access is denied.
 *
 * On runtimes where `Deno.upgradeWebSocket` is unavailable (for example,
 * browser Service Workers), `WebSocketView` degrades gracefully and returns an
 * HTTP `501 Not Implemented` response.
 *
 * @example Echo & chat room WebSocket view
 * ```ts
 * import { WebSocketView } from "@alexi/core/views";
 * import type { WebSocketContext } from "@alexi/core/views";
 * import type { RequestContext } from "@alexi/core/http";
 *
 * export class ChatRoomView extends WebSocketView {
 *   override loginRequired = true;
 *
 *   override hasPermission(
 *     _request: Request,
 *     params: Record<string, string>,
 *     context: RequestContext,
 *   ): boolean {
 *     return Boolean(context.user && params.room);
 *   }
 *
 *   override onConnect(socket: WebSocket, context: WebSocketContext): void {
 *     socket.send(JSON.stringify({ joined: context.params.room }));
 *   }
 *
 *   override onMessage(
 *     socket: WebSocket,
 *     data: string | ArrayBuffer | Blob,
 *     _context: WebSocketContext,
 *   ): void {
 *     if (typeof data === "string") {
 *       socket.send(`echo: ${data}`);
 *     }
 *   }
 * }
 *
 * // In urls.ts:
 * // path("ws/chat/:room/", ChatRoomView.asView(), { name: "ws-chat" })
 * ```
 */
export class WebSocketView extends View {
  /** WebSocket upgrade handshakes use HTTP `GET`. */
  protected override httpMethodNames: string[] = ["get"];

  /**
   * When `true`, anonymous requests (where `RequestContext` has neither `user`
   * nor `userInstance`) are rejected with HTTP `401 Unauthorized` before
   * upgrading.
   */
  loginRequired: boolean = false;

  /**
   * Optional list of supported WebSocket subprotocols.
   *
   * When set, the first protocol requested by the client in
   * `Sec-WebSocket-Protocol` that appears in this list is negotiated.
   */
  protocols?: string[];

  /**
   * Optional idle timeout in seconds passed to `Deno.upgradeWebSocket()`.
   */
  idleTimeout?: number;

  /**
   * The active server-side `WebSocket` once upgraded, or `null` prior to
   * upgrade.
   */
  protected socket: WebSocket | null = null;

  /**
   * The unified {@link RequestContext} for the current request.
   */
  get requestContext(): RequestContext {
    return getRequestContext(this.request);
  }

  /**
   * The authenticated user payload from {@link RequestContext.user}, if any.
   */
  get user(): RequestContextUser | undefined {
    return this.requestContext.user;
  }

  /**
   * The full ORM user model instance from {@link RequestContext.userInstance},
   * if populated by `AuthenticationMiddleware`.
   */
  get userInstance(): unknown {
    return this.requestContext.userInstance;
  }

  // ===========================================================================
  // Authentication & Permission Hooks
  // ===========================================================================

  /**
   * Authentication hook run before `loginRequired` and `hasPermission()`.
   *
   * Override this to authenticate WebSocket connections from custom sources
   * (such as a `?token=` query parameter, since browsers cannot send custom
   * `Authorization` headers in `new WebSocket(url)`) and attach the resolved
   * user via `setRequestContext(request, { user })`.
   *
   * - Return `false` to reject with `401 Unauthorized`.
   * - Return a `Response` to short-circuit with a custom response.
   * - Return `true` or `void` to continue.
   */
  protected authenticate(
    _request: Request,
    _params: Record<string, string>,
  ): Promise<boolean | Response | void> | boolean | Response | void {
    return true;
  }

  /**
   * Authorization hook run after authentication and `loginRequired`, before
   * upgrading the WebSocket connection.
   *
   * - Return `false` to reject with `403 Forbidden`.
   * - Return a `Response` to short-circuit with a custom response.
   * - Return `true` to allow the upgrade.
   */
  protected hasPermission(
    _request: Request,
    _params: Record<string, string>,
    _context: RequestContext,
  ): Promise<boolean | Response> | boolean | Response {
    return true;
  }

  /**
   * Build the HTTP `401 Unauthorized` response returned when authentication
   * fails or `loginRequired` is not satisfied.
   */
  protected handleUnauthorized(_request: Request): Response {
    return new Response("Unauthorized", {
      status: 401,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  /**
   * Build the HTTP `403 Forbidden` response returned when
   * {@link hasPermission} returns `false`.
   */
  protected handleForbidden(_request: Request): Response {
    return new Response("Forbidden", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  /**
   * Build the HTTP `501 Not Implemented` response returned on runtimes that do
   * not provide `Deno.upgradeWebSocket()`.
   */
  protected handleUnsupportedRuntime(_request: Request): Response {
    return new Response("WebSockets are not supported in this runtime.", {
      status: 501,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  /**
   * Build the HTTP `426 Upgrade Required` response returned when a `GET`
   * request does not carry an `Upgrade: websocket` header.
   */
  protected handleNonUpgrade(
    _request: Request,
    _params: Record<string, string>,
  ): Response {
    return new Response("Upgrade Required", {
      status: 426,
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Content-Type": "text/plain; charset=utf-8",
      },
    });
  }

  // ===========================================================================
  // Runtime Upgrade & Subprotocol Negotiation
  // ===========================================================================

  /**
   * Select a subprotocol from the client's `Sec-WebSocket-Protocol` list.
   *
   * By default, returns the first requested protocol included in
   * {@link protocols}, or `undefined` if none match.
   */
  protected selectProtocol(requestedProtocols: string[]): string | undefined {
    if (!this.protocols || this.protocols.length === 0) {
      return undefined;
    }
    for (const candidate of requestedProtocols) {
      if (this.protocols.includes(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }

  /**
   * Build options passed to `Deno.upgradeWebSocket(request, options)`.
   */
  protected getUpgradeOptions(request: Request): WebSocketUpgradeOptions {
    const options: WebSocketUpgradeOptions = {};
    const requested = _parseRequestedProtocols(request);
    const negotiated = this.selectProtocol(requested);
    if (negotiated !== undefined) {
      options.protocol = negotiated;
    }
    if (this.idleTimeout !== undefined) {
      options.idleTimeout = this.idleTimeout;
    }
    return options;
  }

  /**
   * Check whether the current runtime supports `Deno.upgradeWebSocket()`.
   */
  protected isWebSocketSupported(): boolean {
    const denoGlobal = (
      globalThis as { Deno?: { upgradeWebSocket?: unknown } }
    ).Deno;
    return Boolean(
      denoGlobal && typeof denoGlobal.upgradeWebSocket === "function",
    );
  }

  /**
   * Perform the underlying WebSocket upgrade using `Deno.upgradeWebSocket()`.
   *
   * Returns `null` if the current runtime does not support WebSocket upgrades.
   * Can be overridden in tests or custom adapters.
   */
  protected upgradeWebSocket(
    request: Request,
    options?: WebSocketUpgradeOptions,
  ): WebSocketUpgradeResult | null {
    const denoGlobal = (
      globalThis as { Deno?: { upgradeWebSocket?: UpgradeWebSocketFn } }
    ).Deno;
    if (!denoGlobal || typeof denoGlobal.upgradeWebSocket !== "function") {
      return null;
    }
    const hasOptions = options !== undefined &&
      (options.protocol !== undefined || options.idleTimeout !== undefined);
    return hasOptions
      ? denoGlobal.upgradeWebSocket(request, options)
      : denoGlobal.upgradeWebSocket(request);
  }

  // ===========================================================================
  // Lifecycle Hooks
  // ===========================================================================

  /**
   * Called when the WebSocket connection opens (`"open"` event).
   */
  onConnect(
    _socket: WebSocket,
    _context: WebSocketContext,
  ): void | Promise<void> {}

  /**
   * Called when a text or binary message arrives (`"message"` event).
   */
  onMessage(
    _socket: WebSocket,
    _data: string | ArrayBuffer | Blob,
    _context: WebSocketContext,
    _event: MessageEvent,
  ): void | Promise<void> {}

  /**
   * Called when the WebSocket connection closes (`"close"` event).
   */
  onClose(
    _socket: WebSocket,
    _event: CloseEvent,
    _context: WebSocketContext,
  ): void | Promise<void> {}

  /**
   * Called when a WebSocket error occurs (`"error"` event) or when an
   * uncaught exception is thrown inside `onConnect` / `onMessage`.
   */
  onError(
    _socket: WebSocket,
    _event: Event | ErrorEvent,
    _context: WebSocketContext,
  ): void | Promise<void> {}

  // ===========================================================================
  // HTTP Handler
  // ===========================================================================

  /**
   * Handle the incoming `GET` WebSocket upgrade request.
   *
   * Runs authentication and permission checks, verifies runtime support and
   * upgrade headers, performs `Deno.upgradeWebSocket()`, binds lifecycle
   * listeners, and returns the `101 Switching Protocols` response.
   */
  async get(
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> {
    // 1. Custom authentication hook
    const authResult = await this.authenticate(request, params);
    if (authResult instanceof Response) {
      return authResult;
    }
    if (authResult === false) {
      return this.handleUnauthorized(request);
    }

    // 2. Refresh RequestContext after authenticate() may have populated it
    const requestContext = getRequestContext(request);

    // 3. Enforce loginRequired
    if (
      this.loginRequired &&
      requestContext.user === undefined &&
      requestContext.userInstance === undefined
    ) {
      return this.handleUnauthorized(request);
    }

    // 4. Permission check hook
    const permResult = await this.hasPermission(
      request,
      params,
      requestContext,
    );
    if (permResult instanceof Response) {
      return permResult;
    }
    if (permResult === false) {
      return this.handleForbidden(request);
    }

    // 5. Runtime capability check -> graceful 501 fallback
    if (!this.isWebSocketSupported()) {
      return this.handleUnsupportedRuntime(request);
    }

    // 6. Validate Upgrade header
    const upgradeHeader = request.headers.get("upgrade");
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
      return this.handleNonUpgrade(request, params);
    }

    // 7. Upgrade connection via Deno.upgradeWebSocket()
    const upgradeOptions = this.getUpgradeOptions(request);
    let upgradeResult: WebSocketUpgradeResult | null;
    try {
      upgradeResult = this.upgradeWebSocket(request, upgradeOptions);
    } catch (error) {
      if (error instanceof TypeError) {
        return new Response(error.message, {
          status: 400,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      throw error;
    }

    if (!upgradeResult) {
      return this.handleUnsupportedRuntime(request);
    }

    const { socket, response } = upgradeResult;
    this.socket = socket;

    const wsContext: WebSocketContext = {
      request,
      params,
      requestContext,
      protocol: upgradeOptions.protocol,
    };

    this._attachLifecycleListeners(socket, wsContext);

    return response;
  }

  /**
   * Bind WebSocket events to class lifecycle hooks with safe async error
   * handling so unhandled hook exceptions never crash the server.
   */
  private _attachLifecycleListeners(
    socket: WebSocket,
    context: WebSocketContext,
  ): void {
    const dispatchError = (event: Event | ErrorEvent): void => {
      try {
        Promise.resolve(this.onError(socket, event, context)).catch((err) => {
          console.error(`[${this.constructor.name}] onError failed:`, err);
        });
      } catch (err) {
        console.error(`[${this.constructor.name}] onError failed:`, err);
      }
    };

    socket.addEventListener("open", () => {
      try {
        Promise.resolve(this.onConnect(socket, context)).catch((err) => {
          dispatchError(_toErrorEvent(err));
        });
      } catch (err) {
        dispatchError(_toErrorEvent(err));
      }
    });

    socket.addEventListener("message", (event: MessageEvent) => {
      try {
        Promise.resolve(
          this.onMessage(
            socket,
            event.data as string | ArrayBuffer | Blob,
            context,
            event,
          ),
        ).catch((err) => {
          dispatchError(_toErrorEvent(err));
        });
      } catch (err) {
        dispatchError(_toErrorEvent(err));
      }
    });

    socket.addEventListener("close", (event: CloseEvent) => {
      try {
        Promise.resolve(this.onClose(socket, event, context)).catch((err) => {
          console.error(`[${this.constructor.name}] onClose failed:`, err);
        });
      } catch (err) {
        console.error(`[${this.constructor.name}] onClose failed:`, err);
      }
    });

    socket.addEventListener("error", (event: Event) => {
      dispatchError(event);
    });
  }
}
