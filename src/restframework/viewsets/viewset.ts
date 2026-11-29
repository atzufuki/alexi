/**
 * Base ViewSet class for Alexi REST Framework
 *
 * ViewSets combine the logic for handling multiple related views into a single class.
 *
 * @module @alexi/restframework/viewsets/viewset
 */

import type { View } from "@alexi/core/urls";
import type { BasePermission, PermissionClass } from "../permissions/mod.ts";
import type {
  AuthenticatedUser,
  AuthenticationClass,
  BaseAuthentication,
} from "../authentication/mod.ts";
import {
  type BaseRenderer,
  JSONRenderer,
  type RenderContext,
  type RendererClass,
  renderResponse,
  selectRenderer,
} from "../renderers/mod.ts";
import {
  applyVersioning,
  type BaseVersioning,
  type VersioningClass,
  type VersioningConfig,
} from "../versioning/mod.ts";
import type { BaseThrottle, ThrottleClass } from "../throttling/mod.ts";
import { ForbiddenError, UnauthorizedError } from "@alexi/core/middleware";

// ============================================================================
// Types
// ============================================================================

/**
 * HTTP methods supported by ViewSets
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
 * Action types for ViewSet
 */
export type ActionType =
  | "list"
  | "create"
  | "retrieve"
  | "update"
  | "partial_update"
  | "destroy"
  | string;

/**
 * Action decorator options
 */
export interface ActionOptions {
  /** Whether this action applies to a single object (detail) or collection */
  detail: boolean;

  /** HTTP methods this action responds to */
  methods?: HttpMethod[];

  /** URL path suffix (defaults to action name) */
  urlPath?: string;

  /** URL name suffix (defaults to action name) */
  urlName?: string;
}

/**
 * Registered action metadata
 */
export interface ActionMetadata extends ActionOptions {
  /** The action method name */
  name: string;
}

/**
 * ViewSet context passed to action methods
 */
export interface ViewSetContext {
  /** The current HTTP request */
  request: Request;

  /** URL parameters (e.g., { id: "123" }) */
  params: Record<string, string>;

