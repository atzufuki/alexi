# Asset Bundler (`@alexi/bundler`)

`@alexi/bundler` is Alexi's opt-in frontend and Service Worker TypeScript
bundler (Django ecosystem equivalent: `django-vite`), powered by `esbuild` and
`@luca/esbuild-deno-loader`.

It provides:

- The `manage.ts bundle` management command (`--watch`, `--minify`, `--debug`,
  `--app`, `--no-css`).
- Automatic DTL template embedding into Service Worker bundles via the virtual
  `alexi:templates` module and `MemoryTemplateLoader` (`templateRegistry`).
- Content-hash cache busting (`entryNames: "[name]-[hash]"`) with automatic
  `staticfiles.json` manifest generation for `AppDirectoriesFinder`.
- Seamless live-reload (`/hmr`) integration with `manage.ts runserver`.

## Why Bundling Lives Outside `@alexi/core`

`@alexi/core` follows a strict **100% pure-TypeScript, zero-FFI/npm** invariant
(depending only on `@std/path`) so it runs cleanly on Deno Deploy and inside
Browser Service Workers without native binaries or Node/npm shims.

Because frontend bundling requires `esbuild` (a native binary via `npm:esbuild`)
and `esbuild-deno-loader`, it is isolated in `@alexi/bundler`:

- Server-only API or SSR projects that do not bundle client TypeScript can use
  `@alexi/core/staticfiles` alone with zero `esbuild` overhead.
- Full-stack MPA / Service Worker projects add `@alexi/bundler` only when they
  need TypeScript asset compilation.

## Installation

```bash
deno add jsr:@alexi/bundler
```

### Exported Subpaths

| Subpath                   | Exports                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@alexi/bundler`          | `BundlerConfig`, `BundleCommand`, `RunServerCommand`, `buildSWBundle`, `DEFAULT_ASSET_LOADERS`, `BuildSWBundleOptions`, `DiscoveredTemplate`, `StaticFilesManifest`, `AssetfilesDirConfig` |
| `@alexi/bundler/commands` | `BundleCommand`, `RunServerCommand`, `buildSWBundle`, `DEFAULT_ASSET_LOADERS`, `BuildSWBundleOptions`, `DiscoveredTemplate`, `StaticFilesManifest`                                         |

## Setup & Configuration

### 1. Add `BundlerConfig` to `INSTALLED_APPS`

Register `BundlerConfig` **after** `StaticfilesConfig` in `project/settings.ts`
so Alexi's management command loader registers `bundle` and upgrades `runserver`
with automatic `esbuild` bundling and `/hmr` live-reload:

```ts
// project/settings.ts
import { StaticfilesConfig } from "@alexi/core/staticfiles";
import { BundlerConfig } from "@alexi/bundler";
import { MyAppConfig } from "@myapp/mod.ts";

export const INSTALLED_APPS = [
  StaticfilesConfig,
  BundlerConfig,
  MyAppConfig,
];
```

### 2. Configure `ASSETFILES_DIRS`

Declare frontend and Service Worker TypeScript entrypoints via `ASSETFILES_DIRS`
(`AssetfilesDirConfig[]`, exported from both `@alexi/bundler` and
`@alexi/core/apps`):

```ts
// project/settings.ts
import type { AssetfilesDirConfig } from "@alexi/bundler";

