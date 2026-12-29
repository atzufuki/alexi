/**
 * Base APIView class for Alexi REST Framework.
 *
 * Mirrors Django REST Framework's `rest_framework.views.APIView` and serves as
 * the root of the DRF view hierarchy:
 * `APIView` → `GenericAPIView` → `GenericViewSet` → `ModelViewSet` / `ReadOnlyModelViewSet`
 * and `APIView` → `ViewSet`.
 *
 * @module @alexi/restframework/views/api_view
 */

import { BaseCache } from "@alexi/core/cache";
import type { View } from "@alexi/core/urls";
import type {
  AuthenticatedUser,
  AuthenticationClass,
  BaseAuthentication,
} from "../authentication/mod.ts";
import {
  type ExceptionHandler,
  exceptionHandler as defaultExceptionHandler,
  MethodNotAllowed,
  NotAcceptable,
  NotAuthenticated,
  PermissionDenied,
  Throttled,
} from "../exceptions.ts";
import {
  type BaseParser,
  DEFAULT_PARSER_CLASSES,
  extractMediaType,
  JSONParser,
  type ParserClass,
  selectParser,
} from "../parsers/mod.ts";
import type { BasePermission, PermissionClass } from "../permissions/mod.ts";
import {
  type BaseRenderer,
  JSONRenderer,
  type RenderContext,
  type RendererClass,
  renderResponse,
  selectRenderer,
} from "../renderers/mod.ts";
import {
  HTTP_200_OK,
  HTTP_500_INTERNAL_SERVER_ERROR,
  HTTP_501_NOT_IMPLEMENTED,
} from "../status.ts";
import type { BaseThrottle, ThrottleClass } from "../throttling/mod.ts";
import {
  applyVersioning,
  type BaseVersioning,
  type VersioningClass,
  type VersioningConfig,
} from "../versioning/mod.ts";
import { UnsupportedMediaType } from "../exceptions.ts";

// ============================================================================
// Types
// ============================================================================

/**
 * HTTP methods supported by `APIView` and `ViewSet`.
 */
export type HttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "OPTIONS"
  | "HEAD";

/**
 * Action types for ViewSet and APIView dispatch.
 */
export type ActionType =
  | "list"
  | "create"
  | "retrieve"
  | "update"
  | "partialUpdate"
  | "destroy"
  | string;

/**
 * Context passed to APIView handlers and ViewSet action methods.
 */
export interface ViewSetContext {
  /** The current HTTP request */
  request: Request;

  /** URL parameters (e.g., { id: "123" }) */
  params: Record<string, string>;

  /** The current action being performed (or lowercase HTTP method for APIView) */
  action: ActionType;

  /** The authenticated user (if any) */
  user?: {
    id: number | string;
    email?: string;
    isAdmin?: boolean;
    [key: string]: unknown;
  };

  /** The API version determined by the versioning class (if any) */
  version?: string | null;

  /** Allowed HTTP methods for the matched route */
  allowedMethods?: string[];

  /** Additional context data */
  [key: string]: unknown;
}

/** Alias for {@link ViewSetContext} when authoring standalone `APIView` classes. */
export type APIViewContext = ViewSetContext;

/**
 * Introspection metadata attached to view functions created by
 * {@link APIView.asView}, `ViewSetMixin.asView`, and router root views.
 */
export interface ViewMetadata {
  /** View or ViewSet constructor associated with this URL handler. */
  // deno-lint-ignore no-explicit-any
  viewClass?: new (...args: any[]) => APIView;
  /** HTTP method -> action mapping when created via `ViewSetMixin.asView(actions)`. */
  actions?: Partial<Record<HttpMethod, ActionType>>;
  /** Whether this handler is the router's API root view. */
  isApiRoot?: boolean;
  /** Whether this view should be excluded from OpenAPI schema generation. */
  excludeFromSchema?: boolean;
}

const VIEW_METADATA_KEY: unique symbol = Symbol(
  "alexi:restframework:viewMetadata",
);

/**
 * Attach introspection metadata to a URL-mountable {@link View} function.
 */
export function setViewMetadata(view: View, metadata: ViewMetadata): void {
  (view as View & { [VIEW_METADATA_KEY]?: ViewMetadata })[VIEW_METADATA_KEY] =
    metadata;
}

/**
 * Retrieve introspection metadata attached to a {@link View} function, if any.
 */
