/**
 * URL resolver, path converters, namespaces, and reverse lookup.
 *
 * Provides Django-style URL resolution (`resolve()`), path converters
 * (`<str:...>`, `<int:...>`, `<slug:...>`, `<uuid:...>`, `<path:...>`),
 * `rePath()` regex routing, `appName`/`namespace` support, and `reverse()`
 * against either explicit patterns or the active `ROOT_URLCONF` (including
 * `lazyChildren`).
 *
 * @module @alexi/core/urls/resolver
 */

import type {
  CompiledPattern,
  CompiledSegment,
  PathConverter,
  ResolveResult,
  URLPattern,
} from "./types.ts";

// ============================================================================
// Built-in & Custom Path Converters (mirrors django.urls.converters)
// ============================================================================

const BUILTIN_CONVERTERS: Record<string, PathConverter> = {
  str: {
    regex: "[^/]+",
    toUrl: (value) => String(value),
  },
  int: {
    regex: "[0-9]+",
    toUrl: (value) => String(value),
  },
  slug: {
    regex: "[-a-zA-Z0-9_]+",
    toUrl: (value) => String(value),
  },
  uuid: {
    regex:
      "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",
    toUrl: (value) => String(value),
  },
  path: {
    regex: ".+",
    toUrl: (value) => String(value),
  },
};

const _customConverters = new Map<string, PathConverter>();

/**
 * Register a custom path converter for use in `path()` routes.
 *
 * Mirrors `django.urls.register_converter()`.
 *
 * @param converter - Converter definition with a `regex` string and optional `toUrl`
 * @param typeName - Name used in `<typeName:param>` placeholders
 */
export function registerConverter(
  converter: PathConverter,
  typeName: string,
): void {
  _customConverters.set(typeName, converter);
  clearRegistryCache();
}

/**
 * Look up a path converter by type name.
 */
export function getConverter(typeName: string): PathConverter | undefined {
  return _customConverters.get(typeName) ?? BUILTIN_CONVERTERS[typeName];
}

// ============================================================================
// Active ROOT_URLCONF Registry
// ============================================================================

let _activeUrlConf: URLPattern<unknown, unknown>[] | null = null;

/**
 * Set the active root URL configuration used by `reverse()` and
 * `CommonMiddleware` when no explicit `urlpatterns` argument is passed.
 *
 * Called automatically by `Application` at startup. Pass `null` to clear.
 */
export function setUrlConf<TContext = Request, TReturn = Response>(
  patterns: URLPattern<TContext, TReturn>[] | null,
): void {
  _activeUrlConf = patterns as URLPattern<unknown, unknown>[] | null;
  clearRegistryCache();
}

/**
 * Retrieve the currently active root URL configuration, or `null` if none is
 * registered.
 */
export function getUrlConf<TContext = Request, TReturn = Response>():
  | URLPattern<TContext, TReturn>[]
  | null {
  return _activeUrlConf as URLPattern<TContext, TReturn>[] | null;
}

// ============================================================================
// Pattern Compilation
// ============================================================================

interface RouteToken {
  type: "literal" | "param";
  value: string;
  converter?: string;
}

/** Escape regex metacharacters in literal path text. */
function _escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Convert Python-style named groups `(?P<name>...)` to JS `(?<name>...)`. */
function _normalizeRegexSource(source: string): string {
  return source.replace(/\(\?P<([a-zA-Z_][a-zA-Z0-9_]*)>/g, "(?<$1>");
}

/**
 * Parse a `path()` route string into literal and parameter tokens.
 *
 * Supports:
 * - Django converter syntax: `<int:id>`, `<slug:slug>`, `<uuid:pk>`,
 *   `<path:rest>`, `<str:name>`, `<name>` (defaults to `str`)
 * - Legacy Alexi syntax: `:id` (at start of string or after `/`, defaults to `str`)
 */
function _tokenizeRoute(route: string): RouteToken[] {
  const clean = route.replace(/^\/+/, "");
  if (clean === "") {
    return [];
  }

  const tokens: RouteToken[] = [];
  // Match either <converter:name>, <name>, or segment-leading :name
  const tokenRegex =
    /<(?:([a-zA-Z_][a-zA-Z0-9_]*):)?([a-zA-Z_][a-zA-Z0-9_]*)>|(?:^|(?<=\/)):([a-zA-Z_][a-zA-Z0-9_]*)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(clean)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({
        type: "literal",
        value: clean.slice(lastIndex, match.index),
      });
    }

    if (match[2] !== undefined) {
      // Django <converter:name> or <name>
      const converterName = match[1] ?? "str";
      if (!getConverter(converterName)) {
        throw new Error(`Unknown URL path converter: '${converterName}'`);
      }
      tokens.push({
        type: "param",
        value: match[2],
        converter: converterName,
      });
    } else if (match[3] !== undefined) {
      // Legacy :name
      tokens.push({
        type: "param",
        value: match[3],
        converter: "str",
      });
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < clean.length) {
    tokens.push({
      type: "literal",
      value: clean.slice(lastIndex),
    });
  }

  return tokens;
}

