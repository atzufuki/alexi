/**
 * Alexi Core RunServer Command
 *
 * Django-style HTTP development server with REST API, authentication, and
 * admin panel support. Mirrors `django-admin runserver` — no separate
 * installed app is required.
 *
 * Static file serving and frontend bundling are contributed by
 * `@alexi/staticfiles` via its own `RunServerCommand` subclass, which shadows
 * this command when `StaticfilesConfig` is listed in `INSTALLED_APPS`. This
 * mirrors Django's approach: `django.contrib.staticfiles` ships its own
 * `runserver` command that subclasses and wraps the core one.
 *
 * Usage:
 *   deno run -A manage.ts runserver --settings ./project/settings.ts
 *   deno run -A manage.ts runserver --settings ./project/settings.ts -p 3000
 *
 * @module @alexi/core/management/commands/runserver
 */

import { getHttpApplication } from "../../get_application.ts";
import type { GetApplicationSettings } from "../../get_application.ts";
import { configureSettings } from "../../conf.ts";
import {
  BaseCommand,
  failure,
  resolveSettingsPath,
  success,
  toImportUrl,
} from "../mod.ts";
import type {
  CommandOptions,
  CommandResult,
  IArgumentParser,
} from "../types.ts";
import { path } from "../../urls/mod.ts";
import type { URLPattern } from "../../urls/mod.ts";
import type { MiddlewareClass } from "../../middleware/mod.ts";
import type { AppConfig } from "../../apps/mod.ts";
import { clearTemplateCache, templateRegistry } from "../../views/mod.ts";
import { LiveReloadHub, liveReloadMiddleware } from "../live_reload.ts";
import {
  BackendReloader,
  classifyFileChange,
  collectBackendWatchPaths,
  collectLiveReloadWatchPaths,
  DebouncedBatcher,
  DEFAULT_RELOAD_DEBOUNCE_MS,
  extractAssetDirFilters,
  isActionableFsEventKind,
  normalizeFsPath,
  RUNSERVER_CHILD_ENV,
} from "../reloader.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Server configuration for `RunServerCommand`.
 *
 * Passed to {@link RunServerCommand.getExtraMiddleware} so subclasses can
 * inspect the resolved port, host, live-reload state, and HMR factory.
 *
 * @category Management
 */
export interface ServerConfig {
  port: number;
  host: string;
  debug: boolean;
  createHmrResponse?: (request?: Request) => Response;
  /** Whether dev auto-reload / live-reload is enabled (i.e. `--no-reload` not set). */
  liveReload?: boolean;
}
/**
 * App import function type, matching INSTALLED_APPS entries.
 */
type AppImportFn = () => Promise<
  { default?: AppConfig; [key: string]: unknown }
>;

// =============================================================================
// RunServerCommand
// =============================================================================

/**
 * `runserver` management command.
 *
 * Starts a Django-style HTTP development server that serves the REST API and
 * admin panel. Static file serving and frontend bundling are **not** included
 * in this base command — they are contributed by `@alexi/staticfiles` via its
 * own `RunServerCommand` subclass that shadows this command when
 * `StaticfilesConfig` is in `INSTALLED_APPS`.
 *
 * This mirrors Django's design: `django.core` provides a bare HTTP server and
 * `django.contrib.staticfiles` provides an enhanced `runserver` that subclasses
 * and wraps the core handler with `StaticFilesHandler`.
 *
 * @example
 * ```bash
 * deno run -A manage.ts runserver --settings ./project/settings.ts
 * deno run -A manage.ts runserver --settings ./project/settings.ts -p 3000
 * deno run -A manage.ts runserver --settings ./project/settings.ts --no-bundle
 * ```
 *
 * @category Management
 */
export class RunServerCommand extends BaseCommand {
  /** Command name registered with the management CLI. */
  readonly name = "runserver";
  /** Short description shown in `help` output. */
  readonly help: string = "Start web server (API + Admin)";
  override readonly description =
    "Starts a Django-style web server that serves the REST API and admin panel. " +
    "Add StaticfilesConfig to INSTALLED_APPS to also serve static files and bundle frontends.";

  override readonly examples = [
    "manage.ts runserver --settings ./project/settings.ts         - Start web server",
    "manage.ts runserver --settings ./project/settings.ts -p 3000 - Start on port 3000",
  ];