export function getViewMetadata(view: unknown): ViewMetadata | undefined {
  if (typeof view !== "function") {
    return undefined;
  }
  return (view as { [VIEW_METADATA_KEY]?: ViewMetadata })[VIEW_METADATA_KEY];
}

// ============================================================================
// APIView Class
// ============================================================================

/**
 * Base class for all class-based API views in Alexi REST Framework.
 *
 * Provides the full DRF request lifecycle:
 * 1. Content negotiation (`rendererClasses`)
 * 2. API versioning (`versioningClass`)
 * 3. Authentication (`authenticationClasses`)
 * 4. Permissions (`permissionClasses`)
 * 5. Throttling (`throttleClasses`)
 * 6. Request body parsing (`parserClasses`)
 * 7. Method dispatch (`get`, `post`, `put`, `patch`, `delete`, `head`, `options`)
 * 8. Centralized exception handling (`handleException` / `exceptionHandler`)
 *
 * @example
 * ```ts
 * import { APIView, IsAuthenticated, status } from "@alexi/restframework";
 * import type { APIViewContext } from "@alexi/restframework";
 *
 * class PingView extends APIView {
 *   override permissionClasses = [IsAuthenticated];
 *
 *   override async get(context: APIViewContext): Promise<Response> {
 *     return Response.json(
 *       { pong: true, user: context.user?.id },
 *       { status: status.HTTP_200_OK },
 *     );
 *   }
 * }
 *
 * // Mount in urls.ts:
 * // path("ping/", PingView.asView())
 * ```
 */
export class APIView {
  /**
   * Authentication classes to run before each request.
   */
  authenticationClasses?: AuthenticationClass[];

  /**
   * Permission classes to check before each request.
   */
  permissionClasses?: PermissionClass[];

  /**
   * Renderer classes for content negotiation.
   */
  rendererClasses?: RendererClass[];

  /**
   * Parser classes used to parse incoming request bodies.
   * Defaults to `[JSONParser, FormParser, MultiPartParser]`.
   */
  parserClasses?: ParserClass[];

  /**
   * Versioning class to use for this view.
   */
  versioningClass?: VersioningClass;

  /**
   * Configuration for the versioning class.
   */
  versioningConfig?: VersioningConfig;

  /**
   * Throttle classes to apply to this view.
   */
  throttleClasses?: ThrottleClass[];

  /**
   * Rate limits for each throttle scope.
   */
  throttleRates?: Record<string, string>;

  /**
   * Optional `@alexi/core/cache` backend instance or `CACHES` alias string
   * applied to throttle instances created by {@link getThrottles} (unless the
   * throttle class already sets its own `cache` or `cacheAlias`).
   */
  throttleCache?: BaseCache | string;

  /**
   * Custom exception handler override for this view.
   * Falls back to the default centralized {@link exceptionHandler}.
   */
  exceptionHandler?: ExceptionHandler;

  /**
   * HTTP methods recognized during dispatch.
   */
  httpMethodNames: readonly HttpMethod[] = [
    "GET",
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
    "HEAD",
    "OPTIONS",
  ];

  /** The current action or lowercase HTTP method name. */
  action?: ActionType;

  /** The current HTTP request. */
  request?: Request;

  /** Matched URL parameters. */
  params?: Record<string, string>;

  /** Active request context. */
  protected context: ViewSetContext = {} as ViewSetContext;

  // ==========================================================================
  // Initialization & Component Factories
  // ==========================================================================

  /**
   * Initialize the view instance for handling a request.
   */
  initialize(context: ViewSetContext): void {
    this.action = context.action;
    this.request = context.request;
    this.params = context.params;
    this.context = context;
  }

  /**
   * Return authenticator instances for the current request.
   */
  getAuthenticators(): BaseAuthentication[] {
    const classes = this.authenticationClasses;
    if (!classes) {
      return [];
    }
    return classes.map((cls) => new cls());
  }

  /**
   * Return permission instances for the current request.
   */
  getPermissions(): BasePermission[] {
    const classes = this.permissionClasses;
    if (!classes) {
      return [];
    }
    return classes.map((cls) => new cls());
  }

  /**
   * Return renderer instances for content negotiation.
   * Defaults to `[JSONRenderer]`.
   */
  getRenderers(): BaseRenderer[] {
    const classes = this.rendererClasses ?? [JSONRenderer];
    return classes.map((cls) => new cls());
  }