/**
 * Compile a `path()` route string into a `RegExp` (exact match for leaf
 * patterns, prefix match for branch patterns).
 */
function _compileRouteRegex(route: string, isBranch: boolean): RegExp {
  const tokens = _tokenizeRoute(route);
  const clean = route.replace(/^\/+/, "");

  if (clean === "") {
    return isBranch ? /^/ : /^$/;
  }

  let regexStr = "^";
  for (const token of tokens) {
    if (token.type === "literal") {
      regexStr += _escapeRegex(token.value);
    } else {
      const converter = getConverter(token.converter ?? "str")!;
      regexStr += `(?<${token.value}>${converter.regex})`;
    }
  }

  if (isBranch) {
    // If branch prefix does not end with '/', ensure match ends at '/' or end of string
    if (!clean.endsWith("/")) {
      regexStr += "(?=/|$)";
    }
  } else {
    regexStr += "$";
  }

  return new RegExp(regexStr);
}

/**
 * Compile a `rePath()` pattern string into a `RegExp`.
 */
function _compileRePathRegex(source: string): RegExp {
  return new RegExp(_normalizeRegexSource(source));
}

/**
 * Compile legacy `CompiledSegment[]` representation for metadata / backwards compat.
 */
function _compileSegments(pattern: string): CompiledSegment[] {
  const normalized = pattern.replace(/^\/+|\/+$/g, "");
  if (normalized === "") return [];

  return normalized.split("/").map((segment) => {
    const djangoMatch =
      /^<(?:([a-zA-Z_][a-zA-Z0-9_]*):)?([a-zA-Z_][a-zA-Z0-9_]*)>$/.exec(
        segment,
      );
    if (djangoMatch) {
      return {
        isParam: true,
        value: djangoMatch[2],
        converter: djangoMatch[1] ?? "str",
      };
    }
    if (segment.startsWith(":")) {
      return {
        isParam: true,
        value: segment.slice(1),
        converter: "str",
      };
    }
    return {
      isParam: false,
      value: segment,
    };
  });
}

function compilePatterns<TContext = Request, TReturn = Response>(
  patterns: URLPattern<TContext, TReturn>[],
): CompiledPattern<TContext, TReturn>[] {
  return patterns.map((pattern) => {
    const isBranch = Boolean(
      !pattern.view && (pattern.children || pattern.lazyChildren),
    );
    const isRegex = Boolean(pattern.isRegex);

    return {
      original: pattern.pattern,
      isRegex,
      regex: isRegex
        ? _compileRePathRegex(pattern.pattern)
        : _compileRouteRegex(pattern.pattern, isBranch),
      segments: isRegex ? [] : _compileSegments(pattern.pattern),
      view: pattern.view,
      children: pattern.children && !pattern.lazyChildren
        ? compilePatterns(pattern.children)
        : undefined,
      lazyChildren: pattern.lazyChildren,
      name: pattern.name,
      appName: pattern.appName,
      namespace: pattern.namespace,
    };
  });
}

// ============================================================================
// URL Resolution
// ============================================================================