  /** The current action being performed */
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

// ============================================================================
// Action Registry (for @action decorator)
// ============================================================================

/**
 * Symbol key used to store action metadata on class metadata objects.
 * Uses TC39 decorator metadata (Symbol.metadata) for reliable class-level storage.
 */
const ACTIONS_KEY: unique symbol = Symbol("alexi:actions");

/**
 * Decorator metadata type with our custom actions storage
 */
interface ActionDecoratorMetadata {
  [ACTIONS_KEY]?: Map<string, ActionMetadata>;
}

/**
 * Register a custom action on a ViewSet method
 *
 * Uses TC39 stage 3 decorators (the default in Deno 2.x / TypeScript 5.x).
 * Action metadata is stored via `context.metadata` and inherited through
 * the prototype chain.
 *
 * @example
 * ```ts
 * class AssetViewSet extends ModelViewSet {
 *   @action({ detail: true, methods: ["POST"] })
 *   async duplicate(context: ViewSetContext): Promise<Response> {
 *     const asset = await this.getObject(context);
 *     // ... duplicate logic
 *     return Response.json(duplicatedAsset, { status: 201 });
 *   }
 * }
 * ```
 */
export function action(
  options: ActionOptions,
  // deno-lint-ignore no-explicit-any
): (
  _value: (...args: any[]) => any,
  context: ClassMethodDecoratorContext,
) => void {
  return function (
    // deno-lint-ignore no-explicit-any
    _value: (...args: any[]) => any,
    context: ClassMethodDecoratorContext,
  ): void {
    const propertyKey = String(context.name);
    const meta = context.metadata as ActionDecoratorMetadata;

    // Get or create the action map for this class
    if (!meta[ACTIONS_KEY]) {
      meta[ACTIONS_KEY] = new Map();
    }

    // Register the action
    meta[ACTIONS_KEY].set(propertyKey, {
      ...options,
      name: propertyKey,
      methods: options.methods ?? ["GET"],
    });
  };
}

/**
 * Get registered actions for a ViewSet instance
 *
 * Walks the constructor's prototype chain to collect actions from all parent
 * classes, so subclass actions are merged with inherited ones.
 */
export function getActions(instance: object): Map<string, ActionMetadata> {
  const result = new Map<string, ActionMetadata>();

  // Walk the prototype chain to collect actions from all parent classes
  // deno-lint-ignore no-explicit-any
  let ctor = instance.constructor as any;
  const chain: Map<string, ActionMetadata>[] = [];

  while (ctor) {
    const meta = ctor[Symbol.metadata] as ActionDecoratorMetadata | undefined;
    if (meta?.[ACTIONS_KEY]) {
      chain.unshift(meta[ACTIONS_KEY]);
    }
    ctor = Object.getPrototypeOf(ctor);
  }

  // Merge from base to derived so subclass actions override parent actions
  for (const actionMap of chain) {
    for (const [key, value] of actionMap) {
      result.set(key, value);
    }
  }

  return result;
}

// ============================================================================
// Base ViewSet Class
// ============================================================================

/**
 * Base ViewSet class
 *
 * ViewSets don't provide any actions by default. Subclasses or mixins
 * should implement the desired actions (list, create, retrieve, update, destroy).
 *
 * @example
 * ```ts
 * class HealthViewSet extends ViewSet {
 *   async list(context: ViewSetContext): Promise<Response> {
 *     return Response.json({ status: "ok" });
 *   }
 * }
 * ```
 *
 * @example With permissions
 * ```ts
 * class ProtectedViewSet extends ViewSet {
 *   permission_classes = [IsAuthenticated];
 *
 *   async list(context: ViewSetContext): Promise<Response> {
 *     return Response.json({ data: "secret" });
 *   }
 * }
 * ```
 */
export class ViewSet {
  /**
   * Authentication classes to run before each action
   *
   * Authenticators are tried in order. The first one that returns a non-null
   * user wins and sets context.user. If all return null, context.user remains
   * undefined (anonymous request).
   *
   * Override getAuthenticators() for per-action control.
   *
   * @example
   * ```ts
   * class ArticleViewSet extends ModelViewSet {
   *   authentication_classes = [JWTAuthentication];
   *   permission_classes = [IsAuthenticated];
   * }
   * ```
   */
  authentication_classes?: AuthenticationClass[];

  /**
   * Permission classes to check before each action
   *
   * All permissions must pass (AND logic). Override getPermissions()
   * for per-action control.
   */
  permission_classes?: PermissionClass[];

  /**
   * Renderer classes for content negotiation
   *
   * Determines which response formats this ViewSet supports.
   * The client selects a format via the Accept header or `?format=` param.
   * Defaults to `[JSONRenderer]` when not set.
   *
   * @example
   * ```ts
   * class MyViewSet extends ModelViewSet {
   *   renderer_classes = [JSONRenderer, XMLRenderer, CSVRenderer];
   * }
   * // Accept: application/xml → XML response
   * // ?format=csv → CSV response
   * ```
   */
  renderer_classes?: RendererClass[];

  /**
   * Versioning class to use for this ViewSet
   *
   * When set, the API version is determined from the request and stored
   * in `context.version`. Returns 400 if the version is not allowed.
   *
   * @example
   * ```ts
   * class UserViewSet extends ModelViewSet {
   *   versioning_class = URLPathVersioning;
   *   versioning_config = {
   *     defaultVersion: "v1",
   *     allowedVersions: ["v1", "v2"],
   *   };
   * }
   * ```
   */
  versioning_class?: VersioningClass;

  /**
   * Configuration for the versioning class
   *
   * @example
   * ```ts
   * versioning_config = {
   *   defaultVersion: "v1",
   *   allowedVersions: ["v1", "v2"],
   *   versionParam: "ver",  // for QueryParameterVersioning
   * };
   * ```
   */
  versioning_config?: VersioningConfig;

