/**
 * Static File Storage
 *
 * Django-style storage backend for static files, unified onto
 * `@alexi/core/storage`'s {@link Storage} / {@link FileSystemStorage} base
 * hierarchy so it plugs directly into Django 4.2+ `STORAGES.staticfiles`.
 *
 * @module @alexi/core/staticfiles/storage
 */

import {
  FileSystemStorage,
  type FileSystemStorageOptions,
} from "../storage/backends/filesystem.ts";
import { conf, isSettingsConfigured } from "../conf.ts";
import { globalAppDirectoriesFinder } from "./finders.ts";

export { FileSystemStorage, type FileSystemStorageOptions };

// =============================================================================
// Types
// =============================================================================

/**
 * Content types by file extension
 */
const CONTENT_TYPES: Record<string, string> = {
  // Web
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",

  // Images
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  avif: "image/avif",

  // Fonts
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",

  // Documents
  txt: "text/plain; charset=utf-8",
  xml: "application/xml",
  pdf: "application/pdf",

  // Audio/Video
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  webm: "video/webm",
  ogg: "audio/ogg",
  wav: "audio/wav",

  // Archives
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",

  // Data
  csv: "text/csv; charset=utf-8",
  wasm: "application/wasm",
};

/**
 * Static file with content and metadata
 */
export interface StaticFile {
  /** File content as Uint8Array */
  content: Uint8Array;
  /** Content-Type header value */
  contentType: string;
  /** File size in bytes */
  size: number;
  /** Last modified date (if available) */
  lastModified?: Date;
  /** ETag for caching (if available) */
  etag?: string;
}

/**
 * Options for {@link StaticFilesStorage}.
 *
 * Accepts either `@alexi/core/storage`'s `location`/`baseUrl` names or
 * legacy `baseDir`/`urlPrefix` aliases. Defaults to `STATIC_ROOT` /
 * `STATIC_URL` from active settings when omitted.
 */
export interface StorageOptions {
  /** Base directory for static files (preferred, mirrors FileSystemStorage) */
  location?: string;
  /** URL prefix (e.g., "/static/", preferred, mirrors FileSystemStorage) */
  baseUrl?: string;
  /** Legacy alias for `location` */
  baseDir?: string;
  /** Legacy alias for `baseUrl` */
  urlPrefix?: string;
  /** Whether saving overwrites existing files (defaults to `true` for static files) */
  allowOverwrite?: boolean;
  /** Whether running in debug/development mode */
  debug?: boolean;
}

/**
 * Static file storage interface (for backwards-compatible structural typing).
 */
export interface StaticFileStorage {
  /** Read a static file by path */
  read(path: string): Promise<StaticFile | null>;
  /** Check if a file exists */
  exists(path: string): Promise<boolean>;
  /** Get the URL for a static file */
  url(path: string): Promise<string>;
}

// =============================================================================
// StaticFilesStorage (Unified onto @alexi/core/storage FileSystemStorage)
// =============================================================================

/**
 * Django-style static files storage backed by `@alexi/core/storage`'s
 * {@link FileSystemStorage} (and therefore a subclass of {@link Storage}).
 *
 * Inherits path-traversal protection (`safeJoin`), `save()`, `open()`,
 * `delete()`, `exists()`, `url()`, `size()`, `listdir()`, and `getMetadata()`,
 * and adds a convenience {@link read} method returning a {@link StaticFile}
 * with content type and ETag metadata.
 *
 * Can be placed directly in `STORAGES.staticfiles`:
 * ```ts
 * import { StaticFilesStorage } from "@alexi/core/staticfiles";
 *
 * export const STORAGES = {
 *   staticfiles: new StaticFilesStorage({
 *     location: "./static",
 *     baseUrl: "/static/",
 *   }),
 * };
 * ```
 */
