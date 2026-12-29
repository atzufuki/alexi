/**
 * Live-Reload SSE Hub & Dev-Only HTML Injection Middleware
 *
 * Provides the built-in `/hmr` Server-Sent Events hub and the dev-only
 * `liveReloadMiddleware()` used by `RunServerCommand` when auto-reload is
 * active.
 *
 * Built purely on Web Standard APIs and `@alexi/core/http`'s
 * {@link sseResponse} — zero FFI/npm dependencies, zero top-level `await`.
 *
 * @module @alexi/core/management/live_reload
 */

import { sseResponse } from "../http/mod.ts";
import type { EventStreamController } from "../http/mod.ts";
import { BaseMiddleware } from "../middleware/mod.ts";
import type { MiddlewareClass, NextFunction } from "../middleware/mod.ts";

// =============================================================================
// Constants
// =============================================================================

/** Default SSE endpoint path mounted by `runserver` when reload is enabled. */
export const DEFAULT_LIVE_RELOAD_ENDPOINT = "/hmr";

/** Default SSE keep-alive heartbeat interval in milliseconds. */
const DEFAULT_KEEP_ALIVE_MS = 15_000;

/** Default EventSource reconnect delay emitted on connect (milliseconds). */
const DEFAULT_RETRY_MS = 500;

/** Marker attribute used to avoid double-injecting the live-reload script. */
const SCRIPT_MARKER = "data-alexi-live-reload";

// =============================================================================
// Types
// =============================================================================

/**
 * Configuration options for {@link LiveReloadHub}.
 *
 * @category Management
 */
export interface LiveReloadHubOptions {
  /**
   * Stable identifier for the current server process boot.
   *
   * Sent in the initial `connected` SSE event so browsers can detect when the
   * backend child process restarted with a new `bootId` and reload
   * automatically. Defaults to `crypto.randomUUID()`.
   */
  bootId?: string;

  /**
   * Keep-alive heartbeat interval in milliseconds, or `false` to disable.
   * @default 15000
   */
  keepAliveMs?: number | false;

  /**
   * Initial `retry: <ms>` directive sent to EventSource clients so reconnects
   * after a backend restart happen promptly.
   * @default 500
   */
  retryMs?: number;
}

/**
 * Configuration options for {@link liveReloadMiddleware}.
 *
 * @category Management
 */
export interface LiveReloadMiddlewareOptions {
  /**
   * Whether script injection is active. When `false`, the middleware is a
   * pass-through no-op.
   * @default true
   */
  enabled?: boolean;

  /**
   * Path of the SSE live-reload endpoint.
   * @default "/hmr"
   */
  endpoint?: string;
}

// =============================================================================
// LiveReloadHub
// =============================================================================

/**
 * Coordinates connected `/hmr` Server-Sent Events clients for `runserver`.
 *
 * - Emits `event: connected` with `{"bootId":"..."}` whenever a client
 *   connects so open tabs detect backend restarts across reconnects.
 * - Broadcasts `data: reload\n\n` to all connected clients when templates,
 *   stylesheets, or `@alexi/bundler` assets rebuild.
 * - Uses `@alexi/core/http`'s {@link sseResponse} for automatic keep-alive
 *   heartbeats and disconnect cleanup.
 *
 * @category Management
 */
export class LiveReloadHub {
  /** Unique identifier for this server process boot. */
  readonly bootId: string;

  private readonly clients = new Set<EventStreamController>();
  private readonly keepAliveMs: number | false;
  private readonly retryMs: number;

  /**
   * Create a new live-reload hub.
   *
   * @param options - Optional boot ID, heartbeat interval, and retry delay.
   */
  constructor(options: LiveReloadHubOptions = {}) {
    this.bootId = options.bootId ?? crypto.randomUUID();
    this.keepAliveMs = options.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;
    this.retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  }

  /**
   * Number of currently connected SSE clients.
   */
  get clientCount(): number {
    return this.clients.size;
  }

