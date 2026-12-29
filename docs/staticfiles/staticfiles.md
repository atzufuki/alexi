# Static Files & Asset Bundling

Alexi provides Django-style static file handling in `@alexi/core/staticfiles`
for discovering, collecting, and serving CSS, JavaScript, images, and other
static assets.

> **Pure-TS core vs. opt-in bundler (`@alexi/bundler`):**
> `@alexi/core/staticfiles` is 100% pure TypeScript with zero native/npm
> dependencies — it provides finders, `StaticFilesStorage`,
> `StaticFilesMiddleware` / `MediaFilesMiddleware`, and the `collectstatic`
> management command. Client and Service Worker TypeScript bundling (`esbuild`,
> `BundleCommand`, `ASSETFILES_DIRS`, and HMR in `runserver`) lives in the
> opt-in **`@alexi/bundler`** package (`BundlerConfig`).

## Overview

Static files in Alexi follow Django's conventions:

- **Finders** locate files in app `static/` directories and `STATICFILES_DIRS`
- **Storage** (`StaticFilesStorage`, unified onto `@alexi/core/storage`) reads
  and serves collected static files and plugs into `STORAGES.staticfiles`
- **Middleware** (`StaticFilesMiddleware`, `MediaFilesMiddleware`) intercepts
  requests and serves static/media content with path-traversal protection
- **`@alexi/bundler`** (optional) compiles TypeScript frontend and Service
  Worker entrypoints declared in `ASSETFILES_DIRS`

In development, files are served directly from source directories. In
production, run `collectstatic` to gather all files into `STATIC_ROOT`.

---

## Configuration

### Settings

Configure static files (and optionally `@alexi/bundler`) in
`project/settings.ts`:

```ts
// project/settings.ts
import { StaticfilesConfig, StaticFilesStorage } from "@alexi/core/staticfiles";
import { FileSystemStorage } from "@alexi/core/storage/backends/filesystem";
import { BundlerConfig } from "@alexi/bundler"; // optional: only if bundling TS/SW assets

export const INSTALLED_APPS = [
  StaticfilesConfig,
  BundlerConfig, // optional
  // ... your apps
];

// URL prefix for static files
export const STATIC_URL = "/static/";

// Directory for collected static files (production)
export const STATIC_ROOT = "./staticfiles";

// Additional directories to search (optional)
export const STATICFILES_DIRS = [
  "./assets",
  "./vendor/static",
];

// Django 4.2+ STORAGES configuration
export const STORAGES = {
  default: {
    BACKEND: new FileSystemStorage({ location: "./media", baseUrl: "/media/" }),
  },
  staticfiles: {
    BACKEND: new StaticFilesStorage({
      location: STATIC_ROOT,
      baseUrl: STATIC_URL,
    }),
  },
};

export const DEBUG = true;
```

### Directory Structure

Static files follow a namespaced convention to avoid conflicts across apps:

```
src/
├── myapp/
│   └── static/
│       └── myapp/           # Namespace matches app name
│           ├── css/
│           │   └── styles.css
│           ├── js/
│           │   └── app.js
│           └── images/
│               └── logo.png
│
└── anotherapp/
    └── static/
        └── anotherapp/
            └── ...
```

Files are accessed via URL: `/static/myapp/css/styles.css`

---

## Finders

Finders locate static files on the filesystem. `@alexi/core/staticfiles`
provides two built-in finders plus a combined wrapper:

### `AppDirectoriesFinder`

Searches for files in each installed app's `<appPath>/static/` directory:

```ts
import { AppDirectoriesFinder } from "@alexi/core/staticfiles";

const finder = new AppDirectoriesFinder({
  installedApps: ["myapp", "anotherapp"],
  appPaths: {
    myapp: "./src/myapp",
    anotherapp: "./src/anotherapp",
  },
  projectRoot: Deno.cwd(),
});

// Find: /static/myapp/css/styles.css
const result = await finder.find("myapp/css/styles.css");
// → { path: "/abs/path/src/myapp/static/myapp/css/styles.css", source: "myapp" }
```

### `FileSystemFinder`

Searches additional directories (like `STATICFILES_DIRS`):

```ts
import { FileSystemFinder } from "@alexi/core/staticfiles";

const finder = new FileSystemFinder({
  directories: ["./assets", "./vendor/static"],
  projectRoot: Deno.cwd(),
});

const result = await finder.find("vendor/jquery.js");
// → { path: "/abs/path/vendor/static/vendor/jquery.js", source: "./vendor/static" }
```

### `StaticFileFinders` (Combined)

Searches multiple finders in order:

```ts
import settings from "@alexi/core/conf";
import { StaticFileFinders } from "@alexi/core/staticfiles";

const finders = StaticFileFinders.fromSettings({
  installedApps: settings.INSTALLED_APPS,
  staticFilesDirs: settings.STATICFILES_DIRS,
  projectRoot: Deno.cwd(),
});

// Searches STATICFILES_DIRS first, then app directories
const result = await finders.find("myapp/bundle.js");
```

---

## Storage

`StaticFilesStorage` extends `@alexi/core/storage`'s `FileSystemStorage` (and
therefore `Storage`), inheriting `safeJoin` path-traversal protection and
plugging directly into `STORAGES.staticfiles`:

```ts
import { StaticFilesStorage } from "@alexi/core/staticfiles";

// Production mode (reads from STATIC_ROOT)
const storage = StaticFilesStorage.forProduction({
  staticRoot: "./staticfiles",
  staticUrl: "/static/",
});

// Read file with content type and ETag
const file = await storage.read("myapp/css/styles.css");
if (file) {
  console.log(file.contentType); // "text/css; charset=utf-8"
  console.log(file.size); // 1234
  console.log(file.content); // Uint8Array
}

// Check existence and generate URL
const exists = await storage.exists("myapp/logo.png");
const url = await storage.url("myapp/logo.png");
// → "/static/myapp/logo.png"
```

---

## Middleware

### `staticFilesMiddleware`

Intercepts requests to `STATIC_URL` and serves files (returns a
`MiddlewareClass` ready for `MIDDLEWARE`):

```ts
import settings from "@alexi/core/conf";
import { staticFilesMiddleware } from "@alexi/core/staticfiles";

export const MIDDLEWARE = [
  staticFilesMiddleware({
    installedApps: ["myapp"],
    appPaths: { myapp: "./src/myapp" },
    staticUrl: "/static/",
    debug: true,
  }),
];
```

Options:

| Option                      | Type                     | Default                                 | Description                  |
| --------------------------- | ------------------------ | --------------------------------------- | ---------------------------- |
| `installedApps`             | `string[]`               | (required)                              | List of installed app names  |
| `appPaths`                  | `Record<string, string>` | (required)                              | Map of app names to paths    |
| `staticFilesDirs`           | `string[]`               | `[]`                                    | Additional directories       |
| `staticUrl`                 | `string`                 | `"/static/"`                            | URL prefix                   |
| `staticRoot`                | `string`                 | —                                       | Production static root       |
| `debug`                     | `boolean`                | `false`                                 | Development mode             |
| `devCacheControl`           | `string`                 | `"no-cache"`                            | Cache header (dev)           |
| `prodCacheControl`          | `string`                 | `"public, max-age=86400"`               | Cache header (prod)          |
| `prodImmutableCacheControl` | `string`                 | `"public, max-age=31536000, immutable"` | Cache header (hashed assets) |

### `mediaFilesMiddleware`

Serves user-uploaded media files during development with built-in path-traversal
protection:

```ts
import { mediaFilesMiddleware } from "@alexi/core/staticfiles";

export const MIDDLEWARE = [
  mediaFilesMiddleware({
    mediaRoot: "./media",
    mediaUrl: "/media/",
  }),
];
```

### `serveBundleMiddleware`

Serves bundle files from the root URL (useful for Service Worker scopes like
`/worker.js` during development):

```ts
import { serveBundleMiddleware } from "@alexi/core/staticfiles";

const bundleMiddleware = serveBundleMiddleware({
  installedApps: ["myapp"],
  appPaths: { myapp: "./src/myapp" },
  bundleFiles: ["worker.js", "bundle.js", "bundle.css"],
  debug: true,
});
```

### `staticServe`

Create a view function for URL patterns:

```ts
import settings from "@alexi/core/conf";
import { path } from "@alexi/core/urls";
import { staticServe } from "@alexi/core/staticfiles";

const serveStatic = staticServe({
  installedApps: ["myapp"],
  appPaths: { myapp: "./src/myapp" },
  debug: settings.DEBUG,
});

export const urlpatterns = [
  path("static/<path:path>", serveStatic),
];
```

---

## App Static Directory Discovery

Static files are auto-discovered by convention from `<appPath>/static/` for
every app in `INSTALLED_APPS`. Set `appPath` on your `AppConfig` (using
`import.meta.url` for published JSR packages):

```ts
// src/myapp/mod.ts
import type { AppConfig } from "@alexi/core/apps";

export const MyAppConfig: AppConfig = {
  name: "myapp",
  verboseName: "My App",
  appPath: new URL("./", import.meta.url).href,
};
```

