/**
 * SimpleRouter and DefaultRouter for Alexi REST Framework.
 *
 * Follows DRF's router hierarchy:
 * - {@link SimpleRouter} generates list, custom list actions, detail (respecting
 *   `lookupUrlKwarg` / `lookupField`), and custom detail actions.
 * - {@link DefaultRouter} extends {@link SimpleRouter} and adds a browsable
 *   API root endpoint (`GET /`) listing all registered resource URLs.
 *
 * @module @alexi/restframework/routers/default_router
 */

import { path, type URLPattern, type View } from "@alexi/core/urls";
import { HTTP_200_OK, HTTP_405_METHOD_NOT_ALLOWED } from "../status.ts";
import { setViewMetadata } from "../views/api_view.ts";
import {
  type ActionMetadata,
  getActions,
  type HttpMethod,
  type ViewSetClass,
} from "../viewsets/viewset.ts";

export type { URLPattern } from "@alexi/core/urls";

// ============================================================================
// Types
// ============================================================================

/**
 * Options for registering a ViewSet.
 */
export interface RegisterOptions {
  /** Base name for URL naming (defaults to ViewSet class name) */
  basename?: string;
}

/**
 * Options for {@link SimpleRouter}.
 */
export interface SimpleRouterOptions {
  /** Whether generated URLs end with a trailing slash (default: `true`). */
  trailingSlash?: boolean;
}

/**
 * Options for {@link DefaultRouter}.
 */
export interface DefaultRouterOptions extends SimpleRouterOptions {
  /** Whether to include the API root view at `""` (default: `true`). */
  includeRootView?: boolean;

  /** URL name for the API root view (default: `"api-root"`). */
  rootViewName?: string;
}

/**
 * Registered ViewSet entry.
 */
export interface RegisteredViewSet {
  /** URL prefix registered for this viewset. */
  prefix: string;
  /** ViewSet class constructor. */
  viewset: ViewSetClass;
  /** Base name used for route naming. */
  basename: string;
}

// ============================================================================
// SimpleRouter Class (Base Router)
// ============================================================================

/**
 * SimpleRouter automatically generates URL patterns for registered ViewSets
 * without adding an API root endpoint.
 *
 * Respects each ViewSet's `lookupUrlKwarg` (falling back to `lookupField`,
 * then `"id"`) when generating detail and custom detail action routes.
 */
export class SimpleRouter {
  protected _registry: RegisteredViewSet[] = [];
  protected _trailingSlash = true;

  /**
   * Create a new `SimpleRouter`.
   *
   * @param options Router configuration options.
   */
  constructor(options: SimpleRouterOptions = {}) {
    this._trailingSlash = options.trailingSlash ?? true;
  }

  /**
   * Register a ViewSet with the router.
   *
   * @param prefix URL prefix for the ViewSet (e.g., `"assets"`).
   * @param viewset ViewSet class constructor.
   * @param options Registration options.
   */
  register(
    prefix: string,
    viewset: ViewSetClass,
    options: RegisterOptions = {},
  ): void {
    const basename = options.basename ?? viewset.getBasename();

    this._registry.push({
      prefix: this.normalizePrefix(prefix),
      viewset,
      basename,
    });
  }

  /**
   * Normalize a URL prefix by stripping leading and trailing slashes.
   */
  protected normalizePrefix(prefix: string): string {
    return prefix.replace(/^\/+|\/+$/g, "");
  }

  /**
   * Trailing slash suffix (`"/"` or `""`).
   */
  protected get slash(): string {
    return this._trailingSlash ? "/" : "";
  }

  /**
   * Determine the URL parameter name for detail routes on a ViewSet instance.
   *
   * Mirrors DRF's `lookup_url_kwarg or lookup_field` resolution, defaulting to
   * `"id"`.
   */
  protected getLookupUrlKwarg(instance: unknown): string {
    const viewset = instance as {
      getLookupUrlKwarg?: () => string;
      lookupUrlKwarg?: string;
      lookupField?: string;
    };
    if (typeof viewset.getLookupUrlKwarg === "function") {
      return viewset.getLookupUrlKwarg();
    }
    return viewset.lookupUrlKwarg ?? viewset.lookupField ?? "id";
  }

