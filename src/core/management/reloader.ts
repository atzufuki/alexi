/**
 * Django-Style Backend Auto-Reloader & File Change Classifier
 *
 * Provides the parent/child process supervisor for `RunServerCommand`, file
 * change classification (backend restart vs. template/CSS live-reload vs.
 * ignored paths), and debounced event batching.
 *
 * Pure TypeScript using only `@std/path` and standard Deno APIs — zero
 * FFI/npm dependencies, zero top-level `await`.
 *
 * @module @alexi/core/management/reloader
 */

import { fromFileUrl, isAbsolute, resolve } from "@std/path";
import type { IConsole } from "./types.ts";

// =============================================================================
// Constants
// =============================================================================

/**
 * Internal sentinel environment variable set on the spawned child server
 * process so it runs the HTTP server directly instead of spawning another
 * reloader supervisor.
 */
export const RUNSERVER_CHILD_ENV = "ALEXI_RUNSERVER_CHILD";

/** Default debounce delay (in milliseconds) for filesystem change events. */
export const DEFAULT_RELOAD_DEBOUNCE_MS = 150;

/**
 * Default timeout (in milliseconds) waiting for the child process to exit
 * after `SIGTERM` before falling back to `SIGKILL`.
 */
export const DEFAULT_STOP_TIMEOUT_MS = 5_000;

/** Directory names that are always ignored for both backend and live reload. */
const ALWAYS_IGNORED_SEGMENTS = new Set([
  ".git",
  "node_modules",
  ".deno",
  "dist",
  ".vscode",
  ".idea",
  "cov",
  "coverage",
  "__pycache__",
]);

/** Backend source/config file extensions that require a Deno process restart. */
const BACKEND_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".json",
  ".jsonc",
]);

/** Specific filenames that should never trigger a backend restart. */
const IGNORED_FILENAMES = new Set([
  ".DS_Store",
  "deno.lock",
  "staticfiles.json",
  "bundle.css",
]);

// =============================================================================
// Types
// =============================================================================

/**
 * Classification of a changed file path during development.
 *
 * - `"backend"`: Requires restarting the child Deno server process.
 * - `"live_reload"`: Can be handled instantaneously by reloading templates /
 *   notifying connected `/hmr` browser tabs without restarting Deno.
 * - `"ignore"`: Build outputs, VCS metadata, editor swap files, or unrelated
 *   assets that should not trigger any reload.
 *
 * @category Management
 */
export type FileChangeKind = "backend" | "live_reload" | "ignore";

/**
 * Options for {@link classifyFileChange}.
 *
 * @category Management
 */
export interface ChangeClassifierOptions {
  /** Absolute path to the project root directory. */
  projectRoot: string;

  /**
   * Absolute paths to bundle output directories (e.g. `ASSETFILES_DIRS`
   * `outputDir` entries). Files written here never trigger a backend restart.
   */
  bundleOutputDirs?: string[];

  /**
   * Absolute paths to frontend-only source directories already watched and
   * rebuilt by `@alexi/bundler` (e.g. `assets/` or `workers/`). When provided,
   * changes inside these directories do not restart the backend server.
   */
  frontendSourceDirs?: string[];
}

/**
 * Options for {@link buildChildCommand}.
 *
 * @category Management
 */
export interface BuildChildCommandOptions {
  /** Override `Deno.execPath()`. */
  execPath?: string;
  /** Override raw process argv (as read from `/proc/self/cmdline`). */
  cmdlineArgs?: string[] | null;
  /** Override `Deno.mainModule`. */
  mainModule?: string;
  /** Override `Deno.args`. */
  cliArgs?: string[];
  /** Override detected Deno unstable flags for fallback mode. */
  unstableFlags?: string[];
}

/**
 * Resolved command and arguments used to spawn the child server process.
 *
 * @category Management
 */
export interface ChildCommandSpec {
  execPath: string;
  args: string[];
}

/**
 * Configuration options for {@link BackendReloader}.
 *
 * @category Management
 */