  private serverAbortController: AbortController | null = null;
  private serverPromise: Promise<void> | null = null;
  /** @internal */
  protected bundler: unknown = null;
  /** @internal */
  protected liveReloadHub: LiveReloadHub | null = null;
  private liveReloadWatcher: Deno.FsWatcher | null = null;
  private liveReloadBatcher: DebouncedBatcher | null = null;
  /** @internal */
  protected projectRoot: string = Deno.cwd();
  /** @internal */
  protected templateDirs: string[] = [];

  // ==========================================================================
  // Arguments
  // ==========================================================================

  override addArguments(parser: IArgumentParser): void {
    parser.addArgument("--settings", {
      type: "string",
      alias: "-s",
      help: "Settings module path (e.g., './project/settings.ts')",
    });

    parser.addArgument("--port", {
      type: "number",
      alias: "-p",
      help: "Port to listen on",
    });

    parser.addArgument("--host", {
      type: "string",
      alias: "-H",
      help: "Host to bind to",
    });

    parser.addArgument("--no-reload", {
      type: "boolean",
      default: false,
      help: "Disable auto-reload",
    });
  }

  // ==========================================================================
  // Main Handler
  // ==========================================================================

  /**
   * Execute the runserver command.
   *
   * @param options - Parsed CLI options.
   * @returns Command result (success or failure).
   */
  async handle(options: CommandOptions): Promise<CommandResult> {
    const settingsArg = (options.args.settings as string | undefined) ??
      Deno.env.get("ALEXI_SETTINGS_MODULE");
    const portArg = options.args.port as number | undefined;
    const hostArg = options.args.host as string | undefined;
    const noReload = Boolean(options.args["no-reload"]);
    const isReloaderChild = Deno.env.get(RUNSERVER_CHILD_ENV) === "1";

    try {
      // Load settings
      if (!settingsArg) {
        this.error(
          "--settings is required (e.g., --settings ./project/settings.ts)",
        );
        return failure("Settings not specified");
      }
      const settingsPath = this.resolveSettingsPath(settingsArg);

      const settingsUrl = toImportUrl(settingsPath);
      const settings = await import(settingsUrl);

      const port = portArg ?? settings.DEFAULT_PORT ?? 8000;
      const host = hostArg ?? settings.DEFAULT_HOST ?? "0.0.0.0";
      const debug = Boolean(settings.DEBUG ?? false);

      // Validate port
      if (port < 1 || port > 65535) {
        this.error(`Invalid port: ${port}`);
        return failure("Invalid port");
      }

      // Django-style parent/child auto-reloader: when auto-reload is enabled
      // and we are not already the spawned child process, supervise a child
      // server process and restart it cleanly on backend file changes.
      if (!noReload && !isReloaderChild) {
        const watchPaths = collectBackendWatchPaths(
          this.projectRoot,
          settingsPath,
        );
        const { bundleOutputDirs, frontendSourceDirs } = extractAssetDirFilters(
          settings,
          this.projectRoot,
          this.isBundlerActive(settings),
        );

        const reloader = new BackendReloader({
          projectRoot: this.projectRoot,
          watchPaths,
          classifierOptions: {
            projectRoot: this.projectRoot,
            bundleOutputDirs,
            frontendSourceDirs,
          },
          stdout: this.stdout,
          stderr: this.stderr,
        });

        await reloader.run();
        return success();
      }

      this.info(`Loading settings: ${settingsArg}`);

      // Mount built-in /hmr live-reload hub whenever auto-reload is active
      // (works with or without @alexi/bundler).
      let createHmrResponse: ((request?: Request) => Response) | undefined;
      if (!noReload) {
        this.liveReloadHub = new LiveReloadHub();
        const bundlerHmr = await this.startBundler(settings, settingsPath);
        createHmrResponse = bundlerHmr ??
          ((request?: Request) => this.liveReloadHub!.createResponse(request));
      }

      // Print banner
      this.printBanner(host, port, debug, !noReload);

      // Build server config
      const serverConfig: ServerConfig = {
        port,
        host,
        debug,
        createHmrResponse,
        liveReload: !noReload,
      };

      // Setup signal handlers
      this.setupSignalHandlers();

      // Start server
      await this.startServer(settings, serverConfig);

      // Start template (.html) & stylesheet (.css) live-reload watcher
      if (!noReload) {
        this.startLiveReloadWatcher(settings);
      }

      // Keep alive
      await new Promise(() => {});

      return success();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.error(`Server startup failed: ${message}`);
      return failure(message);
    }
  }

