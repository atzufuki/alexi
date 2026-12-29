/**
 * Alexi URLs - Path, RePath, and Include Functions
 *
 * Provides Django-style `path()`, `rePath()`, and `include()` functions with
 * path converters (`<int:id>`, `<slug:slug>`, `<uuid:pk>`, `<path:rest>`),
 * regex routes, and `appName` / `namespace` support.
 *
 * @module @alexi/core/urls/path
 */

import type {
  IncludedURLConf,
  URLConfModule,
  URLPattern,
  URLPatternOptions,
  View,
} from "./types.ts";

// ============================================================================
// Helpers
// ============================================================================

/** Check if a value is an `IncludedURLConf` returned by `include()`. */
function _isIncludedURLConf<TContext, TReturn>(
  value: unknown,
): value is IncludedURLConf<TContext, TReturn> {
  return (
    typeof value === "object" &&
    value !== null &&
    "__included" in value &&
    (value as IncludedURLConf).__included === true
  );
}

/** Check if a value is a `URLConfModule` (`{ urlpatterns: URLPattern[], appName?: string }`). */
function _isURLConfModule<TContext, TReturn>(
  value: unknown,
): value is URLConfModule<TContext, TReturn> {
  return (
    typeof value === "object" &&
    value !== null &&
    "urlpatterns" in value &&
    Array.isArray((value as URLConfModule).urlpatterns)
  );
}

// ============================================================================
// path() function
// ============================================================================

/**
 * Create a URL pattern that maps a route to a view function or included
 * sub-patterns.
 *
 * Supports Django path converters (`<str:name>`, `<int:id>`, `<slug:slug>`,
 * `<uuid:pk>`, `<path:rest>`, `<name>`) as well as legacy `:param` syntax.
 *
 * @example Path converters
 * ```ts
 * import { path } from "@alexi/core/urls";
 *
 * const urlpatterns = [
 *   path("articles/<int:id>/", articleDetail, { name: "article-detail" }),
 *   path("posts/<slug:slug>/", postDetail, { name: "post-detail" }),
 *   path("items/<uuid:pk>/", itemDetail, { name: "item-detail" }),
 *   path("files/<path:rest>", serveFile, { name: "serve-file" }),
 * ];
 * ```
 *
 * @example Namespaced include
 * ```ts
 * import { path, include } from "@alexi/core/urls";
 * import * as blogUrls from "./blog/urls.ts"; // exports `appName = "blog"` & `urlpatterns`
 *
 * const urlpatterns = [
 *   path("blog/", include(blogUrls)),
 *   path("news/", include(blogUrls, "news")),
 * ];
 * ```
 */
export function path<TContext = Request, TReturn = Response>(
  route: string,
  view:
    | View<TContext, TReturn>
    | URLPattern<TContext, TReturn>[]
    | IncludedURLConf<TContext, TReturn>,
  options?: URLPatternOptions,
): URLPattern<TContext, TReturn> {
  // Included URLConf with namespace metadata
  if (_isIncludedURLConf<TContext, TReturn>(view)) {
    const appName = options?.appName ?? view.appName;
    const namespace = options?.namespace ?? view.namespace ?? appName;
    return {
      pattern: route,
      children: view.patterns,
      name: options?.name,
      appName,
      namespace,
    };
  }

  // Plain array of URLPatterns (from include(patterns))
  if (Array.isArray(view)) {
    const appName = options?.appName;
    const namespace = options?.namespace ?? appName;
    return {
      pattern: route,
      children: view,
      name: options?.name,
      appName,
      namespace,
    };
  }

  // Leaf view function
  return {
    pattern: route,
    view: view as View<TContext, TReturn>,
    name: options?.name,
  };
}

// ============================================================================
// rePath() function
// ============================================================================

/**
 * Create a regex-based URL pattern (mirrors Django's `django.urls.re_path`).
 *
 * Accepts either a `RegExp` or regex pattern string. Supports both JavaScript
 * named capture groups `(?<year>[0-9]{4})` and Python-style named capture
 * groups `(?P<year>[0-9]{4})`.
 *
 * @example
 * ```ts
 * import { rePath } from "@alexi/core/urls";
 *
 * const urlpatterns = [
 *   rePath(/^articles\/(?<year>[0-9]{4})\/$/, yearArchive, { name: "year-archive" }),
 *   rePath("^articles/(?P<year>[0-9]{4})/(?P<month>[0-9]{2})/$", monthArchive, { name: "month-archive" }),
 * ];
 * ```
 */