  /**
   * Return parser instances for parsing request bodies.
   * Defaults to `[JSONParser, FormParser, MultiPartParser]`.
   */
  getParsers(): BaseParser[] {
    const classes = this.parserClasses ?? DEFAULT_PARSER_CLASSES;
    return classes.map((cls) => new cls());
  }

  /**
   * Return the configured versioning instance, or `null` if versioning is disabled.
   */
  getVersioning(): BaseVersioning | null {
    const VersioningCls = this.versioningClass;
    if (!VersioningCls) {
      return null;
    }
    const versioning = new VersioningCls();
    const config = this.versioningConfig;
    if (config) {
      if (config.defaultVersion !== undefined) {
        versioning.defaultVersion = config.defaultVersion ?? null;
      }
      if (config.allowedVersions !== undefined) {
        versioning.allowedVersions = config.allowedVersions ?? null;
      }
      if (config.versionParam !== undefined) {
        const v = versioning as BaseVersioning & { versionParam?: string };
        if ("versionParam" in v) {
          v.versionParam = config.versionParam;
        }
      }
    }
    return versioning;
  }

  /**
   * Return throttle instances for the current request, applying configured
   * scope rates from `throttleRates`.
   */
  getThrottles(): BaseThrottle[] {
    const classes = this.throttleClasses;
    if (!classes) {
      return [];
    }
    const rates = this.throttleRates;
    const throttleCache = this.throttleCache;
    return classes.map((cls) => {
      const throttle = new cls();
      const scopedThrottle = throttle as BaseThrottle & {
        scope?: string;
        setRate?: (rate: string) => void;
      };
      if (rates && scopedThrottle.scope && scopedThrottle.setRate) {
        const rate = rates[scopedThrottle.scope];
        if (rate) {
          scopedThrottle.setRate(rate);
        }
      }
      if (
        throttleCache !== undefined &&
        throttle.cache === undefined &&
        throttle.cacheAlias === undefined
      ) {
        if (throttleCache instanceof BaseCache) {
          throttle.cache = throttleCache;
        } else {
          throttle.cacheAlias = throttleCache;
        }
      }
      return throttle;
    });
  }

  /**
   * Return the exception handler function to use for this view.
   */
  getExceptionHandler(): ExceptionHandler {
    return this.exceptionHandler ?? defaultExceptionHandler;
  }

  // ==========================================================================
  // Request Body Parsing
  // ==========================================================================