function matchPattern<TContext = Request, TReturn = Response>(
  remainingPath: string,
  pattern: CompiledPattern<TContext, TReturn>,
  params: Record<string, string>,
  nsPrefix?: string,
  appName?: string,
): ResolveResult<TContext, TReturn> | null {
  const match = pattern.regex.exec(remainingPath);
  if (!match) {
    return null;
  }

  // For branch regex patterns, ensure the match starts at index 0 of remainingPath
  if (!pattern.view && match.index !== 0) {
    return null;
  }

  const newParams: Record<string, string> = {
    ...params,
    ...(match.groups ?? {}),
  };

  // Accumulate namespace and appName context
  const localNs = pattern.namespace ?? pattern.appName;
  const nextNs = localNs
    ? (nsPrefix ? `${nsPrefix}:${localNs}` : localNs)
    : nsPrefix;
  const nextAppName = pattern.appName ?? appName;

  // Leaf pattern (has a view)
  if (pattern.view) {
    const viewName = pattern.name
      ? (nextNs ? `${nextNs}:${pattern.name}` : pattern.name)
      : undefined;

    return {
      view: pattern.view,
      params: newParams,
      name: pattern.name,
      ...(nextAppName !== undefined ? { appName: nextAppName } : {}),
      ...(nextNs !== undefined ? { namespace: nextNs } : {}),
      ...(viewName !== undefined ? { viewName } : {}),
    };
  }

  // Compute remaining path after consuming branch prefix
  let nextRemaining = remainingPath.slice(match[0].length);
  if (
    !pattern.isRegex &&
    pattern.original !== "" &&
    !pattern.original.endsWith("/") &&
    nextRemaining.startsWith("/") &&
    nextRemaining.length > 1
  ) {
    nextRemaining = nextRemaining.slice(1);
  }

  // Lazily-evaluated children take precedence
  if (pattern.lazyChildren) {
    const lazyCompiled = compilePatterns(pattern.lazyChildren());
    for (const child of lazyCompiled) {
      const result = matchPattern(
        nextRemaining,
        child,
        newParams,
        nextNs,
        nextAppName,
      );
      if (result) return result;
    }
    return null;
  }

  // Static children
  if (pattern.children) {
    for (const child of pattern.children) {
      const result = matchPattern(
        nextRemaining,
        child,
        newParams,
        nextNs,
        nextAppName,
      );
      if (result) return result;
    }
  }

  return null;
}

/**
 * Resolve a URL path to a view, parameters, and namespace metadata.
 *
 * Leading slashes are stripped before matching (matching Django's URL
 * dispatcher). Trailing slashes are respected: `path("about/", ...)` matches
 * `"/about/"` and `"about/"`, while `path("about", ...)` matches `"/about"`.
 *
 * @template TContext - The context type (default: Request for backend)
 * @template TReturn - The return type (default: Response for backend)
 * @param url - URL path to resolve (e.g., `"/api/assets/123/"`)
 * @param urlpatterns - Array of URL patterns to match against (defaults to active `ROOT_URLCONF`)
 * @returns `ResolveResult` if matched, `null` otherwise
 */
