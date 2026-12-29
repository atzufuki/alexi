/**
 * Application class for Alexi Core
 *
 * Combines URL routing with middleware to create an HTTP application.
 * This is the core request handler, similar to Django's WSGIHandler.
 *
 * Key Django runtime guarantees:
 * - Every `BaseMiddleware` subclass is instantiated **once** at startup
 *   (not per request); constructors throwing `MiddlewareNotUsed` are skipped.
 * - `processView(request, view, params)` hooks run in forward middleware order
 *   before view execution.
 * - `processException(request, error)` hooks run in reverse middleware order
 *   when a view throws.
 * - Modified `Request` objects passed to `this.getResponse(modifiedReq)` or
 *   `next(modifiedReq)` propagate through all downstream layers and into views.
 * - Supports custom `handler404` and `handler500` views, with automatic
 *   HTML / JSON content negotiation on default error responses.
 *
 * Isomorphic: works in both server (Deno) and browser (Service Worker)
 * contexts. The serve() method is only available when Deno.serve exists.
 *
 * @module @alexi/core/application
 */

import { resolve, setUrlConf } from "./urls/mod.ts";
import type { URLPattern } from "./urls/mod.ts";
import { defaultUrlconf } from "./default_urlconf.ts";
import { BaseMiddleware, HttpError } from "./middleware/mod.ts";
import type {
  Middleware,
  MiddlewareClass,
  NextFunction,
} from "./middleware/mod.ts";
import {
  BadRequest,
  DisallowedHost,
  Http404,
  MiddlewareNotUsed,
  PermissionDenied,
  SuspiciousOperation,
} from "./exceptions/mod.ts";

export { BaseMiddleware } from "./middleware/mod.ts";
export type {
  Middleware,
  MiddlewareClass,
  NextFunction,
} from "./middleware/mod.ts";
export type { URLPattern, View } from "./urls/mod.ts";

// ============================================================================
// Helpers
// ============================================================================

/**
 * Returns true if `m` is a class-based middleware constructor (i.e. a subclass
 * of {@link BaseMiddleware}), as opposed to a legacy function middleware.
 */
function _isMiddlewareClass(
  m: MiddlewareClass | Middleware,
): m is MiddlewareClass {
  return typeof m === "function" && m.prototype instanceof BaseMiddleware;
}

/**
 * Determine whether the incoming request prefers an HTML response over JSON
 * based on its `Accept` header.
 *
 * Requests without an `Accept` header (e.g. programmatic `fetch()` API calls)
 * default to JSON.
 */
function _prefersHtml(request: Request): boolean {
  const accept = request.headers.get("Accept") ?? "";
  if (!accept) return false;
  const htmlIdx = accept.indexOf("text/html");
  if (htmlIdx === -1) return false;
  const jsonIdx = accept.indexOf("application/json");
  return jsonIdx === -1 || htmlIdx < jsonIdx;
}

/**
 * Escape HTML special characters for safe default error pages.
 */
function _escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ============================================================================
// Types
// ============================================================================

/**
 * Custom error handler signature (mirrors Django's `handler404` / `handler500`).
 */
export type ErrorHandler = (
  request: Request,
  exception?: unknown,
) => Promise<Response> | Response;

/**
 * Configuration options for the Application
 */
export interface ApplicationOptions {
  /**
   * URL patterns to use for routing
   */
  urls: URLPattern[];

  /**
   * Middleware stack to apply to all requests.
   *
   * Accepts class-based middleware (preferred) or legacy function middleware
   * for backwards compatibility. Class-based middleware is instantiated once
   * at startup and executed in order (first to last).
   */
  middleware?: Array<MiddlewareClass | Middleware>;

  /**
   * Enable debug mode.
   * When true, default error responses include diagnostic details.
   */
  debug?: boolean;

  /**
   * Custom 404 Not Found handler (mirrors Django's `handler404`).
   */
  handler404?: ErrorHandler;

  /**
   * Custom 500 Internal Server Error handler (mirrors Django's `handler500`).
   */
  handler500?: ErrorHandler;
}

/**
 * Options for starting the HTTP server
 */