  /**
   * Throttle classes to apply to this ViewSet
   *
   * All throttles are checked (any denial stops the request).
   * Override getThrottles() for per-action control.
   *
   * @example
   * ```ts
   * class MyViewSet extends ModelViewSet {
   *   throttle_classes = [AnonRateThrottle, UserRateThrottle];
   *   throttle_rates = { anon: "100/day", user: "1000/day" };
   * }
   * ```
   */
  throttle_classes?: ThrottleClass[];

  /**
   * Rate limits for each throttle scope
   *
   * Keys correspond to the `scope` property of throttle classes.
   * Values are rate strings like "100/day", "10/minute", "5/second".
   *
   * @example
   * ```ts
   * throttle_rates = {
   *   anon: "100/day",
   *   user: "1000/hour",
   *   burst: "60/minute",
   * };
   * ```
   */
  throttle_rates?: Record<string, string>;

  /**
   * The current action being performed
   */
  action?: ActionType;

  /**
   * The current request
   */
  request?: Request;

  /**
   * URL parameters
   */
  params?: Record<string, string>;

  /**
   * Additional context
   */
  protected context: ViewSetContext = {} as ViewSetContext;

  /**
   * Set up the ViewSet for handling a request
   */
  initialize(context: ViewSetContext): void {
    this.action = context.action;
    this.request = context.request;
    this.params = context.params;
    this.context = context;
  }

  /**
   * Get permission instances for the current action
   *
   * Override this method to return different permissions per action.
   *
   * @example
   * ```ts
   * getPermissions(): BasePermission[] {
   *   if (this.action === "destroy") {
   *     return [new IsAdminUser()];
   *   }
   *   return [new IsAuthenticatedOrReadOnly()];
   * }
   * ```
   */
  getPermissions(): BasePermission[] {
    if (!this.permission_classes) {
      return [];
    }
    return this.permission_classes.map((cls) => new cls());
  }

  /**
   * Get authenticator instances for the current action
   *
   * Override this method to return different authenticators per action.
   *
   * @example
   * ```ts
   * getAuthenticators(): BaseAuthentication[] {
   *   if (this.action === "retrieve") {
   *     return [new JWTAuthentication(), new ApiKeyAuthentication()];
   *   }
   *   return [new JWTAuthentication()];
   * }
   * ```
   */
  getAuthenticators(): BaseAuthentication[] {
    if (!this.authentication_classes) {
      return [];
    }
    return this.authentication_classes.map((cls) => new cls());
  }

  /**
   * Run all authenticators and populate context.user on the first match
   *
   * Authenticators are tried in order. The first non-null result wins.
   * If all return null, context.user remains undefined (anonymous request).
   *
   * This method is called automatically in asView() before checkPermissions().
   *
   * @param context - The ViewSet context to populate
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
   * Get renderer instances for the current action
   *
   * Returns `[JSONRenderer]` by default when no renderer_classes are set.
   * Override this method to return different renderers per action.
   *
   * @returns Array of renderer instances
   */
  getRenderers(): BaseRenderer[] {
    const classes = this.renderer_classes ?? [JSONRenderer];
    return classes.map((cls) => new cls());
  }

  /**
   * Get the versioning instance for the current request
   *
   * Override to provide a custom versioning scheme.
   *
   * @returns A configured BaseVersioning instance, or null if no versioning
   */
  getVersioning(): BaseVersioning | null {
    if (!this.versioning_class) {
      return null;
    }
    const versioning = new this.versioning_class();
    if (this.versioning_config) {
      if (this.versioning_config.defaultVersion !== undefined) {
        versioning.defaultVersion = this.versioning_config.defaultVersion ??
          null;
      }
      if (this.versioning_config.allowedVersions !== undefined) {
        versioning.allowedVersions = this.versioning_config.allowedVersions ??
          null;
      }
      if (
        this.versioning_config.versionParam !== undefined
      ) {
        const v = versioning as BaseVersioning & { versionParam?: string };
        if ("versionParam" in v) {
          v.versionParam = this.versioning_config.versionParam;
        }
      }
    }
    return versioning;
  }