  /**
   * Create an SSE `Response` for an incoming `/hmr` request.
   *
   * @param request - Incoming HTTP request (its `signal` is linked for
   *   disconnect cleanup when provided).
   * @returns An `EventStreamResponse` streaming live-reload events.
   */
  createResponse(request?: Request): Response {
    return sseResponse(
      (controller) => {
        this.clients.add(controller);
        controller.send({
          event: "connected",
          data: { bootId: this.bootId },
        });
        return () => {
          this.clients.delete(controller);
        };
      },
      {
        request,
        keepAliveMs: this.keepAliveMs,
        retry: this.retryMs,
      },
    );
  }

  /**
   * Broadcast a `data: reload\n\n` event to every connected client.
   *
   * Stale or closed clients are removed automatically.
   *
   * @returns Number of clients that accepted the reload event.
   */
  broadcastReload(): number {
    let delivered = 0;
    for (const client of Array.from(this.clients)) {
      if (client.closed) {
        this.clients.delete(client);
        continue;
      }
      const ok = client.send("reload");
      if (ok) {
        delivered++;
      } else {
        this.clients.delete(client);
      }
    }
    return delivered;
  }

  /**
   * Close all connected SSE streams cleanly (e.g. during server shutdown).
   */
  closeAll(): void {
    for (const client of Array.from(this.clients)) {
      try {
        client.close();
      } catch {
        // Ignore already-closed stream errors.
      }
    }
    this.clients.clear();
  }
}

// =============================================================================
// Client Script Builder & HTML Injector
// =============================================================================

/**
 * Build the minimal inline `<script>` snippet injected into HTML responses
 * during development when `DEBUG = true` and `--no-reload` is not set.
 *
 * The script:
 * - Connects to `EventSource(endpoint)` (default `"/hmr"`).
 * - Reloads on `"reload"` messages (bundle rebuilds, `.html`/`.css` edits).
 * - Tracks `bootId` across automatic `EventSource` reconnects so backend
 *   process restarts also trigger an automatic page refresh.
 * - Calls `registration.update()` before reloading when a Service Worker is
 *   currently controlling the page so updated SW bundles activate cleanly.
 *
 * @param endpoint - SSE endpoint path (default `"/hmr"`).
 * @returns Inline `<script>` HTML snippet.
 */
export function buildLiveReloadScript(
  endpoint: string = DEFAULT_LIVE_RELOAD_ENDPOINT,
): string {
  const endpointJson = JSON.stringify(endpoint);
  return (
    `<script ${SCRIPT_MARKER}>` +
    `(function(){` +
    `var bootId=null,reloading=false;` +
    `function triggerReload(){` +
    `if(reloading)return;reloading=true;` +
    `if("serviceWorker"in navigator&&navigator.serviceWorker.controller){` +
    `navigator.serviceWorker.getRegistration().then(function(reg){` +
    `return reg?reg.update():undefined;` +
    `}).catch(function(){}).finally(function(){window.location.reload();});` +
    `}else{window.location.reload();}` +
    `}` +
    `var es=new EventSource(${endpointJson});` +
    `es.addEventListener("connected",function(e){` +
    `try{var d=JSON.parse(e.data);` +
    `if(bootId&&d&&d.bootId&&d.bootId!==bootId){triggerReload();return;}` +
    `if(d&&d.bootId){bootId=d.bootId;}` +
    `}catch(_){}` +
    `});` +
    `es.addEventListener("message",function(e){` +
    `if(e.data==="reload"){triggerReload();}` +
    `});` +
    `es.addEventListener("reload",function(){triggerReload();});` +
    `})();` +
    `</script>`
  );
}

/**
 * Inject the live-reload `<script>` immediately before the closing `</body>`
 * tag of an HTML document.
 *
 * Returns `html` unchanged if no `</body>` tag is found or if the script has
 * already been injected.
 *
 * @param html - HTML document string.
 * @param endpoint - SSE endpoint path (default `"/hmr"`).
 * @returns Potentially modified HTML string.
 */