  /**
   * Parse the request body using this view's configured `parserClasses`.
   *
   * Throws {@link UnsupportedMediaType} (`415`) when the request's
   * `Content-Type` does not match any configured parser, or {@link ParseError}
   * (`400`) when parsing fails.
   */
  async parseRequest(request: Request): Promise<Record<string, unknown>> {
    const parsers = this.getParsers();
    const contentType = request.headers.get("content-type");
    const hasCustomParsers = this.parserClasses !== undefined;

    let parser = selectParser(request, parsers);

    // Fetch API automatically sets "text/plain;charset=UTF-8" when a string
    // body is passed without explicit Content-Type. Allow JSON fallback when
    // using the default parser list.
    if (
      !parser &&
      !hasCustomParsers &&
      contentType === "text/plain;charset=UTF-8"
    ) {
      parser = parsers.find((p) => p instanceof JSONParser) ?? null;
    }

    if (!parser) {
      throw new UnsupportedMediaType(
        contentType ? extractMediaType(contentType) : "unknown",
      );
    }

    const parsed = await parser.parse(request);
    if (
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
    return parsed as Record<string, unknown>;
  }

  // ==========================================================================
  // Authentication, Permissions & Throttling
  // ==========================================================================

  /**
   * Run all authenticators in order and populate `context.user` on the first match.
   */
  async performAuthentication(context: ViewSetContext): Promise<void> {
    const authenticators = this.getAuthenticators();

    for (const authenticator of authenticators) {
      const user: AuthenticatedUser | null = await authenticator.authenticate(
        context,
      );
      if (user != null) {
        context.user = user;
        return;
      }
    }
  }

  /**
   * Check all request-level permissions.
   *
   * Throws {@link NotAuthenticated} (`401`) when `context.user` is absent, or
   * {@link PermissionDenied} (`403`) when the user is authenticated but denied.
   */
  async checkPermissions(context: ViewSetContext): Promise<void> {
    const permissions = this.getPermissions();

    for (const permission of permissions) {
      const hasPermission = await permission.hasPermission(context);

      if (!hasPermission) {
        if (context.user == null) {
          throw new NotAuthenticated(
            permission.message || "Authentication required.",
          );
        }
        throw new PermissionDenied(
          permission.message || "Permission denied.",
        );
      }
    }
  }

  /**
   * Check object-level permissions against a retrieved object.
   *
   * Throws {@link NotAuthenticated} (`401`) or {@link PermissionDenied} (`403`).
   */
  async checkObjectPermissions(
    context: ViewSetContext,
    obj: unknown,
  ): Promise<void> {
    const permissions = this.getPermissions();

    for (const permission of permissions) {
      const hasPermission = await permission.hasObjectPermission(context, obj);

      if (!hasPermission) {
        if (context.user == null) {
          throw new NotAuthenticated(
            permission.message || "Authentication required.",
          );
        }
        throw new PermissionDenied(
          permission.message || "Permission denied.",
        );
      }
    }
  }

  /**
   * Check all configured throttles for the current request.
   *
   * Returns a `429 Too Many Requests` {@link Response} with `Retry-After`
   * header if throttled, or `null` if allowed.
   */
  async checkThrottles(context: ViewSetContext): Promise<Response | null> {
    const throttles = this.getThrottles();

    for (const throttle of throttles) {
      if (!(await throttle.allowRequest(context))) {
        const retryAfter = await throttle.waitTime(context);
        const throttledError = new Throttled(retryAfter, throttle.message);
        const handler = this.getExceptionHandler();
        const response = await handler(throttledError, {
          view: this,
          request: context.request,
          params: context.params,
          action: context.action,
        });
        if (response instanceof Response) {
          return response;
        }
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(throttledError.headers ?? {}),
        };
        return new Response(
          JSON.stringify({ detail: throttledError.detail }),
          { status: throttledError.statusCode, headers },
        );
      }
    }

    return null;
  }

  // ==========================================================================
  // Exception Handling
  // ==========================================================================

  /**
   * Handle an exception raised during request processing using the configured
   * exception handler, falling back to `500 Internal Server Error` for
   * unrecognized errors.
   */
  async handleException(
    error: unknown,
    context: ViewSetContext,
  ): Promise<Response> {
    const handler = this.getExceptionHandler();
    const response = await handler(error, {
      view: this,
      request: context.request,
      params: context.params,
      action: context.action,
    });

    if (response) {
      return response;
    }

    console.error(`Error in ${context.action}:`, error);
    return Response.json(
      { detail: "Internal server error" },
      { status: HTTP_500_INTERNAL_SERVER_ERROR },
    );
  }

  // ==========================================================================
  // Allowed Methods & Dispatch
  // ==========================================================================

  /**
   * Inspect this view instance and return the list of HTTP methods it handles.
   */
  getAllowedMethods(): HttpMethod[] {
    const allowed: HttpMethod[] = [];
    const self = this as unknown as Record<string, unknown>;

    for (const method of this.httpMethodNames) {
      const lower = method.toLowerCase();
      if (typeof self[lower] === "function") {
        allowed.push(method);
      } else if (method === "HEAD" && typeof self["get"] === "function") {
        allowed.push("HEAD");
      }
    }

    return allowed;
  }