export function resolve<TContext = Request, TReturn = Response>(
  url: string,
  urlpatterns?: URLPattern<TContext, TReturn>[],
): ResolveResult<TContext, TReturn> | null {
  const patterns = urlpatterns ?? getUrlConf<TContext, TReturn>();
  if (!patterns) {
    return null;
  }

  // Strip query string / fragment if accidentally included, and strip leading slash(es)
  const pathname = url.split(/[?#]/, 1)[0];
  const relPath = pathname.replace(/^\/+/, "");

  const compiled = compilePatterns(patterns);

  for (const pattern of compiled) {
    const result = matchPattern<TContext, TReturn>(relPath, pattern, {});
    if (result) {
      return result;
    }
  }

  return null;
}

// ============================================================================
// URL Reversal
// ============================================================================

interface RouteEntry {
  pattern: string;
  isRegex: boolean;
  tokens: RouteToken[];
  regex?: RegExp;
}

interface RouteRegistry {
  routes: Record<string, RouteEntry>;
  hasLazy: boolean;
}

/** Join a parent prefix pattern and child pattern cleanly. */
function _joinPatterns(prefix: string, child: string): string {
  const cleanPrefix = prefix.replace(/^\/+/, "");
  const cleanChild = child.replace(/^\/+/, "");
  if (!cleanPrefix) return cleanChild;
  if (!cleanChild) return cleanPrefix;
  if (cleanPrefix.endsWith("/")) {
    return cleanPrefix + cleanChild;
  }
  return `${cleanPrefix}/${cleanChild}`;
}

/** Join two regex pattern sources for nested `rePath()` branches. */
function _joinRegexPatterns(prefix: string, child: string): string {
  const p = prefix.replace(/\$$/, "");
  const c = child.replace(/^\^/, "");
  return `${p}${c}`;
}

function buildRouteRegistry<TContext = Request, TReturn = Response>(
  patterns: URLPattern<TContext, TReturn>[],
  prefix: string = "",
  nsPrefix: string = "",
  parentIsRegex = false,
): RouteRegistry {
  const routes: Record<string, RouteEntry> = {};
  let hasLazy = false;

  for (const pattern of patterns) {
    const isRegex = parentIsRegex || Boolean(pattern.isRegex);
    const fullPattern = isRegex
      ? _joinRegexPatterns(prefix, pattern.pattern)
      : _joinPatterns(prefix, pattern.pattern);

    const localNs = pattern.namespace ?? pattern.appName;
    const nextNs = localNs
      ? (nsPrefix ? `${nsPrefix}:${localNs}` : localNs)
      : nsPrefix;

    // Register named route
    if (pattern.name) {
      const fullName = nextNs ? `${nextNs}:${pattern.name}` : pattern.name;
      routes[fullName] = {
        pattern: fullPattern,
        isRegex,
        tokens: isRegex ? [] : _tokenizeRoute(fullPattern),
        regex: isRegex ? _compileRePathRegex(fullPattern) : undefined,
      };
    }

    // Expand lazyChildren or static children recursively
    let childPatterns: URLPattern<TContext, TReturn>[] | undefined;
    if (pattern.lazyChildren) {
      hasLazy = true;
      childPatterns = pattern.lazyChildren();
    } else if (pattern.children) {
      childPatterns = pattern.children;
    }

    if (childPatterns) {
      const childReg = buildRouteRegistry(
        childPatterns,
        fullPattern,
        nextNs,
        isRegex,
      );
      if (childReg.hasLazy) hasLazy = true;
      Object.assign(routes, childReg.routes);
    }
  }

  return { routes, hasLazy };
}

// Cached registry for static pattern trees
let cachedRegistry: RouteRegistry | null = null;
let cachedPatterns: unknown | null = null;

function getRegistry<TContext = Request, TReturn = Response>(
  urlpatterns: URLPattern<TContext, TReturn>[],
): RouteRegistry {
  if (
    cachedPatterns === urlpatterns &&
    cachedRegistry &&
    !cachedRegistry.hasLazy
  ) {
    return cachedRegistry;
  }

  const built = buildRouteRegistry<TContext, TReturn>(urlpatterns);
  if (!built.hasLazy) {
    cachedPatterns = urlpatterns;
    cachedRegistry = built;
  }
  return built;
}

/**
 * Clear the cached route registry.
 *
 * Call this if URL patterns are mutated at runtime.
 */
export function clearRegistryCache(): void {
  cachedRegistry = null;
  cachedPatterns = null;
}

/**
 * Reverse a regex-based `rePath()` route by substituting named capture groups.
 */
function _reverseRegexRoute(
  name: string,
  route: RouteEntry,
  params: Record<string, string | number>,
): string {
  const normalized = _normalizeRegexSource(route.pattern)
    .replace(/^\^/, "")
    .replace(/\$$/, "");

  // Replace top-level named capture groups `(?<param>...)` with provided values
  let result = "";
  let i = 0;
  while (i < normalized.length) {
    if (normalized.startsWith("(?<", i)) {
      const nameEnd = normalized.indexOf(">", i + 3);
      if (nameEnd === -1) break;
      const paramName = normalized.slice(i + 3, nameEnd);
      // Find matching closing paren accounting for nested parens & escapes
      let depth = 1;
      let j = nameEnd + 1;
      while (j < normalized.length && depth > 0) {
        if (normalized[j] === "\\") {
          j += 2;
          continue;
        }
        if (normalized[j] === "(") depth++;
        else if (normalized[j] === ")") depth--;
        j++;
      }
      const value = params[paramName];
      if (value === undefined) {
        throw new Error(
          `Missing required parameter '${paramName}' for route '${name}'`,
        );
      }
      result += String(value);
      i = j;
    } else if (normalized[i] === "\\" && i + 1 < normalized.length) {
      result += normalized[i + 1];
      i += 2;
    } else {
      result += normalized[i];
      i++;
    }
  }

  if (route.regex && !route.regex.test(result)) {
    throw new Error(
      `Reverse for '${name}' with arguments ${
        JSON.stringify(params)
      } did not match pattern '${route.pattern}'`,
    );
  }

  return result ? `/${result.replace(/^\/+/, "")}` : "/";
}

/**
 * Generate a URL from a named route and optional parameters.
 *
 * Supports:
 * - Bare route names (`"about"`, `"asset-detail"`)
 * - Namespaced route names (`"blog:detail"`, `"v1:blog:detail"`)
 * - Active `ROOT_URLCONF` when `urlpatterns` is omitted (Django-style!)
 * - Lazily-evaluated sub-trees (`lazyChildren`)
 * - Path converter validation (`<int:id>`, `<slug:slug>`, `<uuid:pk>`, `<path:rest>`)
 *
 * @template TContext - The context type (default: Request for backend)
 * @template TReturn - The return type (default: Response for backend)
 * @param name - Name of the route (or `"namespace:name"`)
 * @param params - URL parameters to substitute (default `{}`)
 * @param urlpatterns - Optional explicit URL patterns (defaults to active `ROOT_URLCONF`)
 * @returns Generated URL path starting with `/`
 * @throws Error if route name is not found, no URLconf is configured, a required parameter is missing, or a parameter fails converter validation
 */
export function reverse<TContext = Request, TReturn = Response>(
  name: string,
  params: Record<string, string | number> | Array<string | number> = {},
  urlpatterns?: URLPattern<TContext, TReturn>[],
): string {
  const patterns = urlpatterns ?? getUrlConf<TContext, TReturn>();
  if (!patterns) {
    throw new Error(
      `Cannot reverse route '${name}': no urlpatterns provided and no active ROOT_URLCONF configured.`,
    );
  }

  const registry = getRegistry<TContext, TReturn>(patterns);
  const route = registry.routes[name];

  if (!route) {
    throw new Error(`No route found with name: ${name}`);
  }

  // Convert positional arguments array into named param map using route order
  let resolvedParams: Record<string, string | number>;
  if (Array.isArray(params)) {
    resolvedParams = {};
    if (route.isRegex) {
      const normalized = _normalizeRegexSource(route.pattern);
      const groupNames: string[] = [];
      const groupRe = /\(\?<([a-zA-Z_][a-zA-Z0-9_]*)>/g;
      let m: RegExpExecArray | null;
      while ((m = groupRe.exec(normalized)) !== null) {
        groupNames.push(m[1]);
      }
      if (params.length !== groupNames.length) {
        throw new Error(
          `Reverse for '${name}' expected ${groupNames.length} positional argument(s), got ${params.length}`,
        );
      }
      for (let i = 0; i < groupNames.length; i++) {
        resolvedParams[groupNames[i]] = params[i];
      }
    } else {
      const paramTokens = route.tokens.filter((t) => t.type === "param");
      if (params.length !== paramTokens.length) {
        throw new Error(
          `Reverse for '${name}' expected ${paramTokens.length} positional argument(s), got ${params.length}`,
        );
      }
      for (let i = 0; i < paramTokens.length; i++) {
        resolvedParams[paramTokens[i].value] = params[i];
      }
    }
  } else {
    resolvedParams = params;
  }

  if (route.isRegex) {
    return _reverseRegexRoute(name, route, resolvedParams);
  }

  if (route.tokens.length === 0) {
    return "/";
  }

  let built = "";
  for (const token of route.tokens) {
    if (token.type === "literal") {
      built += token.value;
    } else {
      const rawValue = resolvedParams[token.value];
      if (rawValue === undefined) {
        throw new Error(
          `Missing required parameter '${token.value}' for route '${name}'`,
        );
      }

      const converterName = token.converter ?? "str";
      const converter = getConverter(converterName)!;
      const strValue = converter.toUrl
        ? converter.toUrl(rawValue)
        : String(rawValue);

      // Validate value against converter regex
      const validator = new RegExp(`^(?:${converter.regex})$`);
      if (!validator.test(strValue)) {
        throw new Error(
          `Parameter '${token.value}' value '${strValue}' does not match converter '${converterName}' for route '${name}'`,
        );
      }

      built += strValue;
    }
  }

  return built ? `/${built.replace(/^\/+/, "")}` : "/";
}
