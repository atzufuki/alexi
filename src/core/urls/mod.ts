/**
 * Alexi's Django-style URL dispatcher.
 *
 * `@alexi/core/urls` defines the routing primitives used across the framework:
 * `path()` with Django path converters (`<int:id>`, `<slug:slug>`,
 * `<uuid:pk>`, `<path:rest>`), `rePath()` for regex routes, `include()` with
 * `appName` / `namespace` support, `resolve()` for matching requests to views,
 * `reverse()` against explicit patterns or the active `ROOT_URLCONF`
 * (including `lazyChildren`), and `redirect()` returning HTTP 301/302
 * `Response` objects.
 *
 * @module @alexi/core/urls
 */

// ============================================================================
// Types
// ============================================================================

export type {
  CompiledPattern,
  CompiledSegment,
  IncludedURLConf,
  PathConverter,
  ResolveResult,
  URLConfModule,
  URLPattern,
  URLPatternOptions,
  View,
} from "./types.ts";

export type { RedirectOptions, RedirectResponse } from "./redirect.ts";

// ============================================================================
// Path, RePath, and Include
// ============================================================================

export { include, path, pathInclude, rePath } from "./path.ts";

// ============================================================================
// Resolver & Converters
// ============================================================================

export {
  clearRegistryCache,
  getConverter,
  getUrlConf,
  registerConverter,
  resolve,
  reverse,
  setUrlConf,
} from "./resolver.ts";

// ============================================================================
// Redirect
// ============================================================================

export { isRedirectResponse, redirect } from "./redirect.ts";
