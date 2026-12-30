/**
 * Static File Finders
 *
 * Django-style finders that locate static files in app directories
 * or other configured locations.
 *
 * Finders are used by:
 * - Development server to serve static files
 * - collectstatic command to gather files for production
 *
 * @module @alexi/core/staticfiles/finders
 */

import { fromFileUrl, resolve, SEPARATOR } from "@std/path";

/**
 * Schema of the `staticfiles.json` manifest written by `@alexi/bundler` when
 * content-hash fingerprinting (`[hash]` in `entryNames`) is enabled.
 */
export interface StaticFilesManifest {
  version: 1;
  files: Record<string, string>;
}

function safeJoinFinder(baseDir: string, relPath: string): string | null {
  if (!relPath || relPath.includes("\0")) return null;
  const forward = relPath.replace(/\\/g, "/");
  if (/^[A-Za-z]:/.test(forward)) return null;
  const segments = forward.split("/");
  if (segments.some((s) => s === ".." || /^[A-Za-z]:/.test(s))) return null;

  const clean = segments.filter((s) => s !== "" && s !== ".").join("/");
  if (!clean) return null;

  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(resolvedBase, clean);
  const prefix = resolvedBase.endsWith(SEPARATOR)
    ? resolvedBase
    : `${resolvedBase}${SEPARATOR}`;

  if (resolvedTarget === resolvedBase || !resolvedTarget.startsWith(prefix)) {
    return null;
  }
  return resolvedTarget;
}

// =============================================================================
// Types
// =============================================================================

/**
 * Result of finding a static file
 */
export interface FinderResult {
  /**
   * Absolute path to the file on disk
   */
  path: string;

  /**
   * The app or source that owns this file
   */
  source: string;
}

/**
 * Static file finder interface
 */
export interface StaticFileFinder {
  /**
   * Find a static file by its URL path
   *
   * @param path - URL path relative to STATIC_URL (e.g., "myapp-ui/bundle.js")
   * @returns FinderResult if found, null otherwise
   */
  find(path: string): Promise<FinderResult | null>;

  /**
   * List all static files from this finder
   *
   * Used by collectstatic to gather all files.
   *
   * @returns AsyncGenerator of [urlPath, absolutePath, source] tuples
   */
  list(): AsyncGenerator<[string, string, string]>;
}

/**
 * Options for AppDirectoriesFinder
 */
export interface AppDirectoriesFinderOptions {
  /**
   * Installed apps list
   */
  installedApps: string[];

  /**
   * Map of app names to their paths
   */
  appPaths: Record<string, string>;

  /**
   * Project root directory
   */
  projectRoot: string;
}

/**
 * Options for FileSystemFinder
 */
export interface FileSystemFinderOptions {
  /**
   * Additional directories to search for static files
   * Similar to Django's STATICFILES_DIRS
   */
  directories: string[];

  /**
   * Project root directory
   */
  projectRoot: string;
}

// =============================================================================
// AppDirectoriesFinder
// =============================================================================

/**
 * Find static files in app directories
 *
 * Looks for files in: src/<app>/static/<app>/
 *
 * This is the Django-style convention where each app's static files
 * are namespaced under the app name to avoid conflicts.
 *
 * @example
 * ```ts
 * const finder = new AppDirectoriesFinder({
 *   installedApps: ["myapp-ui", "alexi_admin"],
 *   appPaths: {
 *     "myapp-ui": "./src/myapp-ui",
 *     "alexi_admin": "./src/alexi_admin",
 *   },
 *   projectRoot: Deno.cwd(),
 * });
 *
 * // Find: /static/myapp-ui/bundle.js
 * const result = await finder.find("myapp-ui/bundle.js");
 * // → { path: "/abs/path/src/myapp-ui/static/myapp-ui/bundle.js", source: "myapp-ui" }
 * ```
 */
export class AppDirectoriesFinder implements StaticFileFinder {
  private readonly installedApps: string[];
  private readonly appPaths: Record<string, string>;
  private readonly projectRoot: string;

  /**
   * In-memory cache of parsed `staticfiles.json` manifests, keyed by absolute
   * manifest path and validated against file mtime so rebuilds in watch mode
   * are picked up immediately.
   */
  private readonly manifestCache: Map<
    string,
    { mtimeMs: number; files: Record<string, string> }
  > = new Map();