export function rePath<TContext = Request, TReturn = Response>(
  route: string | RegExp,
  view:
    | View<TContext, TReturn>
    | URLPattern<TContext, TReturn>[]
    | IncludedURLConf<TContext, TReturn>,
  options?: URLPatternOptions,
): URLPattern<TContext, TReturn> {
  const patternSource = route instanceof RegExp ? route.source : route;

  if (_isIncludedURLConf<TContext, TReturn>(view)) {
    const appName = options?.appName ?? view.appName;
    const namespace = options?.namespace ?? view.namespace ?? appName;
    return {
      pattern: patternSource,
      isRegex: true,
      children: view.patterns,
      name: options?.name,
      appName,
      namespace,
    };
  }

  if (Array.isArray(view)) {
    const appName = options?.appName;
    const namespace = options?.namespace ?? appName;
    return {
      pattern: patternSource,
      isRegex: true,
      children: view,
      name: options?.name,
      appName,
      namespace,
    };
  }

  return {
    pattern: patternSource,
    isRegex: true,
    view: view as View<TContext, TReturn>,
    name: options?.name,
  };
}

// ============================================================================
// include() function
// ============================================================================

/**
 * Include nested URL patterns under a common prefix (plain array, no namespace).
 */
export function include<TContext = Request, TReturn = Response>(
  patterns: URLPattern<TContext, TReturn>[],
): URLPattern<TContext, TReturn>[];

/**
 * Include nested URL patterns with an `appName` / `namespace`.
 */
export function include<TContext = Request, TReturn = Response>(
  patterns: URLPattern<TContext, TReturn>[],
  namespaceOrOptions: string | { appName?: string; namespace?: string },
): IncludedURLConf<TContext, TReturn>;

/**
 * Include a URLconf module object (`{ urlpatterns, appName? }`), optionally
 * overriding the instance `namespace`.
 */
export function include<TContext = Request, TReturn = Response>(
  urlModule: URLConfModule<TContext, TReturn>,
  namespace?: string,
): IncludedURLConf<TContext, TReturn>;

/**
 * Create a URL pattern that includes nested patterns under a prefix.
 */
export function include<TContext = Request, TReturn = Response>(
  route: string,
  patterns: URLPattern<TContext, TReturn>[],
  options?: URLPatternOptions,
): URLPattern<TContext, TReturn>;

// Implementation
export function include<TContext = Request, TReturn = Response>(
  routeOrPatternsOrModule:
    | string
    | URLPattern<TContext, TReturn>[]
    | URLConfModule<TContext, TReturn>,
  secondArg?:
    | URLPattern<TContext, TReturn>[]
    | string
    | { appName?: string; namespace?: string },
  options?: URLPatternOptions,
):
  | URLPattern<TContext, TReturn>
  | URLPattern<TContext, TReturn>[]
  | IncludedURLConf<TContext, TReturn> {
  // Overload: include(urlModule, namespace?)
  if (_isURLConfModule<TContext, TReturn>(routeOrPatternsOrModule)) {
    const appName = routeOrPatternsOrModule.appName;
    const namespace = typeof secondArg === "string" ? secondArg : appName;
    return {
      __included: true,
      patterns: routeOrPatternsOrModule.urlpatterns,
      appName,
      namespace,
    };
  }

  // Overload: include(patterns) or include(patterns, namespaceOrOptions)
  if (Array.isArray(routeOrPatternsOrModule)) {
    if (secondArg === undefined) {
      return routeOrPatternsOrModule;
    }
    if (typeof secondArg === "string") {
      return {
        __included: true,
        patterns: routeOrPatternsOrModule,
        appName: secondArg,
        namespace: secondArg,
      };
    }
    const opts = secondArg as { appName?: string; namespace?: string };
    return {
      __included: true,
      patterns: routeOrPatternsOrModule,
      appName: opts.appName,
      namespace: opts.namespace ?? opts.appName,
    };
  }

  // Overload: include(route, patterns, options?)
  const route = routeOrPatternsOrModule;
  const patterns = secondArg as URLPattern<TContext, TReturn>[];
  const appName = options?.appName;
  const namespace = options?.namespace ?? appName;

  return {
    pattern: route,
    children: patterns,
    name: options?.name,
    appName,
    namespace,
  };
}

// ============================================================================
// Helper: Create path with include
// ============================================================================

/**
 * Convenience function to create a path that includes nested patterns.
 */
export function pathInclude<TContext = Request, TReturn = Response>(
  route: string,
  patterns: URLPattern<TContext, TReturn>[],
  options?: URLPatternOptions,
): URLPattern<TContext, TReturn> {
  const appName = options?.appName;
  const namespace = options?.namespace ?? appName;
  return {
    pattern: route,
    children: patterns,
    name: options?.name,
    appName,
    namespace,
  };
}