  /**
   * Get throttle instances for the current action
   *
   * Override this method to return different throttles per action.
   * Rates from `throttle_rates` are automatically applied to throttles
   * that have a matching `scope` property.
   *
   * @example
   * ```ts
   * getThrottles(): BaseThrottle[] {
   *   if (this.action === "create") {
   *     return [new AnonRateThrottle()];
   *   }
   *   return [];
   * }
   * ```
   */
  getThrottles(): BaseThrottle[] {
    if (!this.throttle_classes) {
      return [];
    }
    return this.throttle_classes.map((cls) => {
      const throttle = new cls();
      // Apply rate from throttle_rates if the throttle has a scope
      const scopedThrottle = throttle as BaseThrottle & {
        scope?: string;
        setRate?: (rate: string) => void;
      };
      if (
        this.throttle_rates &&
        scopedThrottle.scope &&
        scopedThrottle.setRate
      ) {
        const rate = this.throttle_rates[scopedThrottle.scope];
        if (rate) {
          scopedThrottle.setRate(rate);
        }
      }
      return throttle;
    });
  }

  /**
   * Check all throttles for the current request
   *
   * Returns a Response with status 429 and Retry-After header if throttled,
   * or null if the request is allowed.
   *
   * @param context - The ViewSet context
   * @returns 429 Response if throttled, null if allowed
   */
  checkThrottles(context: ViewSetContext): Response | null {
    const throttles = this.getThrottles();

    for (const throttle of throttles) {
      if (!throttle.allowRequest(context)) {
        const retryAfter = throttle.waitTime(context);
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (retryAfter != null) {
          headers["Retry-After"] = String(retryAfter);
        }
        return new Response(
          JSON.stringify({ error: throttle.message }),
          { status: 429, headers },
        );
      }
    }

    return null;
  }

  /**
   * Check all permissions for the current request
   *
   * Throws UnauthorizedError (401) if user is not authenticated when required.
   * Throws ForbiddenError (403) if user doesn't have permission.
   */
  async checkPermissions(context: ViewSetContext): Promise<void> {
    const permissions = this.getPermissions();

    for (const permission of permissions) {
      const hasPermission = await permission.hasPermission(context);

      if (!hasPermission) {
        // Determine if it's an auth issue (401) or permission issue (403)
        if (context.user == null) {
          throw new UnauthorizedError(
            permission.message || "Authentication required.",
          );
        }
        throw new ForbiddenError(
          permission.message || "Permission denied.",
        );
      }
    }
  }

