# @alexi/bundler

Opt-in frontend and Service Worker TypeScript bundler for **Alexi**, powered by
`esbuild` and `esbuild-deno-loader`.

`@alexi/bundler` adds the `bundle` management command, Service Worker template
embedding, content-hash cache busting (`staticfiles.json`), and automatic
`esbuild` watch mode wired into `runserver`'s live-reload (`/hmr`) endpoint.

> **Why is bundling a separate package?** Server-only API projects can rely
> solely on pure-TypeScript `@alexi/core/staticfiles` without pulling `esbuild`
> into their dependency tree.

## Installation

```bash
deno add jsr:@alexi/core jsr:@alexi/bundler
```

## Exported Subpaths

| Subpath                   | Contents                                                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `@alexi/bundler`          | `BundlerConfig`, `BundleCommand`, `RunServerCommand`, `buildSWBundle`, `DEFAULT_ASSET_LOADERS`, types                        |
| `@alexi/bundler/commands` | `BundleCommand`, `RunServerCommand`, `buildSWBundle`, `DEFAULT_ASSET_LOADERS`, `BuildSWBundleOptions`, `StaticFilesManifest` |

## Configuration

### 1. Register `BundlerConfig` in `INSTALLED_APPS`

Place `BundlerConfig` after `StaticfilesConfig` so the management CLI registers
`bundle` and upgrades `runserver` with automatic bundling and live-reload:

```ts
// project/settings.ts
import { StaticfilesConfig } from "@alexi/core/staticfiles";
import { BundlerConfig } from "@alexi/bundler";

export const INSTALLED_APPS = [
  StaticfilesConfig,
  BundlerConfig,
  // ...your apps
];
```

### 2. Configure `ASSETFILES_DIRS`

Declare client and Service Worker entrypoints using `ASSETFILES_DIRS`:

```ts
// project/settings.ts
import type { AssetfilesDirConfig } from "@alexi/bundler";

export const ASSETFILES_DIRS: AssetfilesDirConfig[] = [
  {
    // Service Worker bundle — embeds DTL templates and always uses unhashed [name]
    path: "./src/myapp/workers/myapp",
    outputDir: "./src/myapp/static/myapp",
    entrypoints: ["worker.ts"],
    templatesDir: "./src/myapp/templates",
  },
  {
    // Frontend TypeScript entrypoint — supports content-hash cache busting
    path: "./src/myapp/assets/myapp",
    outputDir: "./src/myapp/static/myapp",
    entrypoints: ["document.ts"],
    options: { entryNames: "[name]-[hash]" },
  },
];
```

When `entryNames` contains `[hash]`, `bundle` writes a `staticfiles.json`
manifest that `AppDirectoriesFinder` resolves transparently at request time.
Service Worker entries (`*worker*.js`, `sw.js`) always keep stable unhashed
filenames so browser Service Worker updates work reliably.

## CLI & Live-Reload (`/hmr`)

### `manage.ts bundle`

Build all configured `ASSETFILES_DIRS` targets on demand:

```bash
# One-off build
deno run -A manage.ts bundle --settings ./project/settings.ts

# Watch mode (rebuild automatically on file save)
deno run -A manage.ts bundle --watch --settings ./project/settings.ts

# Minified production build for a single app
deno run -A manage.ts bundle --minify --app myapp --settings ./project/settings.ts
```

Available flags: `--settings` (`-s`), `--app`, `--watch` (`-w`), `--minify`
(`-m`), `--no-css`.

### `manage.ts runserver` with Unified `/hmr` Live-Reload

When `BundlerConfig` is in `INSTALLED_APPS` and `ASSETFILES_DIRS` is non-empty,
`runserver` automatically starts `esbuild` in watch mode and connects rebuilds
to the shared Server-Sent Events `/hmr` endpoint:

```bash
# Starts server + esbuild watch + /hmr browser live-reload
deno run -A --unstable-kv manage.ts runserver --settings ./project/settings.ts

# Skip frontend bundling (e.g., when assets are pre-built)
deno run -A --unstable-kv manage.ts runserver --no-bundle --settings ./project/settings.ts
```

You can also skip bundling via the `SKIP_BUNDLE=1` environment variable, or
disable `/hmr` and backend auto-reload with `--no-reload`.

## Documentation

- [Static Files & Asset Bundling](https://github.com/atzufuki/alexi/blob/main/docs/staticfiles/staticfiles.md)
- [Offline MPA Guide](https://github.com/atzufuki/alexi/blob/main/docs/offline-mpa.md)
- [Management Commands (`runserver` & `/hmr`)](https://github.com/atzufuki/alexi/blob/main/docs/core/management.md)
- [Architecture Overview](https://github.com/atzufuki/alexi/blob/main/docs/architecture.md)

## License

MIT — see [LICENSE](https://github.com/atzufuki/alexi/blob/main/LICENSE) on
[GitHub](https://github.com/atzufuki/alexi).