export const ASSETFILES_DIRS: AssetfilesDirConfig[] = [
  {
    // Service Worker bundle — embeds DTL templates and keeps unhashed worker.js
    path: "./src/myapp/workers/myapp",
    outputDir: "./src/myapp/static/myapp",
    entrypoints: ["worker.ts"],
    templatesDir: "./src/myapp/templates",
  },
  {
    // Client-side TypeScript entrypoint — supports content-hash cache busting
    path: "./src/myapp/assets/myapp",
    outputDir: "./src/myapp/static/myapp",
    entrypoints: ["document.ts"],
    options: {
      minify: false,
      sourceMaps: true,
      entryNames: "[name]-[hash]",
    },
  },
];
```

#### `AssetfilesDirConfig` Reference

| Property             | Type       | Required | Description                                                                                    |
| -------------------- | ---------- | -------- | ---------------------------------------------------------------------------------------------- |
| `path`               | `string`   | Yes      | Source directory containing TypeScript entrypoints (relative to project root).                 |
| `outputDir`          | `string`   | Yes      | Output directory for compiled `.js` bundles (typically `<app>/static/<namespace>`).            |
| `entrypoints`        | `string[]` | Yes      | Entrypoint filenames relative to `path` (e.g. `["worker.ts"]`, `["document.ts"]`).             |
| `templatesDir`       | `string`   | No       | Directory of `.html` DTL templates to embed into Service Worker bundles via `alexi:templates`. |
| `options.minify`     | `boolean`  | No       | Enable minification for this target (can also be toggled globally via `--minify`).             |
| `options.sourceMaps` | `boolean`  | No       | Emit source maps alongside bundles.                                                            |
| `options.external`   | `string[]` | No       | Module specifiers to leave external instead of bundling.                                       |
| `options.entryNames` | `string`   | No       | esbuild output filename pattern (default `"[name]"`; use `"[name]-[hash]"` for cache busting). |

### Content-Hash Cache Busting (`staticfiles.json`)

When `options.entryNames` contains `[hash]` (for example `"[name]-[hash]"`):

1. `esbuild` writes the fingerprinted bundle (e.g. `document-a1b2c3d4.js`).
2. `@alexi/bundler` writes/merges a `staticfiles.json` manifest
   (`StaticFilesManifest`) mapping logical names (`"myapp/document.js"`) to
   hashed filenames (`"myapp/document-a1b2c3d4.js"`).
3. `AppDirectoriesFinder` in `@alexi/core/staticfiles` resolves logical names
   through `staticfiles.json` transparently at request time, and any `.html`
   files in `outputDir` referencing the unhashed filename are rewritten.
4. **Service Workers are never hashed:** Entry filenames matching `*worker*.js`
   or `sw.js` always use `[name]` regardless of `entryNames`, preserving the
   browser's native byte-diff Service Worker update lifecycle.

### Binary Asset Loaders (`DEFAULT_ASSET_LOADERS`)

`@alexi/bundler` includes a built-in binary asset plugin that runs ahead of
`esbuild-deno-loader` so importing static binary assets (such as images, fonts,
or `.wasm` files) works seamlessly without failing ESM resolution. Default
extensions mapped to esbuild's `"binary"` loader (`Uint8Array`) are exported as
`DEFAULT_ASSET_LOADERS`: `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.ico`,
`.svg`, `.wasm`, `.ttf`, `.otf`, `.woff`, `.woff2`. When calling
`buildSWBundle()` programmatically, pass `loaders` to add or override mappings.

## `manage.ts bundle` Command

Build all targets declared in `ASSETFILES_DIRS`:

```bash
# Standard development build
deno run -A manage.ts bundle --settings ./project/settings.ts

# Watch mode — rebuild automatically when source files change
deno run -A manage.ts bundle --watch --settings ./project/settings.ts

# Minified production build
deno run -A manage.ts bundle --minify --settings ./project/settings.ts

# Verbose diagnostic output (global management flag)
deno run -A manage.ts bundle --debug --settings ./project/settings.ts