export interface BackendReloaderOptions {
  /** Absolute path to the project root directory. */
  projectRoot: string;
  /** Paths (files or directories) to watch for backend changes. */
  watchPaths: string[];
  /** Options forwarded to {@link classifyFileChange}. */
  classifierOptions: ChangeClassifierOptions;
  /** Debounce delay in milliseconds (default: 150). */
  debounceMs?: number;
  /** Graceful stop timeout before SIGKILL in milliseconds (default: 5000). */
  stopTimeoutMs?: number;
  /** Console for informational output. */
  stdout?: IConsole;
  /** Console for error output. */
  stderr?: IConsole;
  /** Optional override for child command construction. */
  childCommand?: ChildCommandSpec;
}

// =============================================================================
// Path Helpers
// =============================================================================

/**
 * Normalize a filesystem path to forward slashes without a trailing slash
 * (except for root `"/"`).
 */
export function normalizeFsPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  if (normalized.length > 1 && normalized.endsWith("/")) {
    return normalized.replace(/\/+$/, "");
  }
  return normalized;
}

/**
 * Resolve a relative or absolute path against `projectRoot` and normalize it.
 */
export function resolveProjectPath(
  targetPath: string,
  projectRoot: string,
): string {
  const abs = isAbsolute(targetPath)
    ? targetPath
    : resolve(projectRoot, targetPath);
  return normalizeFsPath(abs);
}

/**
 * Check whether `normalizedFile` is equal to or inside `normalizedDir`.
 */
function _isWithinDir(normalizedFile: string, normalizedDir: string): boolean {
  if (normalizedFile === normalizedDir) return true;
  const prefix = normalizedDir.endsWith("/")
    ? normalizedDir
    : `${normalizedDir}/`;
  return normalizedFile.startsWith(prefix);
}

/**
 * Extract the lowercase file extension (including leading dot), or `""`.
 */
function _getExtension(basename: string): string {
  const dotIdx = basename.lastIndexOf(".");
  if (dotIdx <= 0) return "";
  return basename.slice(dotIdx).toLowerCase();
}

/**
 * Detect temporary editor backup / swap filenames.
 */
function _isTemporaryEditorFile(basename: string): boolean {
  if (IGNORED_FILENAMES.has(basename)) return true;
  if (
    basename.endsWith("~") ||
    basename.endsWith(".swp") ||
    basename.endsWith(".swo") ||
    basename.endsWith(".tmp")
  ) {
    return true;
  }
  if (basename.startsWith(".#")) return true;
  if (basename.startsWith("#") && basename.endsWith("#")) return true;
  return false;
}

/**
 * Return `true` if a `Deno.FsEvent.kind` represents a real file mutation
 * (create, modify, remove, or rename) rather than read-only access metadata.
 */
export function isActionableFsEventKind(kind: Deno.FsEvent["kind"]): boolean {
  return (
    kind === "create" ||
    kind === "modify" ||
    kind === "remove" ||
    kind === "rename"
  );
}

// =============================================================================
// File Change Classification
// =============================================================================

/**
 * Classify a filesystem path change into `"backend"`, `"live_reload"`, or
 * `"ignore"`.
 *
 * Rules:
 * 1. Always ignores VCS/build/cache directories (`.git`, `dist`, `node_modules`,
 *    `.deno`, etc.) and temporary editor swap files.
 * 2. `.css` files (except generated `bundle.css`) trigger `"live_reload"` even
 *    inside `static/`, so stylesheet edits refresh the browser immediately
 *    without restarting the Deno process.
 * 3. `.html` template files outside `static/` and `bundleOutputDirs` trigger
 *    `"live_reload"`.
 * 4. `.ts`, `.tsx`, `.mts`, `.json`, `.jsonc` files outside `static/`,
 *    `bundleOutputDirs`, and `frontendSourceDirs` trigger `"backend"`.
 * 5. All other files are ignored.
 *
 * @param filePath - Changed file path (absolute or relative to `projectRoot`).
 * @param options - Project root and optional bundle/frontend exclusions.
 * @returns The {@link FileChangeKind} for this file.
 *
 * @category Management
 */
