/**
 * Alexi Static Files RunServer Command
 *
 * Django-style shadowing: this `RunServerCommand` subclasses and wraps the
 * core `RunServerCommand` from `@alexi/core/management`. When
 * `StaticfilesConfig` is listed in `INSTALLED_APPS`, the management system
 * discovers this command via `commands/mod.ts` and registers it under the name
 * `"runserver"`, replacing the base command — exactly as
 * `django.contrib.staticfiles` ships its own `runserver` that subclasses
 * `django.core.management.commands.runserver`.
 *
 * This command adds:
 * - Static file serving via `staticFilesMiddleware`
 * - Media file serving via `mediaFilesMiddleware` (when `MEDIA_ROOT` is set)
 *
 * For frontend TypeScript bundling (`esbuild`) + HMR, install `@alexi/bundler`
 * and add `BundlerConfig` to `INSTALLED_APPS`.
 *
 * @module @alexi/core/staticfiles/commands/runserver
 */

import { RunServerCommand as CoreRunServerCommand } from "../../management/mod.ts";
import type {
  CommandOptions,
  CommandResult,
  IArgumentParser,
  RunServerConfig,
} from "../../management/mod.ts";
import { mediaFilesMiddleware, staticFilesMiddleware } from "../middleware.ts";
import type { MiddlewareClass } from "../../middleware/mod.ts";

// =============================================================================
// RunServerCommand (staticfiles subclass)
// =============================================================================

/**
 * Static-files–aware `runserver` management command.
 *
 * Subclasses the core `RunServerCommand` and adds static and media file
 * serving, mirroring Django's `django.contrib.staticfiles` `runserver`.
 *
 * @category Management
 */
export class RunServerCommand extends CoreRunServerCommand {
  override readonly help: string =
    "Start web server with static and media file serving";
  override readonly description =
    "Starts a Django-style web server that serves the REST API, admin panel, " +
    "static files, and media files. Add BundlerConfig from @alexi/bundler to " +
    "INSTALLED_APPS to also bundle frontend TypeScript via esbuild.";

  override readonly examples = [
    "manage.ts runserver --settings ./project/settings.ts          - Start web server",
    "manage.ts runserver --settings ./project/settings.ts -p 3000  - Start on port 3000",
    "manage.ts runserver --settings ./project/settings.ts --insecure - Serve static files with DEBUG=false",
  ];

  private _insecure = false;

  override addArguments(parser: IArgumentParser): void {
    super.addArguments(parser);

    parser.addArgument("--insecure", {
      type: "boolean",
      default: false,
      help: "Serve static files via finders even when DEBUG is false",
    });
  }

  override async handle(options: CommandOptions): Promise<CommandResult> {
    this._insecure = Boolean(options.args.insecure);
    return await super.handle(options);
  }

  /**
   * Return static-file and media-file middleware to prepend to the application
   * middleware stack, populated with the app names, app paths, and
   * `STATICFILES_DIRS` collected from settings during `loadInstalledApps()`.
   */
  protected override async getExtraMiddleware(
    settings: Record<string, unknown>,
    config: RunServerConfig,
  ): Promise<MiddlewareClass[]> {
    const middleware: MiddlewareClass[] = [];

    if (this.appNames.length > 0 || this.staticFilesDirs.length > 0) {
      const staticUrl = (settings.STATIC_URL as string | undefined) ??
        "/static/";
      const staticRoot = settings.STATIC_ROOT as string | undefined;
      const debug = config.debug || this._insecure;

      middleware.push(
        staticFilesMiddleware({
          installedApps: this.appNames,
          appPaths: this.appPaths,
          staticFilesDirs: this.staticFilesDirs,
          projectRoot: this.projectRoot,
          staticUrl,
          staticRoot,
          debug,
        }),
      );
    }

    // Automatically serve MEDIA_URL → MEDIA_ROOT in development
    const mediaRoot = settings.MEDIA_ROOT as string | undefined;
    if (mediaRoot) {
      const mediaUrl = (settings.MEDIA_URL as string | undefined) ?? "/media/";
      middleware.push(mediaFilesMiddleware({ mediaRoot, mediaUrl }));
    }

    return middleware;
  }
}