export interface ServeOptions {
  /** Port to listen on @default 8000 */
  port?: number;
  /** Hostname to bind to @default "0.0.0.0" */
  hostname?: string;
  /** Callback when server starts listening */
  onListen?: (addr: { hostname: string; port: number }) => void;
  /** AbortSignal to stop the server */
  signal?: AbortSignal;
}

/**
 * HTTP request handler compatible with Deno.serve()
 */
export type Handler = (request: Request) => Promise<Response> | Response;

// ============================================================================
// Application Class
// ============================================================================

/**
 * HTTP Application that combines URL routing with a startup-compiled
 * Django-style middleware chain.
 *
 * Isomorphic — works identically in Deno server and Service Worker contexts.
 */
export class Application {
  private readonly urls: URLPattern[];
  private readonly middleware: Array<MiddlewareClass | Middleware>;
  private readonly debug: boolean;
  private readonly customHandler404?: ErrorHandler;
  private readonly customHandler500?: ErrorHandler;

  /** Compiled request chain built once at startup (and rebuilt on `use()`). */
  private _compiledHandler!: (request: Request) => Promise<Response>;
  /** Instantiated class middleware implementing `processView` (forward order). */
  private _viewMiddleware: BaseMiddleware[] = [];
  /** Instantiated class middleware implementing `processException` (reverse order). */
  private _exceptionMiddleware: BaseMiddleware[] = [];
  /** All instantiated class-based middleware in execution order (index 0 → N-1). */
  private _middlewareInstances: BaseMiddleware[] = [];

  /**
   * Create a new Application instance.
   *
   * Instantiates all class-based middleware **once** and registers the URL
   * patterns as the active `ROOT_URLCONF` for `reverse()` and
   * `CommonMiddleware`.
   *
   * @param options - Application configuration options
   */
  constructor(options: ApplicationOptions) {
    this.urls = options.urls;
    this.middleware = [...(options.middleware ?? [])];
    this.debug = options.debug ?? false;
    this.customHandler404 = options.handler404;
    this.customHandler500 = options.handler500;

    // Register active URL patterns so reverse() and CommonMiddleware can find them
    setUrlConf(this.urls);

    // Build middleware chain ONCE at startup (Django contract)
    this._compileMiddlewareChain();
  }

  // ==========================================================================
  // Startup Middleware Compilation (instantiated once)
  // ==========================================================================

  /**
   * Compile the middleware chain once at startup.
   *
   * - Each `BaseMiddleware` subclass is instantiated once with `getResponse`.
   * - If a constructor throws `MiddlewareNotUsed`, that middleware is skipped.
   * - `processView` hooks are collected in forward order (index 0 → N-1).
   * - `processException` hooks are collected in reverse order (index N-1 → 0).
   * - Passing a modified `Request` to `this.getResponse(req)` or `next(req)`
   *   propagates it to all downstream middleware and the dispatched view.
   */
  private _compileMiddlewareChain(): void {
    const viewMiddleware: BaseMiddleware[] = [];
    const exceptionMiddleware: BaseMiddleware[] = [];
    const middlewareInstances: BaseMiddleware[] = [];

    // Innermost layer: URL resolution + processView + view + processException
    let current: (request: Request) => Promise<Response> = (req: Request) =>
      this.dispatch(req);

    // Wrap middleware from innermost to outermost so index 0 runs first
    for (let i = this.middleware.length - 1; i >= 0; i--) {
      const entry = this.middleware[i];
      const nextLayer = current;

      if (_isMiddlewareClass(entry)) {
        const getResponse: NextFunction = (req?: Request) => {
          if (!req) {
            throw new Error(
              "Middleware must pass a Request to this.getResponse(request).",
            );
          }
          return nextLayer(req);
        };

        let instance: BaseMiddleware;
        try {
          instance = new entry(getResponse);
        } catch (error) {
          if (error instanceof MiddlewareNotUsed) {
            continue;
          }
          throw error;
        }

        middlewareInstances.unshift(instance);

        if (typeof instance.processView === "function") {
          viewMiddleware.unshift(instance);
        }
        if (typeof instance.processException === "function") {
          exceptionMiddleware.push(instance);
        }

        current = (req: Request) => instance.call(req);
      } else {
        const fn = entry as Middleware;
        current = (req: Request) =>
          fn(req, (modifiedReq?: Request) => nextLayer(modifiedReq ?? req));
      }
    }

    this._middlewareInstances = middlewareInstances;
    this._viewMiddleware = viewMiddleware;
    this._exceptionMiddleware = exceptionMiddleware;
    this._compiledHandler = current;
  }

