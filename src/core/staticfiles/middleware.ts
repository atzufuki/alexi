/**
 * Static Files Middleware
 *
 * Django-style middleware for serving static files.
 * Used in development mode to serve files directly from app directories.
 *
 * In production, static files should be served by a CDN or web server,
 * not by this middleware.
 *
 * @module @alexi/core/staticfiles/middleware
 */

import { resolve, SEPARATOR } from "@std/path";
import { BaseMiddleware } from "../middleware/mod.ts";
import type { MiddlewareClass, NextFunction } from "../middleware/mod.ts";
import { StaticFileFinders } from "./finders.ts";
import { getContentType } from "./storage.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Options for static file serving
 */
export interface StaticServeOptions {
  /**
   * Installed apps list
   */
  installedApps: string[];

  /**
   * Map of app names to their paths
   */
  appPaths: Record<string, string>;

  /**
   * Additional static files directories (like STATICFILES_DIRS)
   */
  staticFilesDirs?: string[];

  /**
   * Project root directory
   */
  projectRoot?: string;

  /**
   * STATIC_URL prefix
   * @default "/static/"
   */
  staticUrl?: string;

  /**
   * STATIC_ROOT for production
   */
  staticRoot?: string;

  /**
   * Debug mode (development)
   */
  debug?: boolean;

  /**
   * Cache control header for development
   * @default "no-cache"
   */
  devCacheControl?: string;

  /**
   * Cache control header for production (immutable files like chunks)
   * @default "public, max-age=31536000, immutable"
   */
  prodImmutableCacheControl?: string;

  /**
   * Cache control header for production (mutable files)
   * @default "public, max-age=86400"
   */
  prodCacheControl?: string;

  /**
   * Value for the `Service-Worker-Allowed` response header sent on Service
   * Worker script responses (e.g. `worker.js`, `sw.js`).
   *
   * Allows Service Workers served under `/static/<app>/worker.js` to register
   * with root scope (`{ scope: "/" }`). Set to `false` to disable.
   *
   * @default "/"
   */
  serviceWorkerAllowed?: string | false;
}

// =============================================================================
// Static Files View
// =============================================================================

/**
 * Create a view function for serving static files
 *
 * Returns a view that can be used in URL patterns to serve static files.
 *
 * @example
 * ```ts
 * import { staticServe } from "@alexi/staticfiles";
 *
 * const serveStatic = staticServe({
 *   installedApps: settings.INSTALLED_APPS,
 *   appPaths: settings.APP_PATHS,
 *   debug: settings.DEBUG,
 * });
 *
 * // In URL patterns
 * path("static/<path:path>", serveStatic)
 * ```
 */