`collectstatic` resolves both relative paths and `file://` URLs automatically.

---

## Management Commands

### `collectstatic` (`@alexi/core/staticfiles`)

Collect all static files into `STATIC_ROOT` for production:

```bash
deno run -A --unstable-kv manage.ts collectstatic --settings ./project/settings.ts

# Skip confirmation
deno run -A --unstable-kv manage.ts collectstatic --no-input --settings ./project/settings.ts

# Clear existing files first
deno run -A --unstable-kv manage.ts collectstatic --clear --settings ./project/settings.ts
```

### `bundle` (`@alexi/bundler`)

Client and Service Worker bundling is provided by the opt-in
**`@alexi/bundler`** package (`BundlerConfig` in `INSTALLED_APPS`). It uses
`esbuild` + `esbuild-deno-loader` to compile the TypeScript entrypoints
configured in `ASSETFILES_DIRS`:

```bash
# Bundle all ASSETFILES_DIRS entrypoints
deno run -A --unstable-kv manage.ts bundle --settings ./project/settings.ts

# Watch mode
deno run -A --unstable-kv manage.ts bundle --watch --settings ./project/settings.ts
```

Add `BundlerConfig` after `StaticfilesConfig` in `INSTALLED_APPS` so `bundle`
and `runserver` HMR are registered:

```ts
// project/settings.ts
import { StaticfilesConfig } from "@alexi/core/staticfiles";
import { BundlerConfig } from "@alexi/bundler";

export const INSTALLED_APPS = [
  StaticfilesConfig,
  BundlerConfig,
  // ...
];
```

---

## Content Types & Utilities

```ts
import {
  extractStaticPath,
  getContentType,
  isStaticFileRequest,
} from "@alexi/core/staticfiles";

const type = getContentType("styles.css");
// → "text/css; charset=utf-8"

if (isStaticFileRequest("/static/myapp/logo.png", "/static/")) {
  const rel = extractStaticPath("/static/myapp/logo.png", "/static/");
  // → "myapp/logo.png"
}
```

---

## Content-Hash Cache Busting (`@alexi/bundler`)

When using `@alexi/bundler`, set `options.entryNames: "[name]-[hash]"` on
non-worker entries in `ASSETFILES_DIRS`:

```ts
// project/settings.ts
import type { AssetfilesDirConfig } from "@alexi/core/apps";

export const ASSETFILES_DIRS: AssetfilesDirConfig[] = [
  {
    // Service Worker — always plain [name], no hash (SW URL must stay stable)
    path: "./src/my-app/workers/my-app",
    outputDir: "./src/my-app/static/my-app",
    entrypoints: ["worker.ts"],
    templatesDir: "./src/my-app/templates",
  },
  {
    // Frontend entry — content-hash cache busting
    path: "./src/my-app/assets/my-app",
    outputDir: "./src/my-app/static/my-app",
    entrypoints: ["document.ts"],
    options: { entryNames: "[name]-[hash]" },
  },
];
```

### How It Works

1. `bundle` passes `entryNames: "[name]-[hash]"` to `esbuild`, generating hashed
   files such as `document-a1b2c3d4.js`.
2. After the build, `bundle` writes a `staticfiles.json` manifest to
   `<outputDir>/../staticfiles.json`:

   ```json
   {
     "version": 1,
     "files": {
       "my-app/document.js": "my-app/document-a1b2c3d4.js"
     }
   }
   ```

3. `AppDirectoriesFinder.find()` reads the manifest at request time — requesting
   `/static/my-app/document.js` transparently serves
   `my-app/document-a1b2c3d4.js`.
4. Service Worker entries (`*worker*.js`, `sw.js`) always use `[name]` without a
   hash so browser SW updates work reliably.

---

## Best Practices

1. **Use namespaced directories** — Always put static files in
   `src/<app>/static/<app>/...` to avoid cross-app collisions.
2. **Run `collectstatic` for production** — Never serve uncollected source files
   in production; serve `STATIC_ROOT` via CDN or reverse proxy.
3. **Keep `@alexi/bundler` opt-in** — Server-only API projects that don't bundle
   browser TypeScript can omit `@alexi/bundler` completely and rely solely on
   pure-TS `@alexi/core/staticfiles`.
4. **Separate static and media files** — Configure `STORAGES.staticfiles` for
   immutable app assets and `STORAGES.default` for user-uploaded media.
5. **Use `{% static %}` in templates** — Register `staticContextProcessor` in
   `TEMPLATES[0].OPTIONS.contextProcessors` and reference assets with
   `{% static 'myapp/css/styles.css' %}`.