  // ==========================================================================
  // Deno Deploy / Deno.serve() compatibility
  // ==========================================================================

  /**
   * Deno Deploy default export compatibility.
   */
  fetch: Handler = async (request: Request): Promise<Response> => {
    return await this.handler(request);
  };

  // ==========================================================================
  // Request Handling
  // ==========================================================================

  /**
   * HTTP request handler compatible with Deno.serve() and Service Workers.
   */
  handler: Handler = async (request: Request): Promise<Response> => {
    try {
      return await this._compiledHandler(request);
    } catch (error) {
      return await this.handleError(error, request);
    }
  };

  /**
   * Dispatch a request to the matched view, invoking `processView` hooks
   * beforehand and `processException` hooks on view exceptions.
   */
  private async dispatch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Resolve URL to a view
    const result = resolve(pathname, this.urls);

    if (!result) {
      // Mirror Django's django.views.debug.default_urlconf:
      // when DEBUG is enabled and no root route is configured, serve the
      // built-in welcome page on GET / and HEAD /.
      if (
        this.debug &&
        pathname === "/" &&
        (request.method === "GET" || request.method === "HEAD")
      ) {
        return defaultUrlconf(request);
      }
      return await this.handleNotFound(request);
    }

    // 1. Run processView hooks in forward middleware order
    for (const mw of this._viewMiddleware) {
      const shortCircuit = await mw.processView!(
        request,
        result.view,
        result.params,
      );
      if (shortCircuit !== null && shortCircuit !== undefined) {
        return shortCircuit;
      }
    }