export function staticServe(
  options: StaticServeOptions,
): (request: Request, params?: Record<string, string>) => Promise<Response> {
  const {
    installedApps,
    appPaths,
    staticFilesDirs,
    projectRoot = Deno.cwd(),
    staticUrl = "/static/",
    staticRoot,
    debug = false,
    devCacheControl = "no-cache",
    prodImmutableCacheControl = "public, max-age=31536000, immutable",
    prodCacheControl = "public, max-age=86400",
    serviceWorkerAllowed = "/",
  } = options;

  // Create finders for development mode
  const finders = StaticFileFinders.fromSettings({
    installedApps,
    appPaths,
    staticFilesDirs,
    projectRoot,
  });

  // mtime-validated cache for STATIC_ROOT/staticfiles.json (non-debug mode)
  let rootManifestCache:
    | { mtimeMs: number; files: Record<string, string> }
    | null = null;

  async function readRootManifest(
    rootDir: string,
  ): Promise<Record<string, string>> {
    const manifestPath = resolve(rootDir, "staticfiles.json");
    try {
      const stat = await Deno.stat(manifestPath);
      if (!stat.isFile) {
        rootManifestCache = null;
        return {};
      }
      const mtimeMs = stat.mtime?.getTime() ?? 0;
      if (rootManifestCache && rootManifestCache.mtimeMs === mtimeMs) {
        return rootManifestCache.files;
      }
      const raw = await Deno.readTextFile(manifestPath);
      const parsed = JSON.parse(raw) as {
        version?: number;
        files?: Record<string, string>;
      };
      const files = parsed.version === 1 && typeof parsed.files === "object" &&
          parsed.files !== null && !Array.isArray(parsed.files)
        ? parsed.files
        : {};
      rootManifestCache = { mtimeMs, files };
      return files;
    } catch {
      rootManifestCache = null;
      return {};
    }
  }

  return async (
    request: Request,
    params?: Record<string, string>,
  ): Promise<Response> => {
    // Get the file path from params or URL
    let filePath = params?.path ?? "";

    if (!filePath) {
      const url = new URL(request.url);
      const pathname = url.pathname;

      // Extract path from URL if using STATIC_URL prefix
      if (pathname.startsWith(staticUrl)) {
        filePath = pathname.slice(staticUrl.length);
      } else {
        filePath = pathname.slice(1); // Remove leading slash
      }
    }

    // Prevent path traversal (reject .. segments, null bytes, encoded traversal)
    const cleanPath = safeRelativePath(filePath);

    if (!cleanPath) {
      return new Response("Not Found", { status: 404 });
    }

    // Try to serve the file
    let absolutePath: string | null = null;

    if (debug) {
      // Development: use finders to locate file in app directories
      const result = await finders.find(cleanPath);
      if (result) {
        absolutePath = result.path;
      }
    } else if (staticRoot) {
      // Production: serve from STATIC_ROOT with containment check.
      // Try direct path first, then resolve unhashed logical paths via
      // STATIC_ROOT/staticfiles.json (e.g. for SW-rendered HTML or direct requests).
      const directPath = safeJoin(staticRoot, cleanPath);
      if (directPath && await isRegularFile(directPath)) {
        absolutePath = directPath;
      } else {
        const manifest = await readRootManifest(staticRoot);
        if (
          Object.hasOwn(manifest, cleanPath) &&
          typeof manifest[cleanPath] === "string"
        ) {
          absolutePath = safeJoin(staticRoot, manifest[cleanPath]);
        }
      }
    }

    if (!absolutePath) {
      return new Response("Not Found", { status: 404 });
    }

    // Read the file
    let content: Uint8Array;
    try {
      content = await Deno.readFile(absolutePath);
    } catch {
      return new Response("Not Found", { status: 404 });
    }

    // Determine content type
    const contentType = getContentType(cleanPath);

    // Determine cache control
    let cacheControl: string;
    if (debug) {
      cacheControl = devCacheControl;
    } else {
      // Chunks with hashes can be cached forever
      const isImmutable = cleanPath.includes("/chunks/") ||
        (cleanPath.includes("-") && cleanPath.match(/\.[a-f0-9]{8,}\./));
      cacheControl = isImmutable ? prodImmutableCacheControl : prodCacheControl;
    }

    // Build response headers
    const headers = new Headers({
      "Content-Type": contentType,
      "Content-Length": content.length.toString(),
      "Cache-Control": cacheControl,
    });

    if (serviceWorkerAllowed !== false && isServiceWorkerPath(cleanPath)) {
      headers.set("Service-Worker-Allowed", serviceWorkerAllowed);
    }

    // Handle conditional requests (ETag)
    const etag = generateETag(content);
    headers.set("ETag", etag);

    const ifNoneMatch = request.headers.get("If-None-Match");
    if (ifNoneMatch === etag) {
      return new Response(null, { status: 304, headers });
    }

    return new Response(content as unknown as BodyInit, {
      status: 200,
      headers,
    });
  };
}

// =============================================================================
// StaticFilesMiddleware — class-based
// =============================================================================

/**
 * Django-style class-based middleware for serving static files.
 *
 * Intercepts requests to `STATIC_URL` and serves files from app
 * `static/` directories (development) or `STATIC_ROOT` (production).
 * Requests to other paths are forwarded to the next layer.
 *
 * Use the {@link staticFilesMiddleware} factory for a one-liner.
 *
 * @example Using the factory (recommended)
 * ```ts
 * import { staticFilesMiddleware } from "@alexi/staticfiles";
 *
 * export const MIDDLEWARE = [
 *   staticFilesMiddleware({
 *     installedApps: settings.INSTALLED_APPS,
 *     appPaths: settings.APP_PATHS,
 *     staticUrl: settings.STATIC_URL,
 *     debug: settings.DEBUG,
 *   }),
 * ];
 * ```
 */
export class StaticFilesMiddleware extends BaseMiddleware {
  /** Resolved static file serving options. */
  protected options: StaticServeOptions;
  /** Resolved STATIC_URL prefix. */
  protected staticUrl: string;
  /** Inner static serve function. */
  protected serveStatic: (
    request: Request,
    params?: Record<string, string>,
  ) => Promise<Response>;