export class StaticFilesStorage extends FileSystemStorage
  implements StaticFileStorage {
  private readonly debug: boolean | undefined;
  private manifestCache:
    | { mtimeMs: number; files: Record<string, string> }
    | null = null;

  constructor(options: StorageOptions = {}) {
    const defaultLocation = isSettingsConfigured()
      ? (conf.STATIC_ROOT ?? "./static")
      : "./static";
    const defaultBaseUrl = isSettingsConfigured()
      ? (conf.STATIC_URL ?? "/static/")
      : "/static/";

    super({
      location: options.location ?? options.baseDir ?? defaultLocation,
      baseUrl: options.baseUrl ?? options.urlPrefix ?? defaultBaseUrl,
      allowOverwrite: options.allowOverwrite ?? true,
    });

    this.debug = options.debug;
  }

  /**
   * Read (and mtime-cache) `<location>/staticfiles.json` if present.
   */
  private async readRootManifest(): Promise<Record<string, string>> {
    if (typeof Deno === "undefined") {
      return {};
    }

    const manifestPath = `${this.location}/staticfiles.json`;
    try {
      const stat = await Deno.stat(manifestPath);
      if (!stat.isFile) {
        this.manifestCache = null;
        return {};
      }
      const mtimeMs = stat.mtime?.getTime() ?? 0;
      if (this.manifestCache && this.manifestCache.mtimeMs === mtimeMs) {
        return this.manifestCache.files;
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
      this.manifestCache = { mtimeMs, files };
      return files;
    } catch {
      this.manifestCache = null;
      return {};
    }
  }

  /**
   * Return the public URL for a static file, resolving content-hashed
   * filenames via `staticfiles.json` when available.
   *
   * - In debug mode (`this.isDebug`, respecting explicit `options.debug` and
   *   falling back to `conf.DEBUG` when omitted), checks per-app manifests
   *   via `globalAppDirectoriesFinder` first (matching `runserver` finder
   *   serving), then falls back to `<location>/staticfiles.json`.
   * - In non-debug mode, checks `<location>/staticfiles.json` (`STATIC_ROOT`).
   * - Falls back to the unhashed URL when no manifest entry exists.
   */
  override async url(name: string): Promise<string> {
    const normalized = this.normalizePath(name);
    let resolved = normalized;

    if (typeof Deno !== "undefined") {
      let mapped: string | null = null;
      if (this.isDebug) {
        mapped = await globalAppDirectoriesFinder.resolveManifestPath(
          normalized,
        );
      }
      if (!mapped) {
        const rootManifest = await this.readRootManifest();
        if (
          Object.hasOwn(rootManifest, normalized) &&
          typeof rootManifest[normalized] === "string"
        ) {
          mapped = rootManifest[normalized];
        }
      }

      if (mapped && !mapped.includes("..") && !mapped.startsWith("/")) {
        resolved = this.normalizePath(mapped);
      }
    }

    const base = this.baseUrl.endsWith("/") ? this.baseUrl : `${this.baseUrl}/`;
    return `${base}${resolved}`;
  }

  /**
   * Create storage for production (reads from `STATIC_ROOT`).
   */
  static forProduction(options: {
    staticRoot: string;
    staticUrl?: string;
  }): StaticFilesStorage {
    return new StaticFilesStorage({
      location: options.staticRoot,
      baseUrl: options.staticUrl ?? "/static/",
      debug: false,
    });
  }

  /**
   * Read a static file along with Content-Type, size, mtime, and ETag.
   *
   * Returns `null` if the file does not exist (throws `SuspiciousFileOperation`
   * on path traversal attempts, inherited from {@link FileSystemStorage}).
   */
  async read(path: string): Promise<StaticFile | null> {
    // Let normalizePath / safeJoin validate the path first (throws on traversal)
    const exists = await this.exists(path);
    if (!exists) {
      return null;
    }

    try {
      const [stream, meta] = await Promise.all([
        this.open(path),
        this.getMetadata(path),
      ]);
      const content = new Uint8Array(await new Response(stream).arrayBuffer());
      const contentType = getContentType(path);
      const etag = generateStaticETag(content);

      return {
        content,
        contentType,
        size: content.length,
        lastModified: meta.updatedAt,
        etag,
      };
    } catch {
      return null;
    }
  }

  /**
   * Whether this storage instance is in debug mode.
   *
   * Uses the explicit `debug` option when provided; otherwise falls back to
   * `conf.DEBUG` when settings are configured (or `false` if unconfigured).
   */
  get isDebug(): boolean {
    return this.debug !== undefined
      ? this.debug
      : (isSettingsConfigured() && Boolean(conf.DEBUG));
  }
}

// =============================================================================
// Utility Functions
// =============================================================================

/**
 * Generate a simple ETag from file bytes.
 */
function generateStaticETag(content: Uint8Array): string {
  const size = content.length;
  const first = content.length > 0 ? content[0] : 0;
  const last = content.length > 0 ? content[content.length - 1] : 0;
  const hash = ((size * 31 + first) * 31 + last) >>> 0;
  return `"${hash.toString(16)}"`;
}

/**
 * Get content type for a file path
 */
export function getContentType(path: string): string {
  const lastDot = path.lastIndexOf(".");
  if (lastDot === -1 || lastDot === path.length - 1) {
    return "application/octet-stream";
  }
  const ext = path.slice(lastDot + 1).toLowerCase();
  return Object.hasOwn(CONTENT_TYPES, ext)
    ? CONTENT_TYPES[ext]
    : "application/octet-stream";
}

/**
 * Check if a path is a static file request
 */
export function isStaticFileRequest(
  pathname: string,
  staticUrl: string = "/static/",
): boolean {
  return pathname.startsWith(staticUrl);
}

/**
 * Extract the file path from a static URL
 */
export function extractStaticPath(
  pathname: string,
  staticUrl: string = "/static/",
): string | null {
  if (!pathname.startsWith(staticUrl)) {
    return null;
  }
  return pathname.slice(staticUrl.length);
}