    // 2. Call the view, delegating exceptions to processException hooks in reverse order
    try {
      return await result.view(request, result.params);
    } catch (error) {
      for (const mw of this._exceptionMiddleware) {
        const handled = await mw.processException!(request, error);
        if (handled !== null && handled !== undefined) {
          return handled;
        }
      }

      if (error instanceof Http404) {
        return await this.handleNotFound(request, error);
      }

      throw error;
    }
  }

  // ==========================================================================
  // Error Handling (handler404 / handler500 + HTML/JSON content negotiation)
  // ==========================================================================

  /**
   * Handle unhandled errors during request processing.
   */
  private async handleError(
    error: unknown,
    request: Request,
  ): Promise<Response> {
    // Http404 raised anywhere delegates to handler404
    if (error instanceof Http404) {
      return await this.handleNotFound(request, error);
    }

    // SuspiciousOperation / DisallowedHost / BadRequest → 400
    if (
      error instanceof DisallowedHost ||
      error instanceof SuspiciousOperation ||
      error instanceof BadRequest
    ) {
      return this._renderStatusResponse(
        request,
        400,
        "Bad Request",
        this.debug && error instanceof Error ? error.message : undefined,
      );
    }

    // PermissionDenied → 403
    if (error instanceof PermissionDenied) {
      return this._renderStatusResponse(
        request,
        403,
        "Forbidden",
        this.debug ? error.message : undefined,
      );
    }

    console.error(
      `[ERROR] ${request.method} ${request.url}:`,
      error,
    );

    // Handle HttpError instances with their explicit status codes
    if (error instanceof HttpError) {
      if (_prefersHtml(request)) {
        const detail = this.debug && error.stack
          ? `<pre>${_escapeHtml(error.stack)}</pre>`
          : "";
        return new Response(
          `<!DOCTYPE html><html><head><title>${error.status} ${
            _escapeHtml(error.message)
          }</title></head>` +
            `<body><h1>${error.status} ${
              _escapeHtml(error.message)
            }</h1>${detail}</body></html>`,
          {
            status: error.status,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        );
      }

      const body: Record<string, unknown> = {
        error: error.message,
      };

      if (error.details) {
        body.details = error.details;
      }

      if (this.debug && error.stack) {
        body.stack = error.stack;
      }

      return Response.json(body, { status: error.status });
    }

    // Custom handler500 (Django-style)
    if (this.customHandler500) {
      return await this.customHandler500(request, error);
    }

    if (_prefersHtml(request)) {
      const detail = this.debug
        ? `<p>${
          _escapeHtml(error instanceof Error ? error.message : String(error))
        }</p>` +
          (error instanceof Error && error.stack
            ? `<pre>${_escapeHtml(error.stack)}</pre>`
            : "")
        : "";
      return new Response(
        `<!DOCTYPE html><html><head><title>500 Internal Server Error</title></head>` +
          `<body><h1>500 Internal Server Error</h1>${detail}</body></html>`,
        {
          status: 500,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        },
      );
    }

    if (this.debug) {
      return Response.json(
        {
          error: "Internal Server Error",
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        },
        { status: 500 },
      );
    }

    return Response.json(
      { error: "Internal Server Error" },
      { status: 500 },
    );
  }

  /**
   * Handle 404 Not Found via custom `handler404` or default HTML/JSON response.
   */
  private async handleNotFound(
    request: Request,
    exception?: unknown,
  ): Promise<Response> {
    if (this.customHandler404) {
      return await this.customHandler404(request, exception);
    }

    const url = new URL(request.url);
    const detail = exception instanceof Error && exception.message
      ? exception.message
      : undefined;

    if (_prefersHtml(request)) {
      const debugInfo = this.debug
        ? `<p>${_escapeHtml(request.method)} ${_escapeHtml(url.pathname)}</p>` +
          (detail ? `<p>${_escapeHtml(detail)}</p>` : "")
        : "";
      return new Response(
        `<!DOCTYPE html><html><head><title>404 Not Found</title></head>` +
          `<body><h1>404 Not Found</h1>${debugInfo}</body></html>`,
        {
          status: 404,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        },
      );
    }

    if (this.debug) {
      return Response.json(
        {
          error: "Not Found",
          path: url.pathname,
          method: request.method,
          ...(detail ? { detail } : {}),
        },
        { status: 404 },
      );
    }

    return Response.json(
      { error: "Not Found" },
      { status: 404 },
    );
  }

  private _renderStatusResponse(
    request: Request,
    status: number,
    title: string,
    detail?: string,
  ): Response {
    if (_prefersHtml(request)) {
      const extra = detail ? `<p>${_escapeHtml(detail)}</p>` : "";
      return new Response(
        `<!DOCTYPE html><html><head><title>${status} ${
          _escapeHtml(title)
        }</title></head>` +
          `<body><h1>${status} ${
            _escapeHtml(title)
          }</h1>${extra}</body></html>`,
        {
          status,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        },
      );
    }
    return Response.json(
      detail ? { error: title, detail } : { error: title },
      { status },
    );
  }

  // ==========================================================================
  // Server Management
  // ==========================================================================

  /**
   * Start the HTTP server (Deno server context only).
   */
  async serve(options: ServeOptions = {}): Promise<void> {
    if (typeof Deno === "undefined" || typeof Deno.serve !== "function") {
      throw new Error(
        "Application.serve() is only available in Deno server context. " +
          "In a Service Worker, use app.handler directly.",
      );
    }

    const port = options.port ?? 8000;
    const hostname = options.hostname ?? "0.0.0.0";

    const onListenCallback = options.onListen ??
      ((addr: { hostname: string; port: number }) => {
        console.log(`Server running at http://${addr.hostname}:${addr.port}/`);
      });

    onListenCallback({ hostname, port });

    const server = Deno.serve({
      port,
      hostname,
      signal: options.signal,
    }, this.handler);

    await server.finished;
  }

  // ==========================================================================
  // Utility Methods
  // ==========================================================================

  /**
   * Add middleware to the application and recompile the startup middleware
   * chain.
   */
  use(middleware: MiddlewareClass | Middleware): this {
    this.middleware.push(middleware);
    this._compileMiddlewareChain();
    return this;
  }

  /** Get the URL patterns */
  get urlpatterns(): URLPattern[] {
    return this.urls;
  }

  /** Get the middleware stack */
  get middlewareStack(): Array<MiddlewareClass | Middleware> {
    return [...this.middleware];
  }

  /** Get instantiated class-based middleware instances in execution order */
  get middlewareInstances(): readonly BaseMiddleware[] {
    return this._middlewareInstances;
  }

  /** Check if debug mode is enabled */
  get isDebug(): boolean {
    return this.debug;
  }
}