  /**
   * Create a new StaticFilesMiddleware.
   *
   * @param getResponse The next layer in the middleware chain.
   * @param options Static file serving options.
   */
  constructor(getResponse: NextFunction, options: StaticServeOptions) {
    super(getResponse);
    this.options = options;
    this.staticUrl = options.staticUrl ?? "/static/";
    this.serveStatic = staticServe(options);
  }

  /**
   * Serve static files or forward to the next layer.
   *
   * @param request The incoming HTTP request.
   */
  override async call(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (!pathname.startsWith(this.staticUrl)) {
      return this.getResponse(request);
    }

    const filePath = pathname.slice(this.staticUrl.length);

    if (!filePath) {
      return this.getResponse(request);
    }

    // Reject path traversal attempts directly without forwarding downstream
    if (safeRelativePath(filePath) === null) {
      return new Response("Not Found", { status: 404 });
    }

    const response = await this.serveStatic(request, { path: filePath });

    if (response.status === 404) {
      return this.getResponse(request);
    }

    return response;
  }
}

// =============================================================================
// Middleware factory (backwards compatible + options passing)
// =============================================================================

/**
 * Create a static files middleware class configured with the given options.
 *
 * Returns a {@link MiddlewareClass} (constructor) that can be added directly
 * to the `MIDDLEWARE` setting.
 *
 * @param options - Static file serving options.
 * @returns A middleware class constructor configured with the given options.
 *
 * @example
 * ```ts
 * import { staticFilesMiddleware } from "@alexi/staticfiles";
 *
 * export const MIDDLEWARE = [
 *   staticFilesMiddleware({
 *     installedApps: settings.INSTALLED_APPS,
 *     appPaths: settings.APP_PATHS,
 *     staticUrl: settings.STATIC_URL,
 *     debug: settings.DEBUG,
 *   }),
 * ];
 * ```
 */
export function staticFilesMiddleware(
  options: StaticServeOptions,
): MiddlewareClass {
  return class extends StaticFilesMiddleware {
    constructor(getResponse: NextFunction) {
      super(getResponse, options);
    }
  };
}

// =============================================================================
// Bundle Serving (Development)
// =============================================================================

/**
 * Create middleware for serving bundled files directly (without /static/ prefix)
 *
 * In development, bundle.js and bundle.css are often served from root.
 * This middleware handles those requests.
 *
 * @example
 * ```ts
 * const bundleMiddleware = serveBundleMiddleware({
 *   installedApps: settings.INSTALLED_APPS,
 *   appPaths: settings.APP_PATHS,
 *   bundleFiles: ["bundle.js", "bundle.css", "chunks/"],
 * });
 * ```
 */
export function serveBundleMiddleware(options: {
  installedApps: string[];
  appPaths: Record<string, string>;
  projectRoot?: string;
  /**
   * Files/directories to serve from root
   * @default ["bundle.js", "bundle.css", "bundle.js.map", "chunks/"]
   */
  bundleFiles?: string[];
  debug?: boolean;
}): (request: Request, next: () => Promise<Response>) => Promise<Response> {
  const {
    installedApps,
    appPaths,
    projectRoot = Deno.cwd(),
    bundleFiles = ["bundle.js", "bundle.css", "bundle.js.map", "chunks/"],
    debug = true,
  } = options;

  const finders = StaticFileFinders.fromSettings({
    installedApps,
    appPaths,
    projectRoot,
  });

  return async (
    request: Request,
    next: () => Promise<Response>,
  ): Promise<Response> => {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Check if this is a bundle file request
    const isBundleRequest = bundleFiles.some((file) => {
      if (file.endsWith("/")) {
        // Directory match (e.g., "chunks/")
        return pathname.startsWith(`/${file}`) ||
          pathname.startsWith(`/${file.slice(0, -1)}`);
      }
      return pathname === `/${file}`;
    });

    if (!isBundleRequest) {
      return next();
    }

    // Remove leading slash and validate against traversal
    const rawFilePath = pathname.slice(1);
    const filePath = safeRelativePath(rawFilePath);
    if (!filePath) {
      return new Response("Not Found", { status: 404 });
    }

    // Try to find the file in each app's static directory
    for (const appName of installedApps) {
      const appPath = appPaths[appName];
      if (!appPath) continue;

      // Try app-namespaced path first: static/app-name/bundle.js
      const namespacedPath = `${appName}/${filePath}`;
      const result = await finders.find(namespacedPath);

      if (result) {
        try {
          const content = await Deno.readFile(result.path);
          const contentType = getContentType(filePath);

          return new Response(content, {
            status: 200,
            headers: {
              "Content-Type": contentType,
              "Cache-Control": debug
                ? "no-cache, no-store, must-revalidate"
                : "public, max-age=86400",
              ...(debug ? { Pragma: "no-cache", Expires: "0" } : {}),
            },
          });
        } catch {
          // Continue to next app
        }
      }
    }

    return next();
  };
}