# Bundle a single app only
deno run -A manage.ts bundle --app myapp --settings ./project/settings.ts
```

### CLI Flags

| Flag                | Alias | Description                                                                             |
| ------------------- | ----- | --------------------------------------------------------------------------------------- |
| `--settings <path>` | `-s`  | Settings module path (falls back to `ALEXI_SETTINGS_MODULE` or `project/*.settings.ts`) |
| `--app <name>`      | —     | Bundle only targets belonging to a specific app                                         |
| `--watch`           | `-w`  | Keep watching source files and rebuild on save                                          |
| `--minify`          | `-m`  | Minify output for production deployments                                                |
| `--no-css`          | —     | Skip CSS bundling                                                                       |
| `--debug`           | —     | Global management CLI flag enabling verbose build logs and diagnostics                  |

Set `SKIP_BUNDLE=1` in the environment (for example in CI pipelines where
bundles are pre-built) to make `bundle` exit cleanly without running `esbuild`.

## Automatic Service Worker Template Embedding

Browser Service Workers cannot read `.html` files from disk. When bundling a
Service Worker entrypoint (`worker.ts`, `sw.ts`, etc.), `@alexi/bundler`
automatically discovers all `.html` templates and embeds them into the bundle so
`templateView` and class-based views render identically offline and on the
server:

1. **Discovery:** Scans the target's `templatesDir` and/or all directories
   configured via `TEMPLATES` (`APP_DIRS: true` discovers `<appPath>/templates/`
   for every app in `INSTALLED_APPS`, plus explicit `DIRS`).
2. **Virtual module (`alexi:templates`):** Generates a virtual TypeScript module
   importing `templateRegistry` (the global `MemoryTemplateLoader` instance from
   `@alexi/core/views`) and calling `templateRegistry.register(name, source)`
   for every discovered `.html` template.
3. **Automatic wrapping:** Wraps the Service Worker entry with
   `import "alexi:templates";` before re-exporting the worker module.
4. **Runtime lookup:** Inside the Service Worker, `@alexi/core/views`'s
   `globalChainLoader` checks `templateRegistry` (`MemoryTemplateLoader`) first,
   finding every embedded template with zero filesystem access.

For direct programmatic builds (such as custom scripts or tests), you can invoke
`buildSWBundle(options)` exported from `@alexi/bundler`:

```ts
import { buildSWBundle } from "@alexi/bundler";

await buildSWBundle({
  entryPoint: "./src/myapp/workers/myapp/worker.ts",
  outputPath: "./src/myapp/static/myapp/worker.js",
  minify: true,
  templates: [
    { name: "myapp/index.html", source: "<h1>Offline Ready</h1>" },
  ],
});
```

## Live-Reload (`/hmr`) Integration with `runserver`

When `BundlerConfig` is listed after `StaticfilesConfig` in `INSTALLED_APPS`,
`@alexi/bundler`'s `RunServerCommand` replaces the base `runserver` command
while inheriting all static and media file serving behavior:

```bash
# Starts HTTP server + esbuild watch mode + SSE /hmr live-reload
deno run -A --unstable-kv manage.ts runserver --settings ./project/settings.ts
```

What happens during development when `DEBUG = true` and `ASSETFILES_DIRS` is
non-empty:

1. `runserver` runs an initial `BundleCommand.bundleAndWatch()` pass before
   serving traffic.
2. Source edits in your frontend assets, Service Worker, or templates trigger
   automatic incremental rebuilds.
3. Each completed rebuild notifies the shared `LiveReloadHub`, pushing a
   Server-Sent Event over `/hmr` so open browser tabs reload immediately without
   restarting the Deno server.
4. Backend `.ts` changes restart the Deno server process automatically and
   refresh connected tabs once the server is back up.

### Controlling Bundling & Reloading in `runserver`

```bash
# Skip frontend bundling (e.g., use pre-built static assets)
deno run -A --unstable-kv manage.ts runserver --no-bundle --settings ./project/settings.ts

# Same via environment variable
SKIP_BUNDLE=1 deno run -A --unstable-kv manage.ts runserver --settings ./project/settings.ts

# Disable both backend auto-reload and /hmr browser live-reload
deno run -A --unstable-kv manage.ts runserver --no-reload --settings ./project/settings.ts
```

## Production Workflow

In production (for example Deno Deploy or Docker), pre-build minified bundles
and collect static files ahead of serving `project/http.ts`:

```bash
deno run -A manage.ts bundle --minify --settings ./project/production.ts
deno run -A manage.ts collectstatic --no-input --settings ./project/production.ts
ALEXI_SETTINGS_MODULE=./project/production.ts deno serve -A --unstable-kv project/http.ts
```

## Related Guides

- [Static Files (`@alexi/core/staticfiles`)](./staticfiles/staticfiles.md)
- [Offline MPA Guide](./offline-mpa.md)
- [Management Commands (`runserver` & `/hmr`)](./core/management.md)
- [Settings Reference (`ASSETFILES_DIRS`)](./core/settings.md)
- [Architecture Overview](./architecture.md)