  /**
   * Get all generated URL patterns for registered ViewSets.
   */
  get urls(): ReadonlyArray<URLPattern> {
    const patterns: URLPattern[] = [];

    for (const { prefix, viewset, basename } of this._registry) {
      patterns.push(...this.getRoutes(prefix, viewset, basename));
    }

    return patterns;
  }

  /**
   * Generate routes for a single registered ViewSet.
   */
  protected getRoutes(
    prefix: string,
    viewset: ViewSetClass,
    basename: string,
  ): URLPattern[] {
    const patterns: URLPattern[] = [];

    const instance = new viewset();
    const lookupKwarg = this.getLookupUrlKwarg(instance);
    const hasAction = (name: string): boolean => {
      return typeof (instance as unknown as Record<string, unknown>)[name] ===
        "function";
    };

    // 1. List / Create route (GET / HEAD / POST /)
    const listActions: Partial<Record<HttpMethod, string>> = {};
    if (hasAction("list")) {
      listActions.GET = "list";
      listActions.HEAD = "list";
    }
    if (hasAction("create")) {
      listActions.POST = "create";
    }

    if (Object.keys(listActions).length > 0) {
      listActions.OPTIONS = "options";
      patterns.push(
        path(
          `${prefix}${this.slash}`,
          viewset.asView(listActions as Record<HttpMethod, string>),
          { name: `${basename}-list` },
        ),
      );
    }

    // 2. Custom list actions (detail=false) must come before detail route to avoid shadowing
    const customActions = getActions(instance);
    for (const [actionName, metadata] of customActions) {
      if (!metadata.detail) {
        patterns.push(
          ...this.getCustomActionRoutes(
            prefix,
            viewset,
            basename,
            actionName,
            metadata,
            lookupKwarg,
          ),
        );
      }
    }

    // 3. Detail route (GET / HEAD / PUT / PATCH / DELETE / OPTIONS /:lookupKwarg/)
    const detailActions: Partial<Record<HttpMethod, string>> = {};
    if (hasAction("retrieve")) {
      detailActions.GET = "retrieve";
      detailActions.HEAD = "retrieve";
    }
    if (hasAction("update")) {
      detailActions.PUT = "update";
    }
    if (hasAction("partialUpdate")) {
      detailActions.PATCH = "partialUpdate";
    }
    if (hasAction("destroy")) {
      detailActions.DELETE = "destroy";
    }

    if (Object.keys(detailActions).length > 0) {
      detailActions.OPTIONS = "options";
      patterns.push(
        path(
          `${prefix}/:${lookupKwarg}${this.slash}`,
          viewset.asView(detailActions as Record<HttpMethod, string>),
          { name: `${basename}-detail` },
        ),
      );
    }

    // 4. Custom detail actions (detail=true) come after detail route
    for (const [actionName, metadata] of customActions) {
      if (metadata.detail) {
        patterns.push(
          ...this.getCustomActionRoutes(
            prefix,
            viewset,
            basename,
            actionName,
            metadata,
            lookupKwarg,
          ),
        );
      }
    }

    return patterns;
  }

  /**
   * Generate routes for a `@action`-decorated custom ViewSet method.
   */
  protected getCustomActionRoutes(
    prefix: string,
    viewset: ViewSetClass,
    basename: string,
    actionName: string,
    metadata: ActionMetadata,
    lookupKwarg: string,
  ): URLPattern[] {
    const patterns: URLPattern[] = [];

    const urlPath = metadata.urlPath ?? actionName;
    const urlName = metadata.urlName ?? actionName;

    const actionMapping: Partial<Record<HttpMethod, string>> = {};
    for (const method of metadata.methods ?? ["GET"]) {
      actionMapping[method] = actionName;
    }

    if (metadata.detail) {
      patterns.push(
        path(
          `${prefix}/:${lookupKwarg}/${urlPath}${this.slash}`,
          viewset.asView(actionMapping as Record<HttpMethod, string>),
          { name: `${basename}-${urlName}` },
        ),
      );
    } else {
      patterns.push(
        path(
          `${prefix}/${urlPath}${this.slash}`,
          viewset.asView(actionMapping as Record<HttpMethod, string>),
          { name: `${basename}-${urlName}` },
        ),
      );
    }

    return patterns;
  }