  // ==========================================================================
  // Extension Hooks
  // ==========================================================================

  /**
   * Return `true` when a subclass bundler (e.g. `@alexi/bundler`) will watch
   * and rebuild `ASSETFILES_DIRS` frontend entries in-place.
   *
   * Used by the parent auto-reloader to avoid restarting the Deno backend when
   * frontend-only asset/worker source files change.
   *
   * @param _settings - The loaded settings module.
   */
  protected isBundlerActive(_settings: Record<string, unknown>): boolean {
    return false;
  }

  /**
   * Hook called before the server starts to allow subclasses to start a
   * bundler and return an optional HMR response factory.
   *
   * The base implementation does nothing. `@alexi/bundler`'s subclass
   * overrides this to start the frontend bundler wired into
   * {@link liveReloadHub}.
   *
   * @param _settings - The loaded settings module.
   * @param _settingsPath - Absolute path to the settings file.
   * @returns An optional function that returns an HMR SSE `Response`.
   */
  protected async startBundler(
    _settings: Record<string, unknown>,
    _settingsPath: string,
  ): Promise<((request?: Request) => Response) | undefined> {
    return undefined;
  }

  /**
   * Hook called during server startup to collect extra middleware to prepend
   * before the application middleware stack.
   *
   * The base implementation returns an empty array. `@alexi/staticfiles`'
   * subclass overrides this to return `[staticFilesMiddleware(...)]`.
   *
   * @param _settings - The loaded settings module.
   * @param _config - The resolved server configuration.
   * @returns A (possibly empty) list of additional middleware to prepend.
   */
  protected async getExtraMiddleware(
    _settings: Record<string, unknown>,
    _config: ServerConfig,
  ): Promise<MiddlewareClass[]> {
    return [];
  }

  // ==========================================================================
  // Settings Resolution
  // ==========================================================================

  private resolveSettingsPath(settingsArg: string): string {
    return resolveSettingsPath(settingsArg, this.projectRoot);
  }

  // ==========================================================================
  // Installed Apps Loading
  // ==========================================================================

  /**
   * App names collected from INSTALLED_APPS after `loadInstalledApps()`.
   * Available to subclasses (e.g. `@alexi/staticfiles` RunServerCommand) for
   * wiring up static file middleware.
   * @internal
   */
  protected appNames: string[] = [];

  /**
   * Map of app name → absolute app path, populated by `loadInstalledApps()`.
   * Available to subclasses for wiring up static file middleware.
   * @internal
   */
  protected appPaths: Record<string, string> = {};

  /**
   * Resolved directories from `settings.STATICFILES_DIRS`, populated by
   * `loadInstalledApps()`. Passed directly to `FileSystemFinder` via
   * `staticFilesMiddleware({ staticFilesDirs })` (NOT wrapped as synthetic
   * apps under `AppDirectoriesFinder`).
   * @internal
   */
  protected staticFilesDirs: string[] = [];

