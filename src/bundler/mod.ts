/**
 * Alexi Frontend & Service Worker Bundler (`@alexi/bundler`).
 *
 * Opt-in asset bundling package powered by `esbuild` and `esbuild-deno-loader`.
 * Add `BundlerConfig` to `INSTALLED_APPS` in project settings to enable the
 * `bundle` management command and automatic esbuild bundling + HMR in
 * `runserver`.
 *
 * @module @alexi/bundler
 */

import type { AppConfig } from "@alexi/core/apps";

/**
 * App configuration for `@alexi/bundler`.
 *
 * Add to `INSTALLED_APPS` (after `StaticfilesConfig`) to register the
 * `bundle` command and enable frontend bundling + HMR in `runserver`.
 *
 * @example
 * ```ts
 * import { StaticfilesConfig } from "@alexi/core/staticfiles";
 * import { BundlerConfig } from "@alexi/bundler";
 *
 * export const INSTALLED_APPS = [StaticfilesConfig, BundlerConfig];
 * ```
 */
export const BundlerConfig: AppConfig = {
  name: "alexi_bundler",
  verboseName: "Alexi Bundler",
  appPath: new URL("./", import.meta.url).href,
};

export {
  buildSWBundle,
  BundleCommand,
  DEFAULT_ASSET_LOADERS,
  RunServerCommand,
} from "./commands/mod.ts";
export type {
  BuildSWBundleOptions,
  DiscoveredTemplate,
  StaticFilesManifest,
} from "./commands/mod.ts";
export type { AssetfilesDirConfig } from "@alexi/core/apps";