// =============================================================================
// MediaFilesMiddleware — user-uploaded file serving (MEDIA_ROOT / MEDIA_URL)
// =============================================================================

/**
 * Configuration options for {@link MediaFilesMiddleware} and
 * {@link mediaFilesMiddleware}.
 *
 * @category Media
 */
export interface MediaServeOptions {
  /**
   * Absolute filesystem path to the directory holding uploaded files.
   *
   * Mirrors Django's `MEDIA_ROOT` setting.
   */
  mediaRoot: string;

  /**
   * URL prefix used to access uploaded files.
   *
   * Must include a trailing slash. Mirrors Django's `MEDIA_URL` setting.
   *
   * @default "/media/"
   */
  mediaUrl?: string;

  /**
   * Cache-Control header sent with each media response.
   *
   * @default "private, no-cache"
   */
  cacheControl?: string;
}

/**
 * Serve a single user-uploaded file from `mediaRoot`.
 *
 * Handles `If-None-Match` / ETag conditional requests and returns `404` for
 * missing or empty paths. Path traversal segments are stripped before the file
 * is resolved, so the resolved path always stays within `mediaRoot`.
 *
 * @param mediaRoot - Absolute filesystem path to the uploads directory.
 * @param filePath  - Relative file path extracted from the request URL.
 * @param request   - The original HTTP request (used for ETag negotiation).
 * @param cacheControl - Optional Cache-Control header value.
 * @returns A `Response` with the file contents, `304 Not Modified`, or `404 Not Found`.
 *
 * @category Media
 *
 * @example
 * ```ts
 * const res = await mediaServe("/var/media", "avatars/user-1.png", request);
 * ```
 */
export async function mediaServe(
  mediaRoot: string,
  filePath: string,
  request: Request,
  cacheControl = "private, no-cache",
): Promise<Response> {
  const clean = safeRelativePath(filePath);
  if (!clean) {
    return new Response("Not Found", { status: 404 });
  }

  const absolutePath = safeJoin(mediaRoot, clean);
  if (!absolutePath) {
    return new Response("Not Found", { status: 404 });
  }

  let content: Uint8Array;
  try {
    content = await Deno.readFile(absolutePath);
  } catch {
    return new Response("Not Found", { status: 404 });
  }

  const contentType = getContentType(clean);
  const etag = generateETag(content);

  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch === etag) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, "Cache-Control": cacheControl },
    });
  }

  return new Response(content as unknown as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": content.length.toString(),
      "Cache-Control": cacheControl,
      ETag: etag,
    },
  });
}

/**
 * Django-style class-based middleware for serving user-uploaded media files.
 *
 * Intercepts requests whose path starts with `MEDIA_URL` and reads the
 * corresponding file from `MEDIA_ROOT`. Requests that do not match, or for
 * which no file is found, are forwarded to the next middleware layer unchanged.
 *
 * **Development only.** In production, media files should be served by a
 * dedicated web server or cloud storage service.
 *
 * Use the {@link mediaFilesMiddleware} factory for a one-liner.
 *
 * @example
 * ```ts
 * import { MediaFilesMiddleware } from "@alexi/staticfiles";
 *
 * export const MIDDLEWARE = [
 *   class extends MediaFilesMiddleware {
 *     constructor(next: NextFunction) {
 *       super(next, { mediaRoot: "./media", mediaUrl: "/media/" });
 *     }
 *   },
 * ];
 * ```
 *
 * @category Media
 */
export class MediaFilesMiddleware extends BaseMiddleware {
  /** Resolved options for media file serving. */
  protected mediaOptions: Required<MediaServeOptions>;

  /**
   * Create a new MediaFilesMiddleware.
   *
   * @param getResponse - The next layer in the middleware chain.
   * @param options     - Media file serving options.
   */
  constructor(getResponse: NextFunction, options: MediaServeOptions) {
    super(getResponse);
    this.mediaOptions = {
      mediaRoot: options.mediaRoot,
      mediaUrl: options.mediaUrl ?? "/media/",
      cacheControl: options.cacheControl ?? "private, no-cache",
    };
  }