  /**
   * Execute the full DRF request pipeline for a given handler method name.
   *
   * Pipeline order:
   * 1. Content negotiation (`selectRenderer`)
   * 2. Versioning (`getVersioning`)
   * 3. Authentication (`performAuthentication`)
   * 4. Permissions (`checkPermissions`)
   * 5. Throttling (`checkThrottles`)
   * 6. Handler execution
   * 7. Response rendering & HEAD body stripping
   */
  async dispatch(
    context: ViewSetContext,
    handlerName: string,
  ): Promise<Response> {
    const { request, params } = context;
    const method = request.method.toUpperCase() as HttpMethod;
    const allowedMethods = context.allowedMethods ?? this.getAllowedMethods();
    context.allowedMethods = allowedMethods;

    this.initialize(context);

    try {
      // 1. Content negotiation — select renderer before running the handler
      const renderers = this.getRenderers();
      const negotiated = selectRenderer(request, renderers);
      if (!negotiated) {
        throw new NotAcceptable(
          "Could not satisfy the request Accept header.",
          renderers.map((r) => r.mediaType),
        );
      }

      // 2. Determine API version
      const versioningResponse = applyVersioning(this.getVersioning(), context);
      if (versioningResponse) {
        return versioningResponse;
      }

      // 3. Authenticate the request — populates context.user
      await this.performAuthentication(context);

      // 4. Check permissions before throttles (DRF order)
      await this.checkPermissions(context);

      // 5. Check throttles after authentication & permissions
      const throttleResponse = await this.checkThrottles(context);
      if (throttleResponse) {
        return throttleResponse;
      }

      // 6. Look up handler method
      const handler = (this as unknown as Record<string, unknown>)[handlerName];
      if (typeof handler !== "function") {
        return Response.json(
          { detail: `Action '${handlerName}' not implemented` },
          { status: HTTP_501_NOT_IMPLEMENTED },
        );
      }

      // 7. Execute handler
      const actionResponse: Response = await handler.call(this, context);

      // 8. Re-render response with negotiated renderer
      const renderContext: RenderContext = {
        request,
        method,
        allowedMethods,
        statusCode: actionResponse.status,
        action: context.action,
        params,
      };
      const renderedResponse = await renderResponse(
        actionResponse,
        negotiated.renderer,
        renderContext,
      );

      // 9. HTTP HEAD responses preserve status & headers with an empty body
      if (method === "HEAD") {
        await renderedResponse.body?.cancel();
        return new Response(null, {
          status: renderedResponse.status,
          statusText: renderedResponse.statusText,
          headers: renderedResponse.headers,
        });
      }

      return renderedResponse;
    } catch (error) {
      return await this.handleException(error, context);
    }
  }

  /**
   * Create a URL-mountable {@link View} function for this `APIView` class.
   *
   * Dispatches incoming requests to `get`, `post`, `put`, `patch`, `delete`,
   * `head`, or `options` methods on a fresh instance per request.
   */
  static asView(): View {
    const ViewClass = this;

    const view: View = async (
      request: Request,
      params: Record<string, string>,
    ) => {
      const view = new ViewClass();
      const method = request.method.toUpperCase() as HttpMethod;
      const allowedMethods = view.getAllowedMethods();

      let handlerName: string | null = method.toLowerCase();
      const self = view as unknown as Record<string, unknown>;

      if (typeof self[handlerName] !== "function") {
        if (method === "HEAD" && typeof self["get"] === "function") {
          handlerName = "get";
        } else {
          handlerName = null;
        }
      }

      const context: ViewSetContext = {
        request,
        params,
        action: handlerName ?? method.toLowerCase(),
        allowedMethods,
      };

      if (!handlerName) {
        view.initialize(context);
        return await view.handleException(
          new MethodNotAllowed(method, undefined, allowedMethods),
          context,
        );
      }

      return await view.dispatch(context, handlerName);
    };

    setViewMetadata(view, { viewClass: ViewClass });
    return view;
  }

  /**
   * Handle HTTP `OPTIONS` requests by returning endpoint metadata and the
   * `Allow` header.
   */
  async options(context: ViewSetContext): Promise<Response> {
    const allowedMethods = context.allowedMethods ?? this.getAllowedMethods();
    const allowHeader = allowedMethods.join(", ");
    return new Response(
      JSON.stringify({
        name: this.constructor.name,
        allowed_methods: allowedMethods,
      }),
      {
        status: HTTP_200_OK,
        headers: {
          "Content-Type": "application/json",
          ...(allowHeader ? { Allow: allowHeader } : {}),
        },
      },
    );
  }

  // ==========================================================================
  // Optional HTTP Method Handler Declarations (override in subclasses)
  // ==========================================================================

  /** Handle HTTP `GET` requests. */
  async get?(context: ViewSetContext): Promise<Response>;

  /** Handle HTTP `POST` requests. */
  async post?(context: ViewSetContext): Promise<Response>;

  /** Handle HTTP `PUT` requests. */
  async put?(context: ViewSetContext): Promise<Response>;

  /** Handle HTTP `PATCH` requests. */
  async patch?(context: ViewSetContext): Promise<Response>;

  /** Handle HTTP `DELETE` requests. */
  async delete?(context: ViewSetContext): Promise<Response>;

  /** Handle HTTP `HEAD` requests. */
  async head?(context: ViewSetContext): Promise<Response>;
}