export function classifyFileChange(
  filePath: string,
  options: ChangeClassifierOptions,
): FileChangeKind {
  const root = normalizeFsPath(options.projectRoot);
  const absPath = resolveProjectPath(filePath, root);

  const relPath = _isWithinDir(absPath, root)
    ? absPath.slice(root.length).replace(/^\/+/, "")
    : absPath;

  const segments = relPath.split("/").filter(Boolean);
  if (segments.length === 0) return "ignore";

  const basename = segments[segments.length - 1];
  const dirSegments = segments.slice(0, -1);

  if (_isTemporaryEditorFile(basename)) {
    return "ignore";
  }

  for (const seg of dirSegments) {
    if (ALWAYS_IGNORED_SEGMENTS.has(seg)) {
      return "ignore";
    }
  }

  const normalizedBundleOutputs = (options.bundleOutputDirs ?? []).map((d) =>
    resolveProjectPath(d, root)
  );
  const normalizedFrontendSources = (options.frontendSourceDirs ?? []).map(
    (d) => resolveProjectPath(d, root),
  );

  const inStaticDir = dirSegments.includes("static");
  const inBundleOutput = normalizedBundleOutputs.some((dir) =>
    _isWithinDir(absPath, dir)
  );
  const inFrontendSource = normalizedFrontendSources.some((dir) =>
    _isWithinDir(absPath, dir)
  );

  const ext = _getExtension(basename);

  // CSS stylesheets trigger instant browser live-reload without restarting Deno
  if (ext === ".css") {
    return "live_reload";
  }

  // HTML templates trigger template reload + instant browser live-reload
  // (ignore HTML inside static/ or bundle output directories)
  if (ext === ".html") {
    if (inStaticDir || inBundleOutput) {
      return "ignore";
    }
    return "live_reload";
  }

  // Backend TypeScript / config files trigger a clean child server restart
  if (BACKEND_EXTENSIONS.has(ext)) {
    if (inStaticDir || inBundleOutput || inFrontendSource) {
      return "ignore";
    }
    return "backend";
  }

  return "ignore";
}

// =============================================================================
// Debounced Batcher
// =============================================================================

/**
 * Debounces bursts of filesystem events into a single deduplicated callback
 * invocation after `delayMs` of quiet time.
 *
 * @category Management
 */
export class DebouncedBatcher {
  private readonly delayMs: number;
  private readonly onFlush: (paths: string[]) => void | Promise<void>;
  private readonly pending = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Create a new debounced batcher.
   *
   * @param delayMs - Quiet period in milliseconds before flushing.
   * @param onFlush - Callback invoked with deduplicated paths.
   */
  constructor(
    delayMs: number,
    onFlush: (paths: string[]) => void | Promise<void>,
  ) {
    this.delayMs = delayMs;
    this.onFlush = onFlush;
  }

  /** Number of unique paths currently queued for the next flush. */
  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * Queue one or more paths and reset the debounce timer.
   *
   * @param paths - File paths from a filesystem event.
   */
  trigger(paths: Iterable<string>): void {
    let added = false;
    for (const p of paths) {
      this.pending.add(p);
      added = true;
    }
    if (!added) return;

    if (this.timer !== null) {
      clearTimeout(this.timer);
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      const batch = Array.from(this.pending);
      this.pending.clear();
      if (batch.length === 0) return;
      try {
        Promise.resolve(this.onFlush(batch)).catch(() => {});
      } catch {
        // Prevent uncaught synchronous errors inside timer callback.
      }
    }, this.delayMs);
  }

  /**
   * Cancel any pending timer and discard queued paths.
   */
  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending.clear();
  }
}

// =============================================================================
// Watch Path Collection & ASSETFILES_DIRS Extraction
// =============================================================================

interface AssetDirEntry {
  path?: string;
  outputDir?: string;
}

/**
 * Extract bundle output directories and (when bundling is active) frontend
 * source directories from `settings.ASSETFILES_DIRS`.
 *
 * @param settings - Loaded project settings module.
 * @param projectRoot - Absolute path to the project root.
 * @param bundlerActive - Whether `@alexi/bundler` is actively watching
 *   frontend source directories.
 */