  constructor(options: AppDirectoriesFinderOptions) {
    this.installedApps = options.installedApps;
    this.appPaths = options.appPaths;
    this.projectRoot = options.projectRoot;
  }

  /**
   * Register an app with this finder.
   *
   * Adds `appName` to the installed apps list and records its `appPath`.
   * Idempotent — registering the same name twice is a no-op.
   *
   * @param appName - The app's unique identifier.
   * @param appPath - Absolute path or relative path (resolved against project root).
   */
  registerApp(appName: string, appPath: string): void {
    if (!this.installedApps.includes(appName)) {
      this.installedApps.push(appName);
    }
    this.appPaths[appName] = appPath;
  }

  /**
   * Read (and mtime-cache) the `staticfiles.json` manifest from `staticDir`.
   *
   * Returns an empty object when no manifest exists or it cannot be parsed.
   */
  private async readManifest(
    staticDir: string,
  ): Promise<Record<string, string>> {
    const manifestPath = `${staticDir}/staticfiles.json`;

    try {
      const stat = await Deno.stat(manifestPath);
      if (!stat.isFile) {
        this.manifestCache.delete(manifestPath);
        return {};
      }
      const mtimeMs = stat.mtime?.getTime() ?? 0;
      const cached = this.manifestCache.get(manifestPath);
      if (cached && cached.mtimeMs === mtimeMs) {
        return cached.files;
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
      this.manifestCache.set(manifestPath, { mtimeMs, files });
      return files;
    } catch {
      this.manifestCache.delete(manifestPath);
      return {};
    }
  }

  /**
   * Resolve a logical static asset path (e.g. `"myapp/myapp.js"`) to its
   * content-hashed path (e.g. `"myapp/myapp-ABC12345.js"`) using per-app
   * `staticfiles.json` manifests.
   *
   * Returns `null` when no manifest mapping exists for `urlPath`.
   */
  async resolveManifestPath(urlPath: string): Promise<string | null> {
    for (const appName of this.installedApps) {
      const appPath = this.appPaths[appName];
      if (!appPath) continue;

      const appDir = this.resolvePath(appPath);
      const staticDir = `${appDir}/static`;

      const manifest = await this.readManifest(staticDir);
      if (
        Object.hasOwn(manifest, urlPath) &&
        typeof manifest[urlPath] === "string"
      ) {
        const hashedPath = manifest[urlPath];
        const filePath = safeJoinFinder(staticDir, hashedPath);
        if (filePath && await this.fileExists(filePath)) {
          return hashedPath;
        }
      }
    }

    return null;
  }

  /**
   * Find a static file by URL path
   *
   * Checks the `staticfiles.json` manifest first to resolve content-hashed
   * filenames, then falls back to a direct filesystem lookup.
   */
  async find(urlPath: string): Promise<FinderResult | null> {
    // URL path is like "myapp-ui/bundle.js"
    // We need to find it in src/myapp-ui/static/myapp-ui/bundle.js

    for (const appName of this.installedApps) {
      const appPath = this.appPaths[appName];
      if (!appPath) continue;

      const appDir = this.resolvePath(appPath);
      const staticDir = `${appDir}/static`;

      // Check the manifest for a hashed filename mapping
      const manifest = await this.readManifest(staticDir);
      if (
        Object.hasOwn(manifest, urlPath) &&
        typeof manifest[urlPath] === "string"
      ) {
        const hashedPath = manifest[urlPath];
        const filePath = safeJoinFinder(staticDir, hashedPath);
        if (filePath && await this.fileExists(filePath)) {
          return { path: filePath, source: appName };
        }
      }

      // Fallback: direct filesystem lookup (contained within staticDir)
      const filePath = safeJoinFinder(staticDir, urlPath);
      if (filePath && await this.fileExists(filePath)) {
        return { path: filePath, source: appName };
      }
    }

    return null;
  }

  /**
   * List all static files from all apps
   */
  async *list(): AsyncGenerator<[string, string, string]> {
    for (const appName of this.installedApps) {
      const appPath = this.appPaths[appName];
      if (!appPath) continue;

      const appDir = this.resolvePath(appPath);
      const staticDir = `${appDir}/static`;

      // Check if static directory exists
      if (!await this.directoryExists(staticDir)) {
        continue;
      }

      // Recursively list all files
      for await (const [urlPath, absPath] of this.walkDir(staticDir, "")) {
        yield [urlPath, absPath, appName];
      }
    }
  }

  /**
   * Resolve a path relative to project root
   */
  private resolvePath(path: string): string {
    if (path.startsWith("./")) {
      return `${this.projectRoot}/${path.slice(2)}`;
    }
    // Unix absolute path
    if (path.startsWith("/")) {
      return path;
    }
    // Windows absolute path (e.g. C:\... or C:/...)
    if (/^[A-Za-z]:[\\/]/.test(path)) {
      return path;
    }
    return `${this.projectRoot}/${path}`;
  }

  /**
   * Check if a file exists
   */
  private async fileExists(path: string): Promise<boolean> {
    try {
      const stat = await Deno.stat(path);
      return stat.isFile;
    } catch {
      return false;
    }
  }

  /**
   * Check if a directory exists
   */
  private async directoryExists(path: string): Promise<boolean> {
    try {
      const stat = await Deno.stat(path);
      return stat.isDirectory;
    } catch {
      return false;
    }
  }

  /**
   * Recursively walk a directory and yield [urlPath, absolutePath] pairs
   */
  private async *walkDir(
    baseDir: string,
    relativePath: string,
  ): AsyncGenerator<[string, string]> {
    const currentDir = relativePath ? `${baseDir}/${relativePath}` : baseDir;

    try {
      for await (const entry of Deno.readDir(currentDir)) {
        const entryRelativePath = relativePath
          ? `${relativePath}/${entry.name}`
          : entry.name;

        if (entry.isFile) {
          yield [entryRelativePath, `${currentDir}/${entry.name}`];
        } else if (entry.isDirectory) {
          yield* this.walkDir(baseDir, entryRelativePath);
        }
      }
    } catch {
      // Directory not readable, skip
    }
  }
}

// =============================================================================
// FileSystemFinder
// =============================================================================

/**
 * Find static files in configured directories
 *
 * Similar to Django's STATICFILES_DIRS setting.
 * Useful for project-wide static files not associated with a specific app.
 *
 * @example
 * ```ts
 * const finder = new FileSystemFinder({
 *   directories: ["./assets", "./vendor/static"],
 *   projectRoot: Deno.cwd(),
 * });
 * ```
 */
export class FileSystemFinder implements StaticFileFinder {
  private readonly directories: string[];
  private readonly projectRoot: string;

