/**
 * Alexi Template Engine - Template Registry
 *
 * Provides two `TemplateLoader` implementations:
 *
 * 1. `MemoryTemplateLoader` — in-memory map, used in Service Workers and tests.
 *    Templates are registered programmatically (populated at bundle time).
 *
 * 2. `FilesystemTemplateLoader` — reads files from configured template
 *    directories.  Server-only (uses Deno.readTextFile).
 *
 * Additionally, a global singleton registry (`templateRegistry`) is exposed
 * so that `AppConfig.templatesDir` entries can be registered during
 * Application startup.
 */

import type { TemplateLoader } from "./renderer.ts";
import { invalidateAstCache } from "./cache.ts";

// =============================================================================
// MemoryTemplateLoader
// =============================================================================

/**
 * In-memory template loader.
 *
 * Register templates programmatically:
 * ```ts
 * loader.register("my-app/note_list.html", "<html>...</html>");
 * ```
 *
 * Compatible with Service Workers and browsers (no filesystem access).
 */
export class MemoryTemplateLoader implements TemplateLoader {
  private readonly templates = new Map<string, string>();
  private readonly _invalidationListeners = new Set<(name?: string) => void>();

  /** @internal Subscribe a parent ChainTemplateLoader to invalidations. */
  _onInvalidate(listener: (name?: string) => void): void {
    this._invalidationListeners.add(listener);
  }

  private _notifyInvalidate(name?: string): void {
    invalidateAstCache(this, name);
    for (const listener of this._invalidationListeners) {
      listener(name);
    }
  }

  /**
   * Register a template by name.
   *
   * @param name    - Template name, e.g. `"my-app/note_list.html"`
   * @param source  - Template source string
   */
  register(name: string, source: string): void {
    this.templates.set(name, source);
    this._notifyInvalidate(name);
  }

  /**
   * Register multiple templates at once.
   */
  registerAll(entries: Record<string, string>): void {
    for (const [name, source] of Object.entries(entries)) {
      this.templates.set(name, source);
      this._notifyInvalidate(name);
    }
  }

  async load(name: string): Promise<string> {
    const source = this.templates.get(name);
    if (source === undefined) {
      throw new TemplateNotFoundError(name);
    }
    // async signature for interface compatibility
    return await Promise.resolve(source);
  }

  /** Remove all registered templates. */
  clear(): void {
    this.templates.clear();
    this._notifyInvalidate();
  }

  /** Check whether a template is registered. */
  has(name: string): boolean {
    return this.templates.has(name);
  }
}

// =============================================================================
// FilesystemTemplateLoader  (server / Deno only)
// =============================================================================

/**
 * Template loader that reads `.html` files from a list of template
 * directories.
 *
 * Template directories are searched in order — first match wins.
 * Django-style namespacing is supported: a template named
 * `"my-app/note_list.html"` is looked up at
 * `<templateDir>/my-app/note_list.html`.
 *
 * **Server-only** — uses `Deno.readTextFile`.
 */
export class FilesystemTemplateLoader implements TemplateLoader {
  private readonly dirs: string[];

  /**
   * @param dirs - Ordered list of template root directories.
   *               Each entry may be an absolute path or a `file://` URL string.
   */
  constructor(dirs: string[]) {
    this.dirs = dirs.map(normalizeDir);
  }

  /**
   * Add a template directory at the end of the search path.
   */
  addDir(dir: string): void {
    this.dirs.push(normalizeDir(dir));
  }

  async load(name: string): Promise<string> {
    for (const dir of this.dirs) {
      const fullPath = `${dir}/${name}`;
      try {
        return await Deno.readTextFile(fullPath);
      } catch {
        // Not found in this directory — try next
      }
    }
    throw new TemplateNotFoundError(name, this.dirs);
  }
}

// =============================================================================
// ChainTemplateLoader
// =============================================================================

/**
 * Chains multiple loaders together — tries each in order.
 * Useful for combining an in-memory override layer with a filesystem layer.
 */
export class ChainTemplateLoader implements TemplateLoader {
  constructor(private readonly loaders: TemplateLoader[]) {
    for (const loader of loaders) {
      if (loader instanceof MemoryTemplateLoader) {
        loader._onInvalidate((name) => invalidateAstCache(this, name));
      }
    }
  }

  async load(name: string): Promise<string> {
    for (const loader of this.loaders) {
      try {
        return await loader.load(name);
      } catch (err) {
        if (!(err instanceof TemplateNotFoundError)) throw err;
      }
    }
    throw new TemplateNotFoundError(name);
  }
}

// =============================================================================
// Global Registry Singleton
// =============================================================================

/**
 * Global in-memory template registry.
 *
 * On the server, the `Application` populates this from each installed app's
 * `templatesDir` at startup.  In a Service Worker, the bundle populates it
 * during the install event.
 *
 * `templateView` uses this registry by default when `templateName` is given.
 */
export const templateRegistry = new MemoryTemplateLoader();

// =============================================================================
// Global Filesystem Loader  (server / Deno only)
// =============================================================================

/**
 * Global filesystem template loader.
 *
 * On the server, `_buildApplication()` calls {@link registerTemplateDir} for
 * each installed app's `<appPath>/templates/` directory (when
 * `TEMPLATES[0].APP_DIRS` is `true`) and for every entry in
 * `TEMPLATES[0].DIRS`.
 *
 * `templateView` and class-based views automatically chain this loader after
 * the in-memory {@link templateRegistry}, so filesystem templates are
 * discovered without manual registration.
 *
 * In a Service Worker context this loader is never populated (SW has no
 * filesystem access) — all templates are pre-registered into
 * {@link templateRegistry} by the bundle command.
 */
export const globalFilesystemLoader = new FilesystemTemplateLoader([]);

/**
 * Register a template directory with the global filesystem loader.
 *
 * Call this (or let `_buildApplication()` call it automatically) for every
 * directory that contains `.html` template files you want to resolve at
 * runtime by name.
 *
 * @param dir - Absolute path or `file://` URL of the template directory.
 *
 * @example
 * ```ts
 * import { registerTemplateDir } from "@alexi/views";
 *
 * registerTemplateDir("./src/my-app/templates");
 * ```
 */
export function registerTemplateDir(dir: string): void {
  globalFilesystemLoader.addDir(dir);
}

// =============================================================================
// Global Chain Loader
// =============================================================================

/**
 * Global chain template loader.
 *
 * Searches {@link templateRegistry} (in-memory, populated by the SW bundle or
 * programmatic registration) first, then falls back to
 * {@link globalFilesystemLoader} (populated at server startup from
 * `INSTALLED_APPS` when `APP_DIRS: true`).
 *
 * This is the default loader used by `templateView` and class-based views.
 * In a Service Worker, `globalFilesystemLoader` is always empty so only the
 * in-memory registry is searched.
 */
export const globalChainLoader = new ChainTemplateLoader([
  templateRegistry,
  globalFilesystemLoader,
]);

// =============================================================================
// TemplateNotFoundError
// =============================================================================

export class TemplateNotFoundError extends Error {
  constructor(name: string, dirs?: string[]) {
    const extra = dirs ? ` (searched: ${dirs.join(", ")})` : "";
    super(`Template not found: "${name}"${extra}`);
    this.name = "TemplateNotFoundError";
  }
}

// =============================================================================
// Helpers
// =============================================================================

function normalizeDir(dir: string): string {
  // Convert file:// URLs to OS paths
  if (dir.startsWith("file://")) {
    return new URL(dir).pathname.replace(/\/$/, "");
  }
  return dir.replace(/\/$/, "");
}