  /**
   * Load all installed apps' configurations.
   *
   * This populates:
   * - `templateRegistry` via TEMPLATES setting (APP_DIRS + DIRS), or fallback
   *   to legacy `config.templatesDir` / convention-based `<appPath>/templates/`
   * - `this.appNames` and `this.appPaths` for static file serving
   *   (includes explicit `STATICFILES_DIRS` from settings)
   *
   * Called at server startup before creating the Application.
   */
  private async loadInstalledApps(
    settings: Record<string, unknown>,
  ): Promise<void> {
    // Reset collected state so repeated calls in tests are isolated
    this.appNames = [];
    this.appPaths = {};
    this.staticFilesDirs = [];
    this.templateDirs = [];

    const installedApps = settings.INSTALLED_APPS as
      | Array<AppImportFn | AppConfig>
      | undefined;

    // Collect app paths first (needed for APP_DIRS discovery)
    const appPathMap: Record<string, string> = {};
    if (Array.isArray(installedApps)) {
      for (const entry of installedApps) {
        // Resolve entry to AppConfig — supports both plain objects and import fns
        let config: AppConfig | undefined;
        if (typeof entry === "function") {
          try {
            const module = await (entry as AppImportFn)();
            config = module.default as AppConfig | undefined;
          } catch {
            // Skip apps that fail to load
            continue;
          }
        } else if (entry && typeof entry === "object" && "name" in entry) {
          config = entry as AppConfig;
        }

        if (!config?.name) continue;

        const appPath = this.resolveAppPath(config);
        if (appPath) {
          this.appNames.push(config.name);
          this.appPaths[config.name] = appPath;
          appPathMap[config.name] = appPath;
        }
      }
    }

    let templatesRegistered = 0;

    // Check for Django-style TEMPLATES setting
    const templatesConfig = settings.TEMPLATES as
      | Array<{ APP_DIRS?: boolean; DIRS?: string[] }>
      | undefined;

    if (Array.isArray(templatesConfig) && templatesConfig.length > 0) {
      // New-style: TEMPLATES setting
      for (const config of templatesConfig) {
        // APP_DIRS: auto-discover <appPath>/templates/ for all installed apps
        if (config.APP_DIRS) {
          for (const [, appPath] of Object.entries(appPathMap)) {
            const absAppDir = appPath.startsWith("/")
              ? appPath
              : `${this.projectRoot}/${appPath.replace(/^\.\//, "")}`;
            const conventionDir = `${absAppDir}/templates`;
            try {
              const stat = await Deno.stat(conventionDir);
              if (stat.isDirectory) {
                this.templateDirs.push(normalizeFsPath(conventionDir));
                await this.scanAndRegisterTemplates(conventionDir);
                templatesRegistered++;
              }
            } catch {
              // No templates dir by convention, skip
            }
          }
        }

        // DIRS: explicit extra template directories
        if (Array.isArray(config.DIRS)) {
          for (const dir of config.DIRS) {
            const resolved = this.resolveTemplatesDir(dir);
            if (!resolved) continue;
            try {
              const stat = await Deno.stat(resolved);
              if (stat.isDirectory) {
                this.templateDirs.push(normalizeFsPath(resolved));
                await this.scanAndRegisterTemplates(resolved);
                templatesRegistered++;
              }
            } catch {
              // Skip unreadable directories
            }
          }
        }
      }
    } else {
      // Convention-based: `<appPath>/templates/` auto-discovery
      // appPathMap was already populated above — iterate over it directly
      for (const [, appPath] of Object.entries(appPathMap)) {
        const absAppDir = appPath.startsWith("/")
          ? appPath
          : `${this.projectRoot}/${appPath.replace(/^\.\//, "")}`;
        const conventionDir = `${absAppDir}/templates`;
        try {
          const stat = await Deno.stat(conventionDir);
          if (stat.isDirectory) {
            this.templateDirs.push(normalizeFsPath(conventionDir));
            await this.scanAndRegisterTemplates(conventionDir);
            templatesRegistered++;
          }
        } catch {
          // No templates dir by convention, skip
        }
      }
    }

    if (templatesRegistered > 0) {
      this.success(`Templates loaded from ${templatesRegistered} app(s)`);
    }

    // Handle explicit STATICFILES_DIRS directly via FileSystemFinder
    const staticfilesDirs = settings.STATICFILES_DIRS as string[] | undefined;
    if (Array.isArray(staticfilesDirs)) {
      for (const dir of staticfilesDirs) {
        const resolved = dir.startsWith("file://")
          ? (() => {
            try {
              const url = new URL(dir);
              let pathname = url.pathname.replace(/\/$/, "");
              if (/^\/[a-zA-Z]:\//.test(pathname)) {
                pathname = pathname.slice(1);
              }
              return pathname;
            } catch {
              return null;
            }
          })()
          : dir.startsWith("/")
          ? dir
          : `${this.projectRoot}/${dir.replace(/^\.\//, "")}`;

        if (!resolved) continue;

        try {
          const stat = await Deno.stat(resolved);
          if (stat.isDirectory) {
            this.staticFilesDirs.push(resolved);
          }
        } catch {
          // Directory doesn't exist, skip
        }
      }
    }

    if (this.appNames.length > 0 || this.staticFilesDirs.length > 0) {
      this.success(
        `Static file serving enabled for ${this.appNames.length} app(s) and ${this.staticFilesDirs.length} static dir(s)`,
      );
    }
  }