  constructor(options: FileSystemFinderOptions) {
    this.directories = options.directories;
    this.projectRoot = options.projectRoot;
  }

  /**
   * Find a static file by URL path
   */
  async find(urlPath: string): Promise<FinderResult | null> {
    for (const dir of this.directories) {
      const baseDir = this.resolvePath(dir);
      const filePath = safeJoinFinder(baseDir, urlPath);

      if (filePath && await this.fileExists(filePath)) {
        return {
          path: filePath,
          source: dir,
        };
      }
    }

    return null;
  }

  /**
   * List all static files from configured directories
   */
  async *list(): AsyncGenerator<[string, string, string]> {
    for (const dir of this.directories) {
      const baseDir = this.resolvePath(dir);

      if (!await this.directoryExists(baseDir)) {
        continue;
      }

      for await (const [urlPath, absPath] of this.walkDir(baseDir, "")) {
        yield [urlPath, absPath, dir];
      }
    }
  }

  /**
   * Resolve a path relative to project root
   */
  private resolvePath(path: string): string {
    if (path.startsWith("./")) {
      return `${this.projectRoot}/${path.slice(2)}`;
    }
    // Unix absolute path
    if (path.startsWith("/")) {
      return path;
    }
    // Windows absolute path (e.g. C:\... or C:/...)
    if (/^[A-Za-z]:[\\/]/.test(path)) {
      return path;
    }
    return `${this.projectRoot}/${path}`;
  }

  /**
   * Check if a file exists
   */
  private async fileExists(path: string): Promise<boolean> {
    try {
      const stat = await Deno.stat(path);
      return stat.isFile;
    } catch {
      return false;
    }
  }

  /**
   * Check if a directory exists
   */
  private async directoryExists(path: string): Promise<boolean> {
    try {
      const stat = await Deno.stat(path);
      return stat.isDirectory;
    } catch {
      return false;
    }
  }

