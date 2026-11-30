/**
 * Alexi Bundler RunServer Command
 *
 * Subclasses `@alexi/core/staticfiles`'s `RunServerCommand` to add frontend
 * TypeScript bundling via `esbuild` and live HMR watch mode.
 *
 * When `BundlerConfig` is included in `INSTALLED_APPS`, the management system
 * discovers this command and registers it as `"runserver"`, adding `--no-bundle`
 * and `startBundler()` while inheriting static and media file serving.
 *
 * @module @alexi/bundler/commands/runserver
 */

import type { IArgumentParser } from "@alexi/core/management";
import { RunServerCommand as StaticfilesRunServerCommand } from "@alexi/core/staticfiles/commands";
import { BundleCommand } from "./bundle.ts";

/**
 * Bundler-enabled `runserver` management command.
 *
 * Adds `--no-bundle` and `esbuild` watch/HMR bundling on top of static and
 * media file serving from `@alexi/core/staticfiles`.
 */
export class RunServerCommand extends StaticfilesRunServerCommand {
  override readonly help = "Start web server with static files and bundling";
  override readonly description =
    "Starts a Django-style web server that serves the REST API, admin panel, " +
    "and static files. Frontend TypeScript is bundled via esbuild with HMR support.";

  override readonly examples = [
    "manage.ts runserver --settings ./project/settings.ts          - Start web server",
    "manage.ts runserver --settings ./project/settings.ts -p 3000  - Start on port 3000",
    "manage.ts runserver --settings ./project/settings.ts --no-bundle - Skip bundling",
  ];

  private _noBundle = false;

  override addArguments(parser: IArgumentParser): void {
    super.addArguments(parser);

    parser.addArgument("--no-bundle", {
      type: "boolean",
      default: false,
      help: "Skip frontend bundling (useful when assets are pre-built)",
    });
  }

  protected override isBundlerActive(
    settings: Record<string, unknown>,
  ): boolean {
    if (this._noBundle) {
      return false;
    }

    if (Deno.env.get("SKIP_BUNDLE") === "1") {
      return false;
    }

    const assetfilesDirs = settings.ASSETFILES_DIRS;
    return Array.isArray(assetfilesDirs) && assetfilesDirs.length > 0;
  }

  protected override async startBundler(
    settings: Record<string, unknown>,
    settingsPath: string,
  ): Promise<((request?: Request) => Response) | undefined> {
    if (this._noBundle) {
      return undefined;
    }

    if (Deno.env.get("SKIP_BUNDLE") === "1") {
      this.info("Skipping bundling (SKIP_BUNDLE=1)");
      return undefined;
    }

    const assetfilesDirs = settings.ASSETFILES_DIRS;
    if (!Array.isArray(assetfilesDirs) || assetfilesDirs.length === 0) {
      return undefined;
    }

    try {
      const bundleCmd = new BundleCommand();
      bundleCmd.setConsole(this.stdout, this.stderr);
      this.bundler = bundleCmd;

      this.info("Bundling frontend...");

      const result = await bundleCmd.bundleAndWatch({
        settingsPath,
        liveReloadHub: this.liveReloadHub ?? undefined,
      });

      if (!result.success) {
        this.warn(`Bundling failed: ${result.error}`);
        return undefined;
      }

      return (request?: Request) => bundleCmd.createHmrResponse(request);
    } catch (error) {
      this.warn(`Bundling failed: ${error}`);
      return undefined;
    }
  }

  override async handle(
    options: Parameters<StaticfilesRunServerCommand["handle"]>[0],
  ): ReturnType<StaticfilesRunServerCommand["handle"]> {
    this._noBundle = (options.args["no-bundle"] as boolean) ?? false;
    return super.handle(options);
  }
}