export function extractAssetDirFilters(
  settings: Record<string, unknown>,
  projectRoot: string,
  bundlerActive: boolean,
): { bundleOutputDirs: string[]; frontendSourceDirs: string[] } {
  const bundleOutputDirs: string[] = [];
  const frontendSourceDirs: string[] = [];

  const assetfilesDirs = settings.ASSETFILES_DIRS;
  if (!Array.isArray(assetfilesDirs)) {
    return { bundleOutputDirs, frontendSourceDirs };
  }

  const root = normalizeFsPath(projectRoot);
  const srcDir = normalizeFsPath(`${root}/src`);

  for (const raw of assetfilesDirs) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as AssetDirEntry;

    if (typeof entry.outputDir === "string" && entry.outputDir.length > 0) {
      bundleOutputDirs.push(resolveProjectPath(entry.outputDir, root));
    }

    if (
      bundlerActive &&
      typeof entry.path === "string" &&
      entry.path.length > 0
    ) {
      const resolvedSrc = resolveProjectPath(entry.path, root);
      // Never exclude the entire project root or entire src/ directory.
      if (resolvedSrc !== root && resolvedSrc !== srcDir) {
        frontendSourceDirs.push(resolvedSrc);
      }
    }
  }

  return { bundleOutputDirs, frontendSourceDirs };
}

/**
 * Collect existing filesystem paths to watch for backend changes:
 * `src/`, `project/`, root `deno.json`, root `deno.jsonc`, plus the settings
 * file (or its parent directory if outside `src/` and `project/`).
 */
export function collectBackendWatchPaths(
  projectRoot: string,
  settingsPath?: string,
): string[] {
  const root = normalizeFsPath(projectRoot);
  const candidates = [
    `${root}/src`,
    `${root}/project`,
    `${root}/deno.json`,
    `${root}/deno.jsonc`,
  ];

  if (settingsPath) {
    const normalizedSettings = resolveProjectPath(settingsPath, root);
    const inSrc = _isWithinDir(normalizedSettings, `${root}/src`);
    const inProject = _isWithinDir(normalizedSettings, `${root}/project`);
    if (!inSrc && !inProject) {
      const lastSlash = normalizedSettings.lastIndexOf("/");
      const parentDir = lastSlash > 0
        ? normalizedSettings.slice(0, lastSlash)
        : root;
      // If settings lives directly in projectRoot, watch the file itself so
      // we don't recursively watch the entire project root (.git, data, etc.).
      if (parentDir === root) {
        candidates.push(normalizedSettings);
      } else {
        candidates.push(parentDir);
      }
    }
  }

  const existing: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    try {
      Deno.statSync(candidate);
      seen.add(candidate);
      existing.push(candidate);
    } catch {
      // Path does not exist; skip.
    }
  }

  return existing;
}

/**
 * Collect existing directories to watch for template (`.html`) and stylesheet
 * (`.css`) live-reload changes.
 */
export function collectLiveReloadWatchPaths(
  projectRoot: string,
  templateDirs: string[],
  staticDirs: string[],
): string[] {
  const root = normalizeFsPath(projectRoot);
  const candidates = [
    `${root}/src`,
    `${root}/templates`,
    `${root}/static`,
    ...templateDirs.map((d) => resolveProjectPath(d, root)),
    ...staticDirs.map((d) => resolveProjectPath(d, root)),
  ];

  const existing: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    try {
      const stat = Deno.statSync(candidate);
      if (stat.isDirectory) {
        seen.add(candidate);
        existing.push(candidate);
      }
    } catch {
      // Directory does not exist; skip.
    }
  }

  // Drop subdirectories already covered by a watched parent directory.
  return existing.filter(
    (dir) =>
      !existing.some((other) => other !== dir && _isWithinDir(dir, other)),
  );
}

// =============================================================================
// Child Command Builder
// =============================================================================

/**
 * Read raw argv from `/proc/self/cmdline` on Linux, or return `null` on
 * platforms where it is unavailable.
 */
function _readProcCmdline(): string[] | null {
  try {
    const raw = Deno.readFileSync("/proc/self/cmdline");
    const decoded = new TextDecoder().decode(raw);
    const parts = decoded.split("\0");
    // Linux cmdline is NUL-terminated; strip the trailing empty element.
    while (parts.length > 0 && parts[parts.length - 1] === "") {
      parts.pop();
    }
    return parts.length > 0 ? parts : null;
  } catch {
    return null;
  }
}

/**
 * Detect active Deno unstable feature flags in the current process for
 * non-Linux fallback spawning.
 */