  /**
   * Resolve an app's source directory from its AppConfig.
   *
   * Returns a path suitable for `AppDirectoriesFinder` (which resolves
   * relative paths against `projectRoot`).
   *
   * Supports two strategies:
   * - `appPath` with `file://` URL → return absolute directory path
   * - `appPath` relative path → return as-is (resolved by the finder)
   * - Convention: `./src/${config.name}` (relative, resolved by the finder)
   *
   * Returns the app's source directory path, or null if not resolvable.
   */
  private resolveAppPath(config: AppConfig): string | null {
    if (!config.appPath) {
      // Convention-based relative path from app name
      return `./src/${config.name}`;
    }

    if (config.appPath.startsWith("file://")) {
      // Published package: absolute file:// URL
      try {
        const url = new URL(config.appPath);
        let pathname = url.pathname.replace(/\/$/, "");
        // Remove leading slash on Windows absolute paths (/C:/...)
        if (/^\/[a-zA-Z]:[\\/]/.test(pathname)) {
          pathname = pathname.slice(1);
        }
        return pathname;
      } catch {
        return null;
      }
    }

    // Explicit relative path (e.g. "./src/myapp")
    return config.appPath;
  }

  /**
   * Normalize a `templatesDir` value (relative path or `file://` URL) to an
   * absolute filesystem path.  Returns `null` if the value cannot be resolved.
   */
  private resolveTemplatesDir(templatesDir: string): string | null {
    if (!templatesDir) return null;

    if (templatesDir.startsWith("file://")) {
      try {
        const url = new URL(templatesDir);
        const pathname = url.pathname.replace(/\/$/, "");
        // Remove leading slash on Windows absolute paths (/C:/...)
        if (/^\/[a-zA-Z]:\//.test(pathname)) {
          return pathname.slice(1);
        }
        return pathname;
      } catch {
        return null;
      }
    }

    // Relative path → resolve against project root
    const rel = templatesDir.replace(/^\.\//, "");
    return `${this.projectRoot}/${rel}`;
  }

  /**
   * Recursively scan `dir` for `.html` files and register each one into
   * `templateRegistry` using Django-style namespacing (path relative to `dir`).
   */
  private async scanAndRegisterTemplates(dir: string): Promise<void> {
    const walk = async (
      currentDir: string,
      relativePath: string,
    ): Promise<void> => {
      let entries: Deno.DirEntry[];
      try {
        entries = [];
        for await (const entry of Deno.readDir(currentDir)) {
          entries.push(entry);
        }
      } catch {
        return;
      }

      for (const entry of entries) {
        const entryRelPath = relativePath
          ? `${relativePath}/${entry.name}`
          : entry.name;
        const fullPath = `${currentDir}/${entry.name}`;

        if (entry.isDirectory) {
          await walk(fullPath, entryRelPath);
        } else if (entry.isFile && entry.name.endsWith(".html")) {
          try {
            const source = await Deno.readTextFile(fullPath);
            const name = entryRelPath.replace(/\\/g, "/");
            templateRegistry.register(name, source);
          } catch {
            // Skip unreadable files
          }
        }
      }
    };

    await walk(dir, "");
  }

  // ==========================================================================
  // Server
  // ==========================================================================

  /** @internal */
  protected async startServer(
    settings: Record<string, unknown>,
    config: ServerConfig,
  ): Promise<void> {
    this.serverAbortController = new AbortController();

    // Load templates from all installed apps into templateRegistry and collect
    // app paths. Must happen before getExtraMiddleware() so that
    // this.appNames / this.appPaths are populated for subclass use.
    await this.loadInstalledApps(settings);

    // Build augmented settings for getHttpApplication():
    //   1. DEBUG is always true in dev mode
    //   2. ROOT_URLCONF is wrapped to prepend the HMR endpoint (if active)
    //   3. MIDDLEWARE is prepended with any extra middleware from the hook
    const baseSettings = settings as unknown as GetApplicationSettings;

    const augmentedSettings: GetApplicationSettings = {
      ...baseSettings,
      DEBUG: config.debug,
    };

    // Wrap ROOT_URLCONF to inject HMR endpoint at the front.
    // Note: intentionally omit passing `request` into createHmrResponse() here
    // so we don't trigger Deno.serve's legacy `request.signal` deprecation
    // warning — stream cancellation (`cancel()`) handles client disconnects.
    if (config.createHmrResponse) {
      const hmrPattern = path(
        "hmr",
        () => config.createHmrResponse!(),
        {
          name: "hmr",
          methods: ["GET"],
        },
      );
      const originalUrlConf = baseSettings.ROOT_URLCONF;
      augmentedSettings.ROOT_URLCONF = async () => {
        if (typeof originalUrlConf === "function") {
          const mod = await originalUrlConf();
          const base = (mod.urlpatterns ?? mod.default ?? []) as URLPattern[];
          return { ...mod, urlpatterns: [hmrPattern, ...base] };
        }
        const base = Array.isArray(originalUrlConf) ? originalUrlConf : [];
        return { urlpatterns: [hmrPattern, ...base] };
      };
    }

    // Prepend dev-only live-reload HTML script injection middleware (strictly
    // DEBUG = true && auto-reload enabled) and any subclass middleware (e.g.
    // staticfiles / mediafiles).
    const devMiddleware: MiddlewareClass[] = [];
    if (config.debug && config.liveReload) {
      devMiddleware.push(liveReloadMiddleware());
    }
    const extraMiddleware = await this.getExtraMiddleware(settings, config);
    if (devMiddleware.length > 0 || extraMiddleware.length > 0) {
      const originalMiddleware = baseSettings.MIDDLEWARE;
      augmentedSettings.MIDDLEWARE = [
        ...devMiddleware,
        ...extraMiddleware,
        ...(originalMiddleware ?? []),
      ];
    }

    // Configure global settings registry, then build the application.
    // configureSettings() must be called before getHttpApplication() so
    // that conf proxy is populated.
    configureSettings(augmentedSettings);
    const app = await getHttpApplication();

    if (settings.ROOT_URLCONF) {
      this.success("Loaded URL patterns from ROOT_URLCONF");
    } else {
      this.warn("ROOT_URLCONF not set in settings. No URL patterns loaded.");
    }

    if (settings.DATABASES) {
      this.success("Database initialized");
    }

    // Log configuration
    console.log("");
    console.log("Server Configuration:");
    console.log(`  URL: http://${config.host}:${config.port}/`);
    console.log("");

    // Start server
    this.serverPromise = app.serve({
      port: config.port,
      hostname: config.host,
      signal: this.serverAbortController.signal,
    }).catch((err: unknown) => {
      if ((err as { name?: string }).name !== "AbortError") {
        console.error("Server error:", err);
      }
    });
  }

  // ==========================================================================
  // Live-Reload Watcher (Templates & Stylesheets)
  // ==========================================================================

  private startLiveReloadWatcher(settings: Record<string, unknown>): void {
    const watchPaths = collectLiveReloadWatchPaths(
      this.projectRoot,
      this.templateDirs,
      this.staticFilesDirs,
    );

    if (watchPaths.length === 0) return;

    const { bundleOutputDirs } = extractAssetDirFilters(
      settings,
      this.projectRoot,
      this.isBundlerActive(settings),
    );
    const classifierOptions = {
      projectRoot: this.projectRoot,
      bundleOutputDirs,
    };

    this.liveReloadBatcher = new DebouncedBatcher(
      DEFAULT_RELOAD_DEBOUNCE_MS,
      async (changedPaths: string[]) => {
        await this.handleLiveReloadChanges(changedPaths);
      },
    );

    this.liveReloadWatcher = Deno.watchFs(watchPaths, { recursive: true });
    const watcher = this.liveReloadWatcher;

    void (async () => {
      try {
        for await (const event of watcher) {
          if (!isActionableFsEventKind(event.kind)) continue;

          const livePaths = event.paths.filter(
            (p) => classifyFileChange(p, classifierOptions) === "live_reload",
          );
          if (livePaths.length > 0 && this.liveReloadBatcher) {
            this.liveReloadBatcher.trigger(livePaths);
          }
        }
      } catch {
        // Watcher closed during shutdown.
      }
    })();
  }

  /**
   * Reload modified `.html` templates into `templateRegistry` and broadcast a
   * live-reload event to connected `/hmr` clients without restarting Deno.
   */
  private async handleLiveReloadChanges(changedPaths: string[]): Promise<void> {
    let reloadedTemplates = false;

    for (const rawPath of changedPaths) {
      const normalized = normalizeFsPath(rawPath);
      if (!normalized.toLowerCase().endsWith(".html")) continue;

      for (const templateDir of this.templateDirs) {
        const prefix = templateDir.endsWith("/")
          ? templateDir
          : `${templateDir}/`;
        if (!normalized.startsWith(prefix)) continue;

        const name = normalized.slice(prefix.length);
        try {
          const source = await Deno.readTextFile(normalized);
          templateRegistry.register(name, source);
          reloadedTemplates = true;
        } catch {
          // File may have been deleted or moved; AST cache clear below handles it.
        }
      }
    }

    if (
      reloadedTemplates ||
      changedPaths.some((p) => p.toLowerCase().endsWith(".html"))
    ) {
      clearTemplateCache();
    }

    const rootPrefix = `${normalizeFsPath(this.projectRoot)}/`;
    const displayPaths = changedPaths.map((p) => {
      const norm = normalizeFsPath(p);
      return norm.startsWith(rootPrefix) ? norm.slice(rootPrefix.length) : norm;
    });
    this.info(
      `Live-reload triggered (${displayPaths.slice(0, 3).join(", ")}${
        displayPaths.length > 3 ? ", ..." : ""
      })`,
    );

    this.liveReloadHub?.broadcastReload();
  }

  // ==========================================================================
  // Signal Handlers
  // ==========================================================================

  private setupSignalHandlers(): void {
    let cleanupCalled = false;

    const cleanup = () => {
      if (cleanupCalled) return;
      cleanupCalled = true;

      this.info("\nShutting down server...");

      if (this.bundler) {
        try {
          (this.bundler as { stopWatching: () => void }).stopWatching();
        } catch {
          // Ignore
        }
        this.bundler = null;
      }

      if (this.liveReloadBatcher) {
        this.liveReloadBatcher.cancel();
        this.liveReloadBatcher = null;
      }

      if (this.liveReloadWatcher) {
        try {
          this.liveReloadWatcher.close();
        } catch {
          // Ignore
        }
        this.liveReloadWatcher = null;
      }

      if (this.liveReloadHub) {
        this.liveReloadHub.closeAll();
        this.liveReloadHub = null;
      }

      if (this.serverAbortController) {
        this.serverAbortController.abort();
        this.serverAbortController = null;
      }

      const finish = (): void => {
        this.success("Server stopped.");
        Deno.exit(0);
      };

      if (this.serverPromise) {
        const pending = this.serverPromise;
        this.serverPromise = null;
        let timerId: ReturnType<typeof setTimeout> | undefined;
        void Promise.race([
          pending.catch(() => {}),
          new Promise<void>((resolveTimeout) => {
            timerId = setTimeout(resolveTimeout, 500);
          }),
        ]).finally(() => {
          if (timerId !== undefined) clearTimeout(timerId);
          finish();
        });
      } else {
        finish();
      }
    };

    try {
      Deno.addSignalListener("SIGINT", cleanup);
      Deno.addSignalListener("SIGTERM", cleanup);
    } catch {
      // Signal listeners not available
    }
  }

  // ==========================================================================
  // UI
  // ==========================================================================

  private printBanner(
    host: string,
    port: number,
    debug: boolean,
    reload: boolean,
  ): void {
    const lines = [
      "",
      "┌─────────────────────────────────────────────┐",
      "│       Alexi Web Development Server          │",
      "└─────────────────────────────────────────────┘",
      "",
      "Configuration:",
      `  URL:          http://${host}:${port}/`,
      `  Debug mode:   ${debug ? "Enabled" : "Disabled"}`,
      `  Auto-reload:  ${reload ? "Enabled" : "Disabled"}`,
      "",
      "Press Ctrl+C to stop the server.",
      "",
    ];

    this.stdout.log(lines.join("\n"));
  }
}