  /**
   * Get the registered ViewSets.
   */
  get registry(): ReadonlyArray<RegisteredViewSet> {
    return this._registry;
  }

  /**
   * Whether generated URLs end with a trailing slash.
   */
  get trailingSlash(): boolean {
    return this._trailingSlash;
  }
}

// ============================================================================
// DefaultRouter Class (Extends SimpleRouter with API Root View)
// ============================================================================

/**
 * DefaultRouter extends {@link SimpleRouter} by adding an API root view
 * (`GET /`, named `"api-root"`) returning a JSON map of registered endpoints.
 *
 * @example
 * ```ts
 * import { DefaultRouter } from "@alexi/restframework";
 * import { AssetViewSet, TaskViewSet } from "./viewsets.ts";
 *
 * const router = new DefaultRouter();
 * router.register("assets", AssetViewSet);
 * router.register("tasks", TaskViewSet);
 *
 * // GET /api/ -> { "assets": "http://localhost/api/assets/", "tasks": "http://localhost/api/tasks/" }
 * ```
 */
export class DefaultRouter extends SimpleRouter {
  protected _includeRootView: boolean;
  protected _rootViewName: string;

  /**
   * Create a new `DefaultRouter`.
   *
   * @param options Router configuration including `includeRootView` and `rootViewName`.
   */
  constructor(options: DefaultRouterOptions = {}) {
    super(options);
    this._includeRootView = options.includeRootView ?? true;
    this._rootViewName = options.rootViewName ?? "api-root";
  }

  /**
   * Build the API root view listing all registered endpoints that expose a
   * list/create route.
   */
  getApiRootView(): View {
    const registry = this._registry;
    const slash = this.slash;

    const view: View = async (
      request: Request,
      _params: Record<string, string>,
    ) => {
      const method = request.method.toUpperCase();
      const allowed = "GET, HEAD, OPTIONS";

      if (method === "OPTIONS") {
        return new Response(
          JSON.stringify({
            name: "ApiRoot",
            allowed_methods: ["GET", "HEAD", "OPTIONS"],
          }),
          {
            status: HTTP_200_OK,
            headers: {
              "Content-Type": "application/json",
              Allow: allowed,
            },
          },
        );
      }

      if (method !== "GET" && method !== "HEAD") {
        return new Response(
          JSON.stringify({ detail: `Method "${method}" not allowed.` }),
          {
            status: HTTP_405_METHOD_NOT_ALLOWED,
            headers: {
              "Content-Type": "application/json",
              Allow: allowed,
            },
          },
        );
      }

      const baseUrl = new URL(request.url);
      baseUrl.search = "";
      baseUrl.hash = "";
      if (!baseUrl.pathname.endsWith("/")) {
        baseUrl.pathname += "/";
      }

      const endpoints: Record<string, string> = {};
      for (const { prefix, viewset } of registry) {
        const instance = new viewset() as unknown as Record<string, unknown>;
        const hasListRoute = typeof instance["list"] === "function" ||
          typeof instance["create"] === "function";
        if (!hasListRoute) {
          continue;
        }
        const relativePath = prefix ? `${prefix}${slash}` : slash;
        endpoints[prefix] = new URL(relativePath, baseUrl).toString();
      }

      if (method === "HEAD") {
        return new Response(null, {
          status: HTTP_200_OK,
          headers: { "Content-Type": "application/json" },
        });
      }

      return Response.json(endpoints, { status: HTTP_200_OK });
    };

    setViewMetadata(view, { isApiRoot: true, excludeFromSchema: true });
    return view;
  }

  /**
   * Get all generated URL patterns, including the API root view when
   * `includeRootView` is `true` (default).
   */
  override get urls(): ReadonlyArray<URLPattern> {
    const patterns = [...super.urls];

    if (this._includeRootView) {
      patterns.push(
        path("", this.getApiRootView(), { name: this._rootViewName }),
      );
    }

    return patterns;
  }
}