function _detectUnstableFlags(): string[] {
  const flags: string[] = [];
  const denoRecord = Deno as unknown as Record<string, unknown>;
  if (typeof denoRecord.openKv === "function") {
    flags.push("--unstable-kv");
  }
  if ("bundle" in denoRecord) {
    flags.push("--unstable-bundle");
  }
  if (typeof denoRecord.dlopen === "function") {
    flags.push("--unstable-ffi");
  }
  return flags;
}

/**
 * Build the executable path and argument vector for spawning the child
 * `runserver` process while preserving Deno runtime flags, script path, and
 * CLI arguments.
 *
 * @param options - Optional overrides (primarily for testing).
 */
export function buildChildCommand(
  options: BuildChildCommandOptions = {},
): ChildCommandSpec {
  const execPath = options.execPath ?? Deno.execPath();
  const cmdlineArgs = options.cmdlineArgs !== undefined
    ? options.cmdlineArgs
    : _readProcCmdline();

  if (cmdlineArgs && cmdlineArgs.length >= 2 && cmdlineArgs[1] === "run") {
    return {
      execPath,
      args: cmdlineArgs.slice(1),
    };
  }

  const mainModule = options.mainModule ?? Deno.mainModule;
  const scriptPath = mainModule.startsWith("file://")
    ? fromFileUrl(mainModule)
    : mainModule;
  const cliArgs = options.cliArgs ?? [...Deno.args];
  const unstableFlags = options.unstableFlags ?? _detectUnstableFlags();

  return {
    execPath,
    args: ["run", "-A", ...unstableFlags, scriptPath, ...cliArgs],
  };
}

// =============================================================================
// BackendReloader (Parent Supervisor)
// =============================================================================

/**
 * Parent supervisor process that manages a child `runserver` process and
 * restarts it cleanly whenever backend `.ts`/`.tsx`/`.json`/`.jsonc` files
 * change.
 *
 * Forwards `SIGINT` and `SIGTERM` cleanly to the child process so stopping the
 * dev server leaves zero orphan processes.
 *
 * @category Management
 */
export class BackendReloader {
  private readonly projectRoot: string;
  private readonly watchPaths: string[];
  private readonly classifierOptions: ChangeClassifierOptions;
  private readonly debounceMs: number;
  private readonly stopTimeoutMs: number;
  private readonly stdout: IConsole;
  private readonly stderr: IConsole;
  private readonly childCommand: ChildCommandSpec;

  private child: Deno.ChildProcess | null = null;
  private childExited = false;
  private watcher: Deno.FsWatcher | null = null;
  private batcher: DebouncedBatcher | null = null;
  private restarting = false;
  private pendingRestartPaths: string[] | null = null;
  private shuttingDown = false;
  private shutdownResolver: (() => void) | null = null;

  constructor(options: BackendReloaderOptions) {
    this.projectRoot = normalizeFsPath(options.projectRoot);
    this.watchPaths = options.watchPaths;
    this.classifierOptions = options.classifierOptions;
    this.debounceMs = options.debounceMs ?? DEFAULT_RELOAD_DEBOUNCE_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.stdout = options.stdout ?? console;
    this.stderr = options.stderr ?? console;
    this.childCommand = options.childCommand ?? buildChildCommand();
  }

  /**
   * Run the parent reloader loop until `SIGINT`/`SIGTERM` or {@link stop}.
   */
  async run(): Promise<void> {
    const done = new Promise<void>((resolveDone) => {
      this.shutdownResolver = resolveDone;
    });

    const onSignal = (): void => {
      void this.stop().then(() => {
        Deno.exit(0);
      });
    };

    try {
      Deno.addSignalListener("SIGINT", onSignal);
      Deno.addSignalListener("SIGTERM", onSignal);
    } catch {
      // Signal listeners not available on this platform/environment.
    }

    this.spawnChild();
    this.startWatcher();

    await done;

    try {
      Deno.removeSignalListener("SIGINT", onSignal);
      Deno.removeSignalListener("SIGTERM", onSignal);
    } catch {
      // Ignore if not registered.
    }
  }