export function injectLiveReloadScript(
  html: string,
  endpoint: string = DEFAULT_LIVE_RELOAD_ENDPOINT,
): string {
  if (html.includes(SCRIPT_MARKER)) {
    return html;
  }

  const bodyCloseRegex = /<\/body\s*>/gi;
  let lastMatchIndex = -1;
  let match: RegExpExecArray | null;
  while ((match = bodyCloseRegex.exec(html)) !== null) {
    lastMatchIndex = match.index;
  }

  if (lastMatchIndex === -1) {
    return html;
  }

  const script = buildLiveReloadScript(endpoint);
  return `${html.slice(0, lastMatchIndex)}${script}${
    html.slice(lastMatchIndex)
  }`;
}

// =============================================================================
// Dev-Only Live-Reload Middleware
// =============================================================================

/**
 * Check whether an HTTP status code is eligible for HTML live-reload script
 * injection.
 *
 * Eligible: `200`–`599` excluding `204`, `205`, and all `3xx` (`300`–`399`).
 * Ineligible: `1xx` (including `101` WebSocket upgrades), `204`, `205`, `3xx`.
 */
function _isInjectableStatus(status: number): boolean {
  if (status < 200 || status > 599) return false;
  if (status === 204 || status === 205) return false;
  if (status >= 300 && status < 400) return false;
  return true;
}

/**
 * Check whether a `Content-Type` header represents an HTML document
 * (`text/html`, ignoring parameters such as `; charset=utf-8`).
 */
function _isHtmlContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  return mediaType === "text/html";
}

/**
 * Create a dev-only middleware class that injects the live-reload client
 * `<script>` before `</body>` on full `text/html` responses.
 *
 * Strictly skips:
 * - Responses when `options.enabled === false`
 * - `HEAD` and `OPTIONS` requests
 * - HTMX partial requests carrying `HX-Request: true`
 * - Non-injectable statuses (`101`, `204`, `205`, `3xx`, etc.)
 * - Non-`text/html` responses (`text/event-stream`, `application/json`,
 *   binary assets, etc.) without consuming their body streams
 * - Compressed (`Content-Encoding`) or downloadable (`Content-Disposition:
 *   attachment`) responses
 *
 * @param options - Configuration options (`enabled`, `endpoint`).
 * @returns A {@link MiddlewareClass} ready to prepend in `runserver`.
 *
 * @category Management
 */
export function liveReloadMiddleware(
  options: LiveReloadMiddlewareOptions = {},
): MiddlewareClass {
  const enabled = options.enabled ?? true;
  const endpoint = options.endpoint ?? DEFAULT_LIVE_RELOAD_ENDPOINT;

  return class LiveReloadMiddleware extends BaseMiddleware {
    constructor(getResponse: NextFunction) {
      super(getResponse);
    }

    override async call(request: Request): Promise<Response> {
      if (!enabled) {
        return await this.getResponse(request);
      }

      const method = request.method.toUpperCase();
      if (method === "HEAD" || method === "OPTIONS") {
        return await this.getResponse(request);
      }

      if (request.headers.get("HX-Request")?.toLowerCase() === "true") {
        return await this.getResponse(request);
      }

      const response = await this.getResponse(request);

      if (!_isInjectableStatus(response.status)) {
        return response;
      }

      if (!_isHtmlContentType(response.headers.get("Content-Type"))) {
        return response;
      }

      const encoding = response.headers.get("Content-Encoding");
      if (encoding && encoding.trim().toLowerCase() !== "identity") {
        return response;
      }

      const disposition = response.headers.get("Content-Disposition");
      if (
        disposition && disposition.trim().toLowerCase().startsWith("attachment")
      ) {
        return response;
      }

      if (response.body === null) {
        return response;
      }

      const html = await response.text();
      const injected = injectLiveReloadScript(html, endpoint);

      const headers = new Headers(response.headers);
      headers.delete("Content-Length");

      return new Response(injected, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
  };
}