  /**
   * Check object-level permissions
   *
   * Call this in retrieve, update, partial_update, destroy actions
   * after fetching the object.
   *
   * @param context - The ViewSet context
   * @param obj - The object being accessed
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
          throw new UnauthorizedError(
            permission.message || "Authentication required.",
          );
        }
        throw new ForbiddenError(
          permission.message || "Permission denied.",
        );
      }
    }
  }

  /**
   * Create a view function for a specific action
   *
   * This is used by the router to create URL patterns.
   */
  static asView(actions: Record<HttpMethod, ActionType>): View {
    const ViewSetClass = this;

    return async (request: Request, params: Record<string, string>) => {
      const method = request.method.toUpperCase() as HttpMethod;
      const actionName = actions[method];

      const allowedMethods = Object.keys(actions);

      if (!actionName) {
        return new Response(
          JSON.stringify({ error: "Method not allowed" }),
          {
            status: 405,
            headers: {
              "Content-Type": "application/json",
              "Allow": allowedMethods.join(", "),
            },
          },
        );
      }

      // Create a new instance for each request
      const viewset = new ViewSetClass();

      // Build context with user info (if available from request)
      const context: ViewSetContext = {
        request,
        params,
        action: actionName,
        allowedMethods,
      };

      // Initialize with context
      viewset.initialize(context);

      // Content negotiation — select renderer before running the action
      const renderers = viewset.getRenderers();
      const negotiated = selectRenderer(request, renderers);
      if (!negotiated) {
        const supported = renderers.map((r) => r.mediaType).join(", ");
        return new Response(
          JSON.stringify({
            error: "Not acceptable",
            supportedMediaTypes: renderers.map((r) => r.mediaType),
          }),
          {
            status: 406,
            headers: {
              "Content-Type": "application/json",
              "Vary": "Accept",
              ...(supported ? { "Accept": supported } : {}),
            },
          },
        );
      }

      // Determine API version (before authentication, permissions, and throttles)
      const versioningResponse = applyVersioning(
        viewset.getVersioning(),
        context,
      );
      if (versioningResponse) {
        return versioningResponse;
      }

      // 1. Authenticate the request — populates context.user if credentials are present
      await viewset.performAuthentication(context);

      // 2. Check permissions before throttles and executing the action
      try {
        await viewset.checkPermissions(context);
      } catch (error) {
        if (error instanceof UnauthorizedError) {
          return Response.json(
            { error: error.message },
            { status: 401 },
          );
        }
        if (error instanceof ForbiddenError) {
          return Response.json(
            { error: error.message },
            { status: 403 },
          );
        }
        throw error;
      }

      // 3. Check throttles after authentication & permissions (DRF order)
      const throttleResponse = viewset.checkThrottles(context);
      if (throttleResponse) {
        return throttleResponse;
      }

      // Get the action method
      const actionMethod =
        (viewset as unknown as Record<string, unknown>)[actionName];
      if (typeof actionMethod !== "function") {
        return Response.json(
          { error: `Action '${actionName}' not implemented` },
          { status: 501 },
        );
      }

      // Call the action
      try {
        const actionResponse = await actionMethod.call(viewset, context);
        // Build render context for context-aware renderers (e.g. BrowsableAPIRenderer)
        const renderContext: RenderContext = {
          request,
          method: request.method.toUpperCase(),
          allowedMethods,
          statusCode: actionResponse.status,
          action: actionName,
          params,
        };
        // Re-render the response using the negotiated renderer
        const renderedResponse = await renderResponse(
          actionResponse,
          negotiated.renderer,
          renderContext,
        );
        // HTTP HEAD responses must preserve status and headers with an empty body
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
        // Re-throw permission errors to return proper status codes
        if (
          error instanceof UnauthorizedError ||
          error instanceof ForbiddenError
        ) {
          const status = error instanceof UnauthorizedError ? 401 : 403;
          return Response.json(
            { error: error.message },
            { status },
          );
        }
        console.error(`Error in ${actionName}:`, error);
        return Response.json(
          { error: "Internal server error" },
          { status: 500 },
        );
      }
    };
  }

  /**
   * Get the basename for this ViewSet (used for URL naming)
   */
  static getBasename(): string {
    // Remove "ViewSet" suffix and convert to lowercase
    return this.name.replace(/ViewSet$/i, "").toLowerCase();
  }

  /**
   * Handle HTTP OPTIONS requests by returning endpoint metadata and the Allow header.
   */
  async options(context: ViewSetContext): Promise<Response> {
    const allowedMethods = context.allowedMethods ?? [];
    const allowHeader = allowedMethods.join(", ");
    return new Response(
      JSON.stringify({
        name: this.constructor.name,
        allowed_methods: allowedMethods,
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          ...(allowHeader ? { "Allow": allowHeader } : {}),
        },
      },
    );
  }

  // ==========================================================================
  // Optional action stubs (override in subclasses)
  // ==========================================================================

  /**
   * List all objects (GET /)
   */
  async list?(context: ViewSetContext): Promise<Response>;

  /**
   * Create a new object (POST /)
   */
  async create?(context: ViewSetContext): Promise<Response>;

  /**
   * Retrieve a single object (GET /:id/)
   */
  async retrieve?(context: ViewSetContext): Promise<Response>;

  /**
   * Update an object completely (PUT /:id/)
   */
  async update?(context: ViewSetContext): Promise<Response>;

  /**
   * Partially update an object (PATCH /:id/)
   */
  async partial_update?(context: ViewSetContext): Promise<Response>;

  /**
   * Delete an object (DELETE /:id/)
   */
  async destroy?(context: ViewSetContext): Promise<Response>;
}