  /**
   * Stop the filesystem watcher and gracefully terminate the child process.
   */
  async stop(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;

    if (this.batcher) {
      this.batcher.cancel();
      this.batcher = null;
    }

    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore already-closed watcher.
      }
      this.watcher = null;
    }

    await this.stopChild();

    if (this.shutdownResolver) {
      this.shutdownResolver();
      this.shutdownResolver = null;
    }
  }

  /**
   * Spawn a fresh child `runserver` process with `ALEXI_RUNSERVER_CHILD=1`.
   */
  private spawnChild(): void {
    if (this.shuttingDown) return;

    const cmd = new Deno.Command(this.childCommand.execPath, {
      args: this.childCommand.args,
      cwd: this.projectRoot,
      env: {
        ...Deno.env.toObject(),
        [RUNSERVER_CHILD_ENV]: "1",
      },
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });

    const child = cmd.spawn();
    this.child = child;
    this.childExited = false;

    void child.status.then((status) => {
      if (this.child === child) {
        this.childExited = true;
        if (!this.shuttingDown && !this.restarting) {
          this.stderr.warn(
            `\n⚠ Server process exited (code ${status.code}). Waiting for file changes before restarting...`,
          );
        }
      }
    }).catch(() => {
      if (this.child === child) {
        this.childExited = true;
      }
    });
  }

  /**
   * Gracefully stop the active child process (`SIGTERM`, falling back to
   * `SIGKILL` after `stopTimeoutMs`) and wait until it has fully exited so its
   * TCP port is released.
   */
  private async stopChild(): Promise<void> {
    const child = this.child;
    if (!child || this.childExited) {
      this.child = null;
      return;
    }

    try {
      child.kill("SIGTERM");
    } catch {
      // Child may already have exited.
      this.child = null;
      this.childExited = true;
      return;
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const exitedInTime = await Promise.race([
        child.status.then(() => true).catch(() => true),
        new Promise<boolean>((resolveTimeout) => {
          timeoutId = setTimeout(
            () => resolveTimeout(false),
            this.stopTimeoutMs,
          );
        }),
      ]);

      if (!exitedInTime) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore if child exited right before SIGKILL.
        }
        await child.status.catch(() => {});
      }
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
      if (this.child === child) {
        this.child = null;
        this.childExited = true;
      }
    }
  }

  /**
   * Serialized child restart triggered by backend file changes.
   */
  private async handleBackendChanges(paths: string[]): Promise<void> {
    if (this.shuttingDown) return;

    if (this.restarting) {
      this.pendingRestartPaths = paths;
      return;
    }

    this.restarting = true;
    try {
      let currentPaths: string[] | null = paths;
      while (currentPaths !== null && !this.shuttingDown) {
        const displayPaths = currentPaths.map((p) => {
          const norm = normalizeFsPath(p);
          return _isWithinDir(norm, this.projectRoot)
            ? norm.slice(this.projectRoot.length).replace(/^\/+/, "")
            : norm;
        });
        this.stdout.log(
          `\nℹ Backend change detected (${displayPaths.slice(0, 3).join(", ")}${
            displayPaths.length > 3 ? ", ..." : ""
          }). Restarting server...`,
        );

        await this.stopChild();
        if (this.shuttingDown) break;
        this.spawnChild();

        currentPaths = this.pendingRestartPaths;
        this.pendingRestartPaths = null;
      }
    } finally {
      this.restarting = false;
    }
  }

  /**
   * Start watching `watchPaths` for backend file changes.
   */
  private startWatcher(): void {
    if (this.watchPaths.length === 0) return;

    this.batcher = new DebouncedBatcher(
      this.debounceMs,
      (paths) => this.handleBackendChanges(paths),
    );
    this.watcher = Deno.watchFs(this.watchPaths, { recursive: true });

    const watcher = this.watcher;
    void (async () => {
      try {
        for await (const event of watcher) {
          if (this.shuttingDown) break;
          if (!isActionableFsEventKind(event.kind)) continue;

          const backendPaths = event.paths.filter(
            (p) => classifyFileChange(p, this.classifierOptions) === "backend",
          );
          if (backendPaths.length > 0 && this.batcher) {
            this.batcher.trigger(backendPaths);
          }
        }
      } catch {
        // Watcher closed on shutdown.
      }
    })();
  }
}