  /**
   * Recursively walk a directory
   */
  private async *walkDir(
    baseDir: string,
    relativePath: string,
  ): AsyncGenerator<[string, string]> {
    const currentDir = relativePath ? `${baseDir}/${relativePath}` : baseDir;

    try {
      for await (const entry of Deno.readDir(currentDir)) {
        const entryRelativePath = relativePath
          ? `${relativePath}/${entry.name}`
          : entry.name;

        if (entry.isFile) {
          yield [entryRelativePath, `${currentDir}/${entry.name}`];
        } else if (entry.isDirectory) {
          yield* this.walkDir(baseDir, entryRelativePath);
        }
      }
    } catch {
      // Directory not readable, skip
    }
  }
}

// =============================================================================
// Global AppDirectoriesFinder Registry
// =============================================================================

/**
 * Global `AppDirectoriesFinder` instance.
 *
 * `_buildApplication()` in `@alexi/core` populates this automatically from
 * `INSTALLED_APPS` when the application is started.  Each installed app's
 * `<appPath>/static/` directory is registered here so that static-file
 * middleware and the `collectstatic` command can discover files without
 * requiring manual `installedApps`/`appPaths` configuration.
 *
 * You can also register app paths manually via {@link registerStaticAppPath}.
 */
export const globalAppDirectoriesFinder: AppDirectoriesFinder =
  new AppDirectoriesFinder({
    installedApps: [],
    appPaths: {},
    projectRoot: typeof Deno !== "undefined" ? Deno.cwd() : "/",
  });

/**
 * Register an installed app's static directory with the global finder.
 *
 * Called automatically by `_buildApplication()` for each entry in
 * `INSTALLED_APPS`.  You may also call this manually when using the
 * finder outside of the full application bootstrap.
 *
 * @param appName - The app's identifier (e.g. `"alexi_staticfiles"`).
 * @param appPath - Absolute path or `file://` URL to the app's root directory.
 *                  The finder will look for static files under `<appPath>/static/`.
 *
 * @example
 * ```ts
 * import { registerStaticAppPath } from "@alexi/staticfiles";
 *
 * registerStaticAppPath("my-app", "./src/my-app");
 * ```
 */
export function registerStaticAppPath(
  appName: string,
  appPath: string,
): void {
  // Resolve file:// URLs to an OS path
  let resolvedPath = appPath;
  if (appPath.startsWith("file://")) {
    try {
      // fromFileUrl handles Windows paths correctly (e.g. file:///C:/... → C:\...)
      resolvedPath = fromFileUrl(appPath).replace(/[/\\]$/, "");
    } catch {
      resolvedPath = appPath;
    }
  }

  globalAppDirectoriesFinder.registerApp(appName, resolvedPath);
}

/**
 * Combined static file finder that searches multiple finders
 *
 * This is the main entry point for finding static files.
 * It searches finders in order and returns the first match.
 */
export class StaticFileFinders implements StaticFileFinder {
  private readonly finders: StaticFileFinder[];

  constructor(finders: StaticFileFinder[]) {
    this.finders = finders;
  }

  /**
   * Create finders from settings
   */
  static fromSettings(settings: {
    installedApps: string[];
    appPaths: Record<string, string>;
    staticFilesDirs?: string[];
    projectRoot?: string;
  }): StaticFileFinders {
    const projectRoot = settings.projectRoot ?? Deno.cwd();
    const finders: StaticFileFinder[] = [];

    // FileSystemFinder for STATICFILES_DIRS (searched first)
    if (settings.staticFilesDirs && settings.staticFilesDirs.length > 0) {
      finders.push(
        new FileSystemFinder({
          directories: settings.staticFilesDirs,
          projectRoot,
        }),
      );
    }

    // AppDirectoriesFinder for app static directories
    finders.push(
      new AppDirectoriesFinder({
        installedApps: settings.installedApps,
        appPaths: settings.appPaths,
        projectRoot,
      }),
    );

    return new StaticFileFinders(finders);
  }

  /**
   * Find a static file by URL path
   */
  async find(urlPath: string): Promise<FinderResult | null> {
    for (const finder of this.finders) {
      const result = await finder.find(urlPath);
      if (result) {
        return result;
      }
    }
    return null;
  }

  /**
   * List all static files from all finders
   */
  async *list(): AsyncGenerator<[string, string, string]> {
    // Track seen paths to avoid duplicates
    const seen = new Set<string>();

    for (const finder of this.finders) {
      for await (const [urlPath, absPath, source] of finder.list()) {
        if (!seen.has(urlPath)) {
          seen.add(urlPath);
          yield [urlPath, absPath, source];
        }
      }
    }
  }
}
