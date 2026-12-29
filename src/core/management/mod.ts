/**
 * Alexi Core Management — Server-only
 *
 * Management commands, CLI utility, Application server, and configuration
 * loader. This sub-path is server-only and must never be imported in browser
 * or Service Worker bundles.
 *
 * @module @alexi/core/management
 *
 * @example manage.ts
 * ```ts
 * import { getCliApplication } from "@alexi/core/management";
 *
 * const cli = await getCliApplication({ programName: "my-cli" });
 * const exitCode = await cli.execute(Deno.args);
 * Deno.exit(exitCode);
 * ```
 */

// =============================================================================
// CLI
// =============================================================================

export {
  alexiManagementCommands,
  execute,
  getCliApplication,
  ManagementUtility,
} from "./management.ts";

// =============================================================================
// Application (HTTP server)
// =============================================================================

export { Application } from "./application.ts";
export type {
  ApplicationOptions,
  Handler,
  ServeOptions,
} from "./application.ts";

// =============================================================================
// Settings Utilities & Unified Configuration Loader (backed by @alexi/core/conf)
// =============================================================================

export {
  configure,
  getSettings,
  getSettingsModuleName,
  getSettingsModulePath,
  isConfigured,
  isDatabaseInitialized,
  loadSettings,
  resetConfiguration,
  resolveSettingsPath,
  toImportUrl,
} from "./settings_utils.ts";

// =============================================================================
// Base Command infrastructure
// =============================================================================

export { ArgumentParser } from "./argument_parser.ts";
export { BaseCommand, failure, success } from "./base_command.ts";
export {
  CommandRegistry,
  globalRegistry,
  registerCommand,
} from "./registry.ts";
export type {
  ArgumentConfig,
  ArgumentType,
  CliApplicationConfig,
  CommandConstructor,
  CommandMeta,
  CommandOptions,
  CommandResult,
  IArgumentParser,
  ICommand,
  ICommandRegistry,
  IConsole,
  ManagementConfig,
  ParsedArguments,
} from "./types.ts";

// =============================================================================
// System Check Framework (Django-style django.core.checks)
// =============================================================================

export {
  CHECK_LEVEL_NAMES,
  CheckCritical,
  checkDatabaseSettings,
  CheckDebug,
  CheckError,
  CheckInfo,
  CheckLevel,
  CheckMessage,
  checkModels,
  CheckRegistry,
  checkRegistry,
  checkSecurityDeploy,
  checkStorageSettings,
  checkUrlSettings,
  CheckWarning,
  Critical,
  Debug,
  Error,
  getRegisteredChecks,
  Info,
  registerBuiltinChecks,
  registerCheck,
  resolveCheckLevel,
  runChecks,
  runChecksWithSummary,
  Tags,
  tagsAvailable,
  unregisterCheck,
  Warning,
} from "./checks/mod.ts";
export type {
  CheckContext,
  CheckFunction,
  CheckLevelName,
  CheckLevelValue,
  CheckMessageOptions,
  CheckTag,
  RegisterCheckOptions,
  RegisteredCheck,
  RunChecksOptions,
  RunChecksResult,
} from "./checks/mod.ts";

// =============================================================================
// JSON Fixtures (dumpdata / loaddata engine) & Model Discovery
// =============================================================================

export {
  buildModelDescriptors,
  dumpFixtures,
  loadFixtures,
  parseFixtureJson,
  serializeModels,
  sortModelsByDependencies,
} from "./fixtures.ts";
export type {
  DumpFixturesOptions,
  FixtureInput,
  FixtureRecord,
  LoadFixturesOptions,
  LoadFixturesResult,
  ModelDescriptor,
  NaturalKeyManager,
  NaturalKeyModel,
} from "./fixtures.ts";

export {
  discoverAppModels,
  flattenDiscoveredModels,
  isConcreteModel,
} from "./model_discovery.ts";
export type {
  ConcreteModelConstructor,
  DiscoverModelsOptions,
} from "./model_discovery.ts";

// =============================================================================
// Live-Reload (SSE /hmr) & Backend Auto-Reloader
// =============================================================================

export {
  buildLiveReloadScript,
  DEFAULT_LIVE_RELOAD_ENDPOINT,
  injectLiveReloadScript,
  LiveReloadHub,
  liveReloadMiddleware,
} from "./live_reload.ts";
export type {
  LiveReloadHubOptions,
  LiveReloadMiddlewareOptions,
} from "./live_reload.ts";

export {
  BackendReloader,
  buildChildCommand,
  classifyFileChange,
  collectBackendWatchPaths,
  collectLiveReloadWatchPaths,
  DebouncedBatcher,
  DEFAULT_RELOAD_DEBOUNCE_MS,
  DEFAULT_STOP_TIMEOUT_MS,
  extractAssetDirFilters,
  isActionableFsEventKind,
  normalizeFsPath,
  resolveProjectPath,
  RUNSERVER_CHILD_ENV,
} from "./reloader.ts";
export type {
  BackendReloaderOptions,
  BuildChildCommandOptions,
  ChangeClassifierOptions,
  ChildCommandSpec,
  FileChangeKind,
} from "./reloader.ts";

// =============================================================================
// Built-in Commands
// =============================================================================

export {
  CheckCommand,
  DumpdataCommand,
  FlushCommand,
  HelpCommand,
  LoaddataCommand,
  MakemigrationsCommand,
  MigrateCommand,
  RunServerCommand,
  ShowmigrationsCommand,
  SqlmigrateCommand,
  StartAppCommand,
  TestCommand,
} from "./commands/mod.ts";
export type {
  ServerConfig as RunServerConfig,
  TestConfig,
} from "./commands/mod.ts";