  /**
   * Serve media files or forward to the next middleware layer.
   *
   * @param request - The incoming HTTP request.
   */
  override async call(request: Request): Promise<Response> {
    const { mediaRoot, mediaUrl, cacheControl } = this.mediaOptions;
    const pathname = new URL(request.url).pathname;

    if (!pathname.startsWith(mediaUrl)) {
      return this.getResponse(request);
    }

    const filePath = pathname.slice(mediaUrl.length);

    if (!filePath) {
      return this.getResponse(request);
    }

    // Reject path traversal attempts directly without forwarding downstream
    if (safeRelativePath(filePath) === null) {
      return new Response("Not Found", { status: 404 });
    }

    const response = await mediaServe(
      mediaRoot,
      filePath,
      request,
      cacheControl,
    );

    if (response.status === 404) {
      return this.getResponse(request);
    }

    return response;
  }
}

/**
 * Create a media files middleware class configured with the given options.
 *
 * Returns a {@link MiddlewareClass} constructor that can be added directly
 * to the `MIDDLEWARE` setting. This is the preferred way to enable media file
 * serving during development.
 *
 * @param options - Media file serving options.
 * @returns A middleware class constructor configured with the given options.
 *
 * @category Media
 *
 * @example
 * ```ts
 * import { mediaFilesMiddleware } from "@alexi/staticfiles";
 *
 * export const MIDDLEWARE = [
 *   mediaFilesMiddleware({ mediaRoot: "./media", mediaUrl: "/media/" }),
 * ];
 * ```
 */
export function mediaFilesMiddleware(
  options: MediaServeOptions,
): MiddlewareClass {
  return class extends MediaFilesMiddleware {
    constructor(getResponse: NextFunction) {
      super(getResponse, options);
    }
  };
}

// =============================================================================
// Utility Functions
// =============================================================================

/**
 * Validate and normalize a URL-derived relative file path, returning `null` on
 * any path traversal attempt (raw or percent-encoded `..`, backslashes, null
 * bytes, or drive-letter prefixes).
 */
function safeRelativePath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes("\0")) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }

  if (decoded.includes("\0")) return null;

  for (const candidate of [rawPath, decoded]) {
    const forward = candidate.replace(/\\/g, "/");
    if (/^[A-Za-z]:/.test(forward)) return null;
    for (const seg of forward.split("/")) {
      if (seg === ".." || /^[A-Za-z]:/.test(seg)) {
        return null;
      }
    }
  }

  const cleanSegments = decoded
    .replace(/\\/g, "/")
    .split("/")
    .filter((seg) => seg !== "" && seg !== ".");

  if (cleanSegments.length === 0) return null;
  return cleanSegments.join("/");
}

/**
 * Safely join `rootDir` and a validated relative path, ensuring the resulting
 * path is strictly contained within `rootDir`.
 *
 * Returns `null` if the path escapes `rootDir` or equals `rootDir` itself.
 */
function safeJoin(rootDir: string, relativePath: string): string | null {
  const clean = safeRelativePath(relativePath);
  if (!clean) return null;

  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(resolvedRoot, clean);
  const prefix = resolvedRoot.endsWith(SEPARATOR)
    ? resolvedRoot
    : `${resolvedRoot}${SEPARATOR}`;

  if (resolvedTarget === resolvedRoot || !resolvedTarget.startsWith(prefix)) {
    return null;
  }

  return resolvedTarget;
}

/**
 * Return `true` when the given static asset path refers to a Service Worker
 * JavaScript entrypoint (e.g. `worker.js`, `sw.js`, `service-worker.js`).
 */
function isServiceWorkerPath(filePath: string): boolean {
  const filename = filePath.split("/").pop() ?? filePath;
  if (!/\.(m?js)$/i.test(filename)) {
    return false;
  }
  const base = filename.replace(/\.(m?js)$/i, "").toLowerCase();
  return base === "sw" || base.includes("worker");
}

/**
 * Return `true` when `path` exists and is a regular file.
 */
async function isRegularFile(path: string): Promise<boolean> {
  try {
    const stat = await Deno.stat(path);
    return stat.isFile;
  } catch {
    return false;
  }
}

/**
 * Generate a simple ETag from content
 */
function generateETag(content: Uint8Array): string {
  const size = content.length;
  const first = content.length > 0 ? content[0] : 0;
  const last = content.length > 0 ? content[content.length - 1] : 0;
  const mid = content.length > 1 ? content[Math.floor(content.length / 2)] : 0;
  const hash = (((size * 31 + first) * 31 + last) * 31 + mid) >>> 0;
  return `"${hash.toString(16)}"`;
}
