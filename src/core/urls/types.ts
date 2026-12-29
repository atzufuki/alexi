/**
 * Type definitions for Alexi URL routing
 *
 * @module @alexi/core/urls/types
 */

// ============================================================================
// View Types
// ============================================================================

/**
 * A view function that handles requests.
 *
 * Generic view function that can be used for backend (Request/Response) or
 * SPA (ViewContext/Node) views.
 *
 * @template TContext - The context type (default: Request for backend)
 * @template TReturn - The return type (default: Response for backend)
 */
export type View<TContext = Request, TReturn = Response> = (
  context: TContext,
  params: Record<string, string>,
) => TReturn | Promise<TReturn>;

// ============================================================================
// Path Converter Types
// ============================================================================

/**
 * Django-style URL path converter definition.
 *
 * Mirrors `django.urls.converters` (`str`, `int`, `slug`, `uuid`, `path`) and
 * custom converters registered via `registerConverter()`.
 */
export interface PathConverter {
  /** Regular expression pattern (without anchors) matched by this converter. */
  regex: string;
  /** Optional serializer used during `reverse()` (defaults to `String(value)`). */
  toUrl?(value: string | number): string;
}

// ============================================================================
// URL Pattern Types
// ============================================================================

/**
 * Options for a URL pattern created by `path()`, `rePath()`, or `include()`.
 */
export interface URLPatternOptions {
  /** Named route for reverse URL lookup */
  name?: string;
  /** HTTP methods allowed for this pattern */
  methods?: string[];
  /** Application namespace (mirrors Django's `app_name`) */
  appName?: string;
  /** Instance namespace (mirrors Django's `include(..., namespace=...)`) */
  namespace?: string;
}

/**
 * A URLconf module shape passed directly to `include()`, mirroring Django's
 * `urls.py` module exports (`urlpatterns` + optional `appName`).
 */
export interface URLConfModule<TContext = Request, TReturn = Response> {
  /** URL patterns exported by the module. */
  urlpatterns: URLPattern<TContext, TReturn>[];
  /** Application namespace (mirrors Django's `app_name`). */
  appName?: string;
}

/**
 * Internal descriptor returned by `include(patterns, namespace)` or
 * `include(urlModule)` when namespace metadata is attached.
 */
export interface IncludedURLConf<TContext = Request, TReturn = Response> {
  readonly __included: true;
  readonly patterns: URLPattern<TContext, TReturn>[];
  readonly appName?: string;
  readonly namespace?: string;
}

/**
 * A URL pattern that maps a route to a view or nested patterns.
 *
 * @template TContext - The context type (default: Request for backend)
 * @template TReturn - The return type (default: Response for backend)
 */
export interface URLPattern<TContext = Request, TReturn = Response> {
  /**
   * URL pattern string (e.g., `"assets/"`, `"articles/<int:id>/"`,
   * `"posts/<slug:slug>/"`, `"files/<path:rest>"`, or legacy `":id/"`).
   * For `rePath()`, holds the regular expression source string.
   */
  pattern: string;

  /**
   * When `true`, `pattern` is compiled as a regular expression (`rePath()`).
   * @default false
   */
  isRegex?: boolean;

  /** View function to handle requests (mutually exclusive with children) */
  view?: View<TContext, TReturn>;

  /** Nested URL patterns from include() (mutually exclusive with view) */
  children?: URLPattern<TContext, TReturn>[];

  /**
   * Lazily-evaluated nested URL patterns.
   *
   * When set, the resolver and reverse lookup call this function to obtain
   * the current set of children instead of reading a static `children` array.
   * Mutually exclusive with `children` — if both are present `lazyChildren`
   * takes precedence.
   */
  lazyChildren?: () => URLPattern<TContext, TReturn>[];

  /** Named route for reverse URL lookup */
  name?: string;

  /** Application namespace (mirrors Django's `app_name`) */
  appName?: string;

  /** Instance namespace (mirrors Django's `namespace`) */
  namespace?: string;
}

// ============================================================================
// Resolve Types
// ============================================================================

/**
 * Result of resolving a URL to a view.
 *
 * @template TContext - The context type (default: Request for backend)
 * @template TReturn - The return type (default: Response for backend)
 */
export interface ResolveResult<TContext = Request, TReturn = Response> {
  /** The matched view function */
  view: View<TContext, TReturn>;

  /** URL parameters extracted from the path (e.g., `{ id: "123" }`) */
  params: Record<string, string>;

  /** The bare name of the matched route (if defined) */
  name?: string;

  /** The application namespace (`appName`) of the matched route, if any */
  appName?: string;

  /** The full colon-delimited namespace path (e.g. `"blog"` or `"v1:blog"`), if any */
  namespace?: string;

  /**
   * Full namespaced view name (e.g. `"blog:detail"` or `"about"`), matching
   * Django's `ResolverMatch.view_name`.
   */
  viewName?: string;
}

// ============================================================================
// Internal Types
// ============================================================================

/**
 * A compiled URL pattern segment (kept exported for backwards compatibility).
 * @internal
 */
export interface CompiledSegment {
  /** Whether this segment is a parameter (e.g., :id or <int:id>) */
  isParam: boolean;
  /** The segment value (parameter name or literal value) */
  value: string;
  /** Optional path converter name (e.g., "int", "slug", "uuid", "path", "str") */
  converter?: string;
}

/**
 * A compiled URL pattern for efficient matching.
 * @internal
 */
export interface CompiledPattern<TContext = Request, TReturn = Response> {
  /** Original pattern string */
  original: string;
  /** Whether this pattern is a regular expression (`rePath()`) */
  isRegex: boolean;
  /** Compiled RegExp for matching this pattern */
  regex: RegExp;
  /** Compiled segments (for path() patterns) */
  segments: CompiledSegment[];
  /** View function (if leaf pattern) */
  view?: View<TContext, TReturn>;
  /** Nested compiled patterns (if branch pattern) */
  children?: CompiledPattern<TContext, TReturn>[];
  /** Lazily-evaluated nested patterns */
  lazyChildren?: () => URLPattern<TContext, TReturn>[];
  /** Named route */
  name?: string;
  /** Application namespace */
  appName?: string;
  /** Instance namespace */
  namespace?: string;
}
