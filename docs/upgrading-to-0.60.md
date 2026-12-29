# Upgrading from Alexi 0.53.x to 0.60.0

Alexi **v0.60.0** consolidates the 15 micro-packages from `0.53.x` into a
Django-aligned **7-package architecture**: one pure-TypeScript, zero-FFI core
package (`@alexi/core`) plus focused opt-in packages for DRF, PostgreSQL,
SQLite, Cloudflare Workers adapters (`@alexi/cloudflare`, starting with
`@alexi/cloudflare/d1`), asset bundling, and project scaffolding.

This guide walks you step by step through upgrading an existing `0.53.x` project
to `0.60.0`.

> **Need the big picture first?** See the
> [Architecture Overview](./architecture.md) for the rationale and module map
> behind v0.60.0.

---

## Table of Contents

1. [Step 1: Update `deno.jsonc` Dependencies](#step-1-update-denojsonc-dependencies)
2. [Step 2: Migrate Import Paths (0.53.x → 0.60.0)](#step-2-migrate-import-paths-053x--0600)
3. [Step 3: Apply Code & Configuration Breaking Changes](#step-3-apply-code--configuration-breaking-changes)
   - [Consistent `camelCase` APIs & `Model.meta`](#1-consistent-camelcase-apis--modelmeta)
   - [Settings, Two-Phase `INSTALLED_APPS`, `STORAGES`, `TEMPLATES` & `CACHES`](#2-settings-two-phase-installed_apps-storages-templates--caches)
   - [Unified `RequestContext`](#3-unified-requestcontext)
   - [Django-Style Middleware Lifecycle](#4-django-style-middleware-lifecycle)
   - [Admin (`admin.site`, Autodiscovery & Inlines)](#5-admin-adminsite-autodiscovery--inlines)
   - [REST Framework (`@alexi/restframework`)](#6-rest-framework-alexirestframework)
   - [Security Defaults (Auto-Escaping, CSRF & Verified JWTs)](#7-security-defaults-auto-escaping-csrf--verified-jwts)
   - [Native Desktop Migration (`@alexi/webui` / `@alexi/capacitor` → `deno desktop`)](#8-native-desktop-migration-alexiwebui--alexicapacitor--deno-desktop)
4. [Step 4: Verification Checklist](#step-4-verification-checklist)

---

## Step 1: Update `deno.jsonc` Dependencies

In `0.53.x`, a typical full-stack project declared 12–15 separate `@alexi/*`
packages in `deno.jsonc`. In `0.60.0`, almost everything lives under
`@alexi/core` with subpath exports, so you only declare `@alexi/core` plus the
opt-in packages your project actually uses.

### Before (`0.53.x`)

```jsonc
{
  "imports": {
    "@alexi/core": "jsr:@alexi/core@^0.53.6",
    "@alexi/core/management": "jsr:@alexi/core@^0.53.6/management",
    "@alexi/db": "jsr:@alexi/db@^0.53.6",
    "@alexi/db/backends/denokv": "jsr:@alexi/db@^0.53.6/backends/denokv",
    "@alexi/db/backends/indexeddb": "jsr:@alexi/db@^0.53.6/backends/indexeddb",
    "@alexi/db/backends/rest": "jsr:@alexi/db@^0.53.6/backends/rest",
    "@alexi/urls": "jsr:@alexi/urls@^0.53.6",
    "@alexi/middleware": "jsr:@alexi/middleware@^0.53.6",
    "@alexi/views": "jsr:@alexi/views@^0.53.6",
    "@alexi/staticfiles": "jsr:@alexi/staticfiles@^0.53.6",
    "@alexi/restframework": "jsr:@alexi/restframework@^0.53.6",
    "@alexi/auth": "jsr:@alexi/auth@^0.53.6",
    "@alexi/admin": "jsr:@alexi/admin@^0.53.6",
    "@alexi/storage": "jsr:@alexi/storage@^0.53.6",
    "@alexi/storage/backends/filesystem": "jsr:@alexi/storage@^0.53.6/backends/filesystem",
    "@alexi/storage/backends/memory": "jsr:@alexi/storage@^0.53.6/backends/memory",
    "@alexi/storage/backends/firebase": "jsr:@alexi/storage@^0.53.6/backends/firebase",
    "@alexi/types": "jsr:@alexi/types@^0.53.6",
    "@alexi/webui": "jsr:@alexi/webui@^0.53.6",
    "@alexi/capacitor": "jsr:@alexi/capacitor@^0.53.6"
  }
}
```

### After (`0.60.0`)

```jsonc
{
  "imports": {
    // Core framework (all @alexi/core/* subpaths resolve automatically in Deno 2)
    "@alexi/core": "jsr:@alexi/core@^0.60.0",
    "@alexi/core/management": "jsr:@alexi/core@^0.60.0/management",

    // Opt-in packages — include only what your project uses:
    "@alexi/restframework": "jsr:@alexi/restframework@^0.60.0", // REST APIs & OpenAPI 3.1
    "@alexi/postgres": "jsr:@alexi/postgres@^0.60.0", // PostgreSQL driver (npm:pg)
    "@alexi/sqlite": "jsr:@alexi/sqlite@^0.60.0", // SQLite native FFI driver
    "@alexi/cloudflare": "jsr:@alexi/cloudflare@^0.60.0", // Cloudflare Workers adapters (e.g. @alexi/cloudflare/d1)
    "@alexi/bundler": "jsr:@alexi/bundler@^0.60.0" // esbuild client/SW bundling
  },
  "compilerOptions": {
    "lib": ["deno.ns", "deno.unstable", "dom", "dom.iterable", "esnext"],
    "strict": true
  }
}
```

> **Note on Deno 2 subpath resolution:** Mapping
> `"@alexi/core": "jsr:@alexi/core@^0.60.0"` lets Deno 2 automatically resolve
> every exported subpath (`@alexi/core/db`, `@alexi/core/urls`,
> `@alexi/core/auth`, `@alexi/core/admin`, `@alexi/core/db/backends/denokv`,
> etc.) without listing each subpath manually.

### Tip: Testing Against a Local Checkout Before JSR Publication

If you are migrating before `0.60.0` is published on JSR (or testing against
local framework changes), use Deno 2's
[`"links"`](https://docs.deno.com/runtime/fundamentals/configuration/#links)
option in your project's `deno.jsonc` pointing to a local checkout of `alexi`,
with **unversioned** JSR specifiers:

```jsonc
{
  "links": [
    "../alexi"
  ],
  "imports": {
    "@alexi/core": "jsr:@alexi/core",
    "@alexi/restframework": "jsr:@alexi/restframework",
    "@alexi/bundler": "jsr:@alexi/bundler"
  }
}
```

> **Important:** Deno only resolves a linked local package when the import's
> version constraint matches the `"version"` declared in the local checkout's
> `deno.jsonc` (or when no version constraint is specified). Before `0.60.0` is
> cut, the `develop` checkout still carries `"version": "0.53.6"`, so writing
> `jsr:@alexi/core@^0.60.0` causes Deno to ignore `"links"` and fail against
> JSR. Use unversioned `jsr:@alexi/*` (or a constraint matching the local
> checkout version, such as `^0.53.6`) while linked, and switch to `^0.60.0`
> once you remove `"links"` after publication.

Deno resolves workspace members (`@alexi/core`, `@alexi/restframework`,
`@alexi/postgres`, `@alexi/sqlite`, `@alexi/cloudflare`, `@alexi/bundler`)
directly from your local `../alexi` checkout (you can also link individual
package directories such as `"../alexi/src/core"`). Remove `"links"` once you
switch to the published JSR release.

---

## Step 2: Migrate Import Paths (0.53.x → 0.60.0)

Update all framework imports across `project/` and `src/` using the mapping
below.

### Core & Consolidated Packages

| 0.53.x Import                        | 0.60.0 Import                             | Notes                                                                                                                                                                  |
| ------------------------------------ | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@alexi/core`                        | `@alexi/core`                             | Unchanged (`Application`, `getHttpApplication`, `getWorkerApplication`, `setup`)                                                                                       |
| `@alexi/core/conf`                   | `@alexi/core/conf`                        | Default export `settings` preferred over deprecated named `conf`                                                                                                       |
| `@alexi/core/management`             | `@alexi/core/management`                  | Unchanged (server-only CLI, `BaseCommand`, `ManagementUtility`, system checks)                                                                                         |
| `@alexi/types`                       | `@alexi/core/apps`                        | `AppConfig`, `InstalledApp`, `TemplatesConfig`, `AssetfilesDirConfig`; `onAppRegistered` removed (use `AppConfig.ready()`)                                             |
| `@alexi/urls`                        | `@alexi/core/urls`                        | `path`, `rePath`, `include`, `reverse`, `resolve`, `redirect`                                                                                                          |
| `@alexi/middleware`                  | `@alexi/core/middleware`                  | `BaseMiddleware`, `SecurityMiddleware`, `CommonMiddleware`, `CsrfViewMiddleware`, `CorsMiddleware`, `LoggingMiddleware`, `ErrorHandlerMiddleware`                      |
| `@alexi/middleware/config`           | `@alexi/core/middleware/config`           | `MiddlewareConfig`                                                                                                                                                     |
| `@alexi/views`                       | `@alexi/core/views`                       | CBVs (`View`, `TemplateView`, `ListView`, `DetailView`, `FormView`, `CreateView`, `UpdateView`, `DeleteView`, `RedirectView`, `WebSocketView`), DTL engine, `markSafe` |
| `@alexi/views/config`                | `@alexi/core/views/config`                | `ViewsConfig`                                                                                                                                                          |
| `@alexi/db`                          | `@alexi/core/db`                          | `DbConfig`, `Model`, `Manager`, `QuerySet`, fields, `Q`, `F`, `atomic`, aggregates                                                                                     |
| `@alexi/db/models`                   | `@alexi/core/db/models`                   | Model base classes & registry                                                                                                                                          |
| `@alexi/db/fields`                   | `@alexi/core/db/fields`                   | Field classes                                                                                                                                                          |
| `@alexi/db/query`                    | `@alexi/core/db/query`                    | `QuerySet`, `Q`, `F`, aggregates                                                                                                                                       |
| `@alexi/db/setup`                    | `@alexi/core/db/setup`                    | `setup`, `getBackend`, `registerBackend`                                                                                                                               |
| `@alexi/db/migrations`               | `@alexi/core/db/migrations`               | `Migration`, migration loader & executor                                                                                                                               |
| `@alexi/db/migrations/schema`        | `@alexi/core/db/migrations/schema`        | `SchemaEditor` abstractions                                                                                                                                            |
| `@alexi/db/backends/denokv`          | `@alexi/core/db/backends/denokv`          | `DenoKVBackend`                                                                                                                                                        |
| `@alexi/db/backends/indexeddb`       | `@alexi/core/db/backends/indexeddb`       | `IndexedDBBackend`                                                                                                                                                     |
| `@alexi/db/backends/rest`            | `@alexi/core/db/backends/rest`            | `RestBackend`                                                                                                                                                          |
| `@alexi/auth`                        | `@alexi/core/auth`                        | `AuthConfig`, `AbstractUser`, `AuthenticationMiddleware`, `loginRequired`, `permissionRequired`, `login`, `logout`, `SessionAuthentication`                            |
| `@alexi/auth/jwt`                    | `@alexi/core/auth/jwt`                    | `createTokenPair`, `verifyToken`, `decodeToken`, `getSecretKey`                                                                                                        |
| `@alexi/auth/models`                 | `@alexi/core/auth/models`                 | `AbstractUser`                                                                                                                                                         |
| `@alexi/auth/commands`               | `@alexi/core/auth/commands`               | `CreateSuperuserCommand`                                                                                                                                               |
| `@alexi/admin`                       | `@alexi/core/admin`                       | `admin`, `AdminConfig`, `AdminSite`, `ModelAdmin`, `TabularInline`, `StackedInline`, `register`                                                                        |
| `@alexi/admin/urls`                  | `@alexi/core/admin/urls`                  | `AdminRouter`, `getAdminUrls`                                                                                                                                          |
| `@alexi/admin/introspection`         | `@alexi/core/admin/introspection`         | Model/field introspection helpers                                                                                                                                      |
| `@alexi/admin/options`               | `@alexi/core/admin/options`               | Admin option types & defaults                                                                                                                                          |
| `@alexi/admin/templates/mpa`         | `@alexi/core/admin/templates/mpa`         | Admin MPA base template helpers                                                                                                                                        |
| `@alexi/mail`                        | `@alexi/core/mail`                        | `sendMail`, `EmailMessage`, `EmailMultiAlternatives`, `getConnection`                                                                                                  |
| `@alexi/mail/backends/smtp`          | `@alexi/core/mail/backends/smtp`          | `SmtpEmailBackend`                                                                                                                                                     |
| `@alexi/mail/backends/console`       | `@alexi/core/mail/backends/console`       | `ConsoleEmailBackend`                                                                                                                                                  |
| `@alexi/mail/backends/file`          | `@alexi/core/mail/backends/file`          | `FileEmailBackend`                                                                                                                                                     |
| `@alexi/mail/backends/memory`        | `@alexi/core/mail/backends/memory`        | `MemoryEmailBackend`, `outbox`                                                                                                                                         |
| `@alexi/mail/backends/dummy`         | `@alexi/core/mail/backends/dummy`         | `DummyEmailBackend`                                                                                                                                                    |
| `@alexi/storage`                     | `@alexi/core/storage`                     | `Storage`, `configureStorages`, `storages`, `getStorage`, `SuspiciousFileOperation`                                                                                    |
| `@alexi/storage/backends/filesystem` | `@alexi/core/storage/backends/filesystem` | `FileSystemStorage`                                                                                                                                                    |
| `@alexi/storage/backends/memory`     | `@alexi/core/storage/backends/memory`     | `MemoryStorage`                                                                                                                                                        |
| `@alexi/storage/backends/s3`         | `@alexi/core/storage/backends/s3`         | `S3Storage`                                                                                                                                                            |
| `@alexi/storage/backends/firebase`   | `@alexi/core/storage/backends/firebase`   | `FirebaseStorage`                                                                                                                                                      |
| `@alexi/staticfiles`                 | `@alexi/core/staticfiles`                 | `StaticfilesConfig`, finders, `StaticFilesStorage`, `StaticFilesMiddleware`, `MediaFilesMiddleware` (no `esbuild` dependency)                                          |
| `@alexi/staticfiles/commands`        | `@alexi/core/staticfiles/commands`        | `CollectStaticCommand` (`BundleCommand` moved to `@alexi/bundler`)                                                                                                     |

### Extracted & Removed Packages

| 0.53.x Import                                                               | 0.60.0 Import                                | Notes                                                                                                                                       |
| --------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `@alexi/db/backends/postgres`                                               | `@alexi/postgres`                            | `PostgresBackend`, `PostgresSchemaEditor`; schema editor also at `@alexi/postgres/schema`                                                   |
| `@alexi/db/backends/sqlite`                                                 | `@alexi/sqlite`                              | `SQLiteBackend`, `SQLiteSchemaEditor`; schema editor also at `@alexi/sqlite/schema` (requires `--unstable-ffi`)                             |
| `@alexi/staticfiles` (`BundleCommand`, `RunServerCommand`, `buildSWBundle`) | `@alexi/bundler` / `@alexi/bundler/commands` | Add `BundlerConfig` to `INSTALLED_APPS` if your project bundles frontend/SW assets                                                          |
| `@alexi/restframework`                                                      | `@alexi/restframework`                       | Unchanged root; added subpaths `/views`, `/exceptions`, `/status`, `/parsers`, `/schema`                                                    |
| `@alexi/webui`                                                              | _(removed)_                                  | Replaced by Deno 2.9+ `deno desktop` — see [Native Desktop Migration](#8-native-desktop-migration-alexiwebui--alexicapacitor--deno-desktop) |
| `@alexi/capacitor`                                                          | _(removed)_                                  | Dropped; use standard PWA / Service Worker or `deno desktop`                                                                                |

### New `@alexi/core/*` Subpaths in 0.60.0

These subpaths are newly available inside `@alexi/core`:

- `@alexi/core/apps` — `apps` (`AppRegistry`), `AppConfig`, `TemplatesConfig`
- `@alexi/core/exceptions` — `Http404`, `ImproperlyConfigured`,
  `SuspiciousOperation`, `ValidationError`, `PermissionDenied`
- `@alexi/core/signals` — `preSave`, `postSave`, `preDelete`, `postDelete`
- `@alexi/core/http` — `getRequestContext`, `setRequestContext`, `HttpResponse`,
  `JsonResponse`, `EventStreamResponse`, `sseResponse`, `getObjectOr404`,
  `getListOr404`, `redirect`, `render`
- `@alexi/core/forms` — `Form`, `ModelForm`, field validation & widgets
- `@alexi/core/cache` — `CACHES`, `caches`, `cache`, `MemoryCache`,
  `DenoKVCache`, `DummyCache`, `cachePage`, `CacheMiddleware`
- `@alexi/core/sessions` — `SessionsConfig`, `SessionMiddleware`,
  `SignedCookieSessionBackend`, `DenoKVSessionBackend`,
  `DatabaseSessionBackend`, `MemorySessionBackend`, `login`, `logout`,
  `getSession`
- `@alexi/core/messages` — `MessagesConfig`, `MessageMiddleware`, `messages`,
  `CookieStorage`, `SessionStorage`, `FallbackStorage`,
  `messagesContextProcessor`
- `@alexi/core/test` — `TestClient`, `overrideSettings`, `assertStatus`,
  `assertRedirects`, `assertContains`, `assertNotContains`

---

## Step 3: Apply Code & Configuration Breaking Changes

### 1. Consistent `camelCase` APIs & `Model.meta`

All public TypeScript methods, class properties, and options across
`@alexi/core` and `@alexi/restframework` now use **`camelCase`** consistently
(only settings constants remain `UPPER_SNAKE_CASE`).

| 0.53.x (`snake_case`)                    | 0.60.0 (`camelCase`)                   | Applies To                                               |
| ---------------------------------------- | -------------------------------------- | -------------------------------------------------------- |
| `View.as_view()` / `ViewSet.as_view()`   | `View.asView()` / `ViewSet.asView()`   | CBVs, `APIView`, `ViewSet`                               |
| `serializer_class`                       | `serializerClass`                      | `GenericAPIView`, `ModelViewSet`, `ReadOnlyModelViewSet` |
| `authentication_classes`                 | `authenticationClasses`                | `APIView`, `ViewSet`                                     |
| `permission_classes`                     | `permissionClasses`                    | `APIView`, `ViewSet`                                     |
| `renderer_classes`                       | `rendererClasses`                      | `APIView`, `ViewSet`                                     |
| `throttle_classes` / `throttle_rates`    | `throttleClasses` / `throttleRates`    | `APIView`, `ViewSet`                                     |
| `pagination_class`                       | `paginationClass`                      | `GenericAPIView`, `ModelViewSet`                         |
| `versioning_class` / `versioning_config` | `versioningClass` / `versioningConfig` | `APIView`, `ViewSet`                                     |
| `filterBackends` / `lookupField`         | `filterBackends` / `lookupField`       | Already `camelCase`; add `override` under strict TS      |
| `partial_update()`                       | `partialUpdate()`                      | `ModelViewSet`, `UpdateModelMixin`                       |
| `alexi_management_commands`              | `alexiManagementCommands`              | `@alexi/core/management`                                 |

#### Before (`0.53.x`)

```ts
// models.ts
import { AutoField, CharField, Manager, Model } from "@alexi/db";

export class ArticleModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  slug = new CharField({ maxLength: 200 });

  static objects = new Manager(ArticleModel);
  static meta = {
    dbTable: "articles",
  };
}

// viewsets.ts
import {
  IsAuthenticated,
  JWTAuthentication,
  ModelViewSet,
  PageNumberPagination,
  QueryParamFilterBackend,
} from "@alexi/restframework";

export class ArticleViewSet extends ModelViewSet {
  model = ArticleModel;
  serializer_class = ArticleSerializer;
  authentication_classes = [JWTAuthentication];
  permission_classes = [IsAuthenticated];
  pagination_class = PageNumberPagination;
  filterBackends = [new QueryParamFilterBackend()];
  lookupField = "slug";

  override async partial_update(context: ViewSetContext) {
    return super.partial_update(context);
  }
}

// urls.ts
import { path } from "@alexi/urls";
export const urlpatterns = [
  path("articles/", ArticleListView.as_view(), { name: "article-list" }),
];
```

#### After (`0.60.0`)

```ts
// models.ts
import { AutoField, CharField, Manager, Model } from "@alexi/core/db";

export class ArticleModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  slug = new CharField({ maxLength: 200 });

  static objects = new Manager(ArticleModel);

  // `ordering`, `uniqueTogether`, and `indexes` are now actively enforced by the ORM
  static override meta = {
    dbTable: "articles",
    ordering: ["-id"],
    uniqueTogether: [["title", "slug"]],
    indexes: [{ fields: ["slug"], unique: true }],
  };
}

// viewsets.ts
import {
  IsAuthenticated,
  JWTAuthentication,
  ModelViewSet,
  PageNumberPagination,
  QueryParamFilterBackend,
} from "@alexi/restframework";
import type { ViewSetContext } from "@alexi/restframework";

export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;
  override authenticationClasses = [JWTAuthentication];
  override permissionClasses = [IsAuthenticated];
  override paginationClass = PageNumberPagination;
  override filterBackends = [new QueryParamFilterBackend()];
  override lookupField = "slug";

  override async partialUpdate(context: ViewSetContext) {
    return super.partialUpdate(context);
  }
}

// urls.ts
import { path } from "@alexi/core/urls";
export const urlpatterns = [
  path("articles/", ArticleListView.asView(), { name: "article-list" }),
];
```

---

### 2. Settings, Two-Phase `INSTALLED_APPS`, `STORAGES`, `TEMPLATES` & `CACHES`

Key changes in `project/settings.ts` and `project/http.ts`:

- **Single settings proxy (`@alexi/core/conf`):** Always read active settings
  via `import settings from "@alexi/core/conf"` (the old named `conf` export is
  deprecated and duplicate management registries have been removed).
- **Two-phase `INSTALLED_APPS`:** `@alexi/core/apps` registers all `AppConfig`
  entries first, then executes every `await app.ready()` hook once (idempotent).
  Add `BundlerConfig` from `@alexi/bundler` if you use `manage.ts bundle` or
  `ASSETFILES_DIRS`.
- **`STORAGES` replaces `DEFAULT_FILE_STORAGE`:** Follows Django 4.2+'s
  `STORAGES` dictionary (`default` for uploads, `staticfiles` for collected
  static assets).
- **`TEMPLATES.OPTIONS.contextProcessors`:** Register built-in or custom context
  processors directly in `TEMPLATES`.
- **`CACHES`:** Configure named cache backends (`MemoryCache`, `DenoKVCache`,
  `DummyCache`) from `@alexi/core/cache`.
- **`project/http.ts`:** Statically import `./settings.ts` as `defaultSettings`
  so `deno serve`, Deno Deploy, and `deno desktop` bootstrap settings
  automatically while still respecting `ALEXI_SETTINGS_MODULE`.

#### Before (`0.53.x`)

```ts
// project/settings.ts
import { DenoKVBackend } from "@alexi/db/backends/denokv";
import { DbConfig } from "@alexi/db";
import { StaticfilesConfig } from "@alexi/staticfiles";
import { AuthConfig } from "@alexi/auth";
import { AdminConfig } from "@alexi/admin";
import { FileSystemStorage } from "@alexi/storage/backends/filesystem";
import { MyAppConfig } from "@myapp/mod.ts";

export const INSTALLED_APPS = [
  StaticfilesConfig,
  DbConfig,
  AuthConfig,
  AdminConfig,
  MyAppConfig,
];

export const DATABASES = {
  default: new DenoKVBackend({ name: "myapp" }),
};

// Deprecated in 0.60.0
export const DEFAULT_FILE_STORAGE = new FileSystemStorage({
  location: "./uploads",
  baseUrl: "/uploads/",
});

export const TEMPLATES = [
  {
    APP_DIRS: true,
    DIRS: ["./src/myapp/templates"],
  },
];
```

#### After (`0.60.0`)

```ts
// project/settings.ts
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";
import { DbConfig } from "@alexi/core/db";
import { AuthConfig } from "@alexi/core/auth";
import { AdminConfig } from "@alexi/core/admin";
import { SessionsConfig } from "@alexi/core/sessions";
import { MessagesConfig, messagesContextProcessor } from "@alexi/core/messages";
import { StaticfilesConfig, StaticFilesStorage } from "@alexi/core/staticfiles";
import { FileSystemStorage } from "@alexi/core/storage/backends/filesystem";
import { DenoKVCache, MemoryCache } from "@alexi/core/cache";
import {
  authContextProcessor,
  csrfContextProcessor,
  requestContextProcessor,
} from "@alexi/core/views";
import { BundlerConfig } from "@alexi/bundler"; // only if using ASSETFILES_DIRS / bundle
import { MyAppConfig } from "@myapp/mod.ts";

export const INSTALLED_APPS = [
  StaticfilesConfig,
  BundlerConfig,
  DbConfig,
  SessionsConfig,
  MessagesConfig,
  AuthConfig,
  AdminConfig,
  MyAppConfig,
];

export const DATABASES = {
  default: new DenoKVBackend({ name: "myapp", path: "./data/myapp.db" }),
};

// Replaces DEFAULT_FILE_STORAGE (accepts { BACKEND: Storage } or direct Storage)
export const STORAGES = {
  default: {
    BACKEND: new FileSystemStorage({
      location: "./uploads",
      baseUrl: "/uploads/",
    }),
  },
  staticfiles: {
    BACKEND: new StaticFilesStorage({
      location: "./static",
      baseUrl: "/static/",
    }),
  },
};

export const TEMPLATES = [
  {
    APP_DIRS: true,
    DIRS: ["./src/myapp/templates"],
    OPTIONS: {
      contextProcessors: [
        requestContextProcessor,
        authContextProcessor,
        csrfContextProcessor,
        messagesContextProcessor,
      ],
    },
  },
];

export const CACHES = {
  default: new MemoryCache({ timeout: 300, maxEntries: 500 }),
  // Or for Deno Deploy / edge: new DenoKVCache({ keyPrefix: "myapp", timeout: 300 })
};
```

And update `project/http.ts`:

```ts
// project/http.ts
import { getHttpApplication, isSettingsConfigured } from "@alexi/core";
import * as defaultSettings from "./settings.ts";

export default isSettingsConfigured() || Deno.env.get("ALEXI_SETTINGS_MODULE")
  ? await getHttpApplication()
  : await getHttpApplication(defaultSettings);
```

And anywhere in your app that reads settings:

```ts
import settings from "@alexi/core/conf";

const isDebug = settings.DEBUG;
const db = settings.DATABASES?.default;
```

---

### 3. Unified `RequestContext`

In `0.53.x`, authentication state and general request metadata lived in separate
stores (`_auth_store` in `@alexi/auth` vs. `@alexi/core`). In `0.60.0`, all
per-request state (`user`, `userInstance`, `session`, `messages`, and custom
keys) is unified into a single `WeakMap<Request, RequestContext>` exported from
`@alexi/core/http`.

#### Before (`0.53.x`)

```ts
import { getRequestContext, setRequestContext } from "@alexi/core";
import { getRequestUser } from "@alexi/auth";

// Auth decorators could overwrite user context or live in a separate store
```

#### After (`0.60.0`)

```ts
import { getRequestContext, setRequestContext } from "@alexi/core/http";
import { getRequestUser, getRequestUserInstance } from "@alexi/core/auth";
import { getSession } from "@alexi/core/sessions";

// Attach custom per-request state (shallow-merged — never clobbers user/session/messages)
setRequestContext(request, { tenantId: "acme" });

// Read unified context anywhere in middleware or views
const ctx = getRequestContext(request);
const user = ctx.user ?? getRequestUser(request);
const ormUser = getRequestUserInstance(request);
const session = getSession(request);
```

---

### 4. Django-Style Middleware Lifecycle

`BaseMiddleware` subclasses now strictly follow Django's middleware contract:

1. **Instantiated once at startup** (constructor receives `getResponse`), not
   per request — do not store per-request mutable state on `this`; use
   `setRequestContext(request, ...)` instead.
2. **Modified `Request` propagation:** Pass a modified `Request` to
   `await this.getResponse(modifiedRequest)` and downstream middleware/views
   will receive it.
3. **Lifecycle hooks:** Implement optional `processView(request, view, params)`
   (called just before the view executes) and
   `processException(request, exception)` (called if the view throws).
4. **New built-in middleware:** `SecurityMiddleware`, `CommonMiddleware`,
   `CsrfViewMiddleware` (`@alexi/core/middleware`), `SessionMiddleware`
   (`@alexi/core/sessions`), and `MessageMiddleware` (`@alexi/core/messages`).

#### Before (`0.53.x`)

```ts
// Legacy function-based middleware (deprecated)
import type { Middleware } from "@alexi/middleware";

export const auditMiddleware: Middleware = async (request, next) => {
  const response = await next();
  return response;
};
```

#### After (`0.60.0`)

```ts
import {
  BaseMiddleware,
  CommonMiddleware,
  corsMiddleware,
  CsrfViewMiddleware,
  errorHandlerMiddleware,
  loggingMiddleware,
  SecurityMiddleware,
} from "@alexi/core/middleware";
import { SessionMiddleware } from "@alexi/core/sessions";
import { MessageMiddleware } from "@alexi/core/messages";
import { AuthenticationMiddleware } from "@alexi/core/auth";
import { UserModel } from "@myapp/models.ts";

export class AuditMiddleware extends BaseMiddleware {
  override async call(request: Request): Promise<Response> {
    const start = Date.now();
    const response = await this.getResponse(request);
    console.log(`${request.method} ${request.url} (${Date.now() - start}ms)`);
    return response;
  }

  override processView(
    request: Request,
    _view: (
      req: Request,
      params: Record<string, string>,
    ) => Response | Promise<Response>,
    _params: Record<string, string>,
  ): Response | null {
    // Return a Response to short-circuit the view, or null to continue
    return null;
  }

  override processException(
    _request: Request,
    exception: unknown,
  ): Response | null {
    // Return a Response to handle the exception, or null for default handling
    console.error("Unhandled view error:", exception);
    return null;
  }
}

// Recommended middleware order in project/settings.ts
export const MIDDLEWARE = [
  SecurityMiddleware,
  loggingMiddleware(),
  corsMiddleware({ origins: CORS_ORIGINS }),
  SessionMiddleware,
  CommonMiddleware,
  CsrfViewMiddleware,
  AuthenticationMiddleware.configure({ userModel: UserModel }),
  MessageMiddleware,
  AuditMiddleware,
  errorHandlerMiddleware(),
];
```

---

### 5. Admin (`admin.site`, Autodiscovery & Inlines)

`@alexi/core/admin` now provides a default `admin.site` singleton, automatic
`admin.ts` discovery via `AdminConfig.ready()`, `admin.site.urls` for mounting,
and Django-style inline editing (`TabularInline` / `StackedInline`). Under the
hood, the admin now renders through `@alexi/core/views` templates and
authenticates via `@alexi/core/auth` with CSRF protection and `POST` logout
(removing the old `localStorage` JWT injection and copy-pasted auth/routing).

#### Before (`0.53.x`)

```ts
// src/blog/admin.ts
import { AdminSite, ModelAdmin, register } from "@alexi/admin";
import { PostModel } from "./models.ts";

export const adminSite = new AdminSite({
  title: "Blog Admin",
  urlPrefix: "/admin",
});

@register(PostModel, adminSite)
export class PostAdmin extends ModelAdmin {
  listDisplay = ["id", "title", "published"];
}

// project/urls.ts
import { path } from "@alexi/urls";
import { AdminRouter } from "@alexi/admin";
import { adminSite } from "@blog/admin.ts";
import { backend } from "./db.ts";

const adminRouter = new AdminRouter(adminSite, backend);

export const urlpatterns = [
  path("admin/*", (req) => adminRouter.handle(req)),
];
```

#### After (`0.60.0`)

```ts
// src/blog/admin.ts  (auto-discovered by AdminConfig.ready())
import {
  admin,
  ModelAdmin,
  StackedInline,
  TabularInline,
} from "@alexi/core/admin";
import { CommentModel, PostModel } from "./models.ts";

class CommentInline extends TabularInline {
  override model = CommentModel;
  override fields = ["author", "body"];
  override extra = 1;
}

class PostAdmin extends ModelAdmin {
  override listDisplay = ["id", "title", "published", "createdAt"];
  override searchFields = ["title", "content"];
  override listFilter = ["published"];
  override ordering = ["-createdAt"];
  override inlines = [CommentInline];
}

admin.site.register(PostModel, PostAdmin);
```

```ts
// project/urls.ts
import { include, path } from "@alexi/core/urls";
import { admin } from "@alexi/core/admin";
import { urlpatterns as blogPatterns } from "@blog/urls.ts";

export const urlpatterns = [
  path("admin/", include(admin.site.urls)),
  path("", include(blogPatterns)),
];
```

> **Custom `AdminSite` still supported:** If you need a separate custom
> `AdminSite`, `new AdminSite({ ... })` still works — mount it via
> `path("staff/", include(customAdminSite.urls))`.

---

### 6. REST Framework (`@alexi/restframework`)

`@alexi/restframework` now mirrors Django REST Framework's full class hierarchy
and request lifecycle:

- **Class hierarchy:** `APIView` → `GenericAPIView` → `GenericViewSet` →
  `ModelViewSet` / `ReadOnlyModelViewSet`, plus composable mixins
  (`ListModelMixin`, `CreateModelMixin`, `RetrieveModelMixin`,
  `UpdateModelMixin`, `DestroyModelMixin`) and concrete generic views
  (`ListCreateAPIView`, `RetrieveUpdateDestroyAPIView`, etc.).
- **Read-only safety:** `ReadOnlyModelViewSet` no longer inherits from
  `ModelViewSet` — write methods (`create`, `update`, `partialUpdate`,
  `destroy`) are never present or routed.
- **Strict pipeline order:** `performAuthentication` → `checkPermissions` →
  `checkThrottles`.
- **Exceptions & HTTP status constants:** Throw `APIException` subclasses
  (`ValidationError`, `NotFound`, `PermissionDenied`, `NotAuthenticated`,
  `Throttled`, etc.) and use `status.HTTP_*` constants.
- **OpenAPI 3.1 & interactive docs:** Built-in `SchemaGenerator`, `OpenAPIView`,
  `SwaggerUIView`, and `ScalarDocsView` from `@alexi/restframework/schema`.

#### Before (`0.53.x`)

```ts
import { ModelViewSet, ReadOnlyModelViewSet } from "@alexi/restframework";
import { NotFoundError } from "@alexi/middleware";

export class PublicPostViewSet extends ReadOnlyModelViewSet {
  model = PostModel;
  serializer_class = PostSerializer;
}
```

#### After (`0.60.0`)

```ts
import {
  APIView,
  DefaultRouter,
  IsAuthenticated,
  ModelViewSet,
  NotFound,
  ReadOnlyModelViewSet,
  status,
} from "@alexi/restframework";
import {
  OpenAPIView,
  ScalarDocsView,
  SwaggerUIView,
} from "@alexi/restframework/schema";
import { include, path } from "@alexi/core/urls";

export class PublicPostViewSet extends ReadOnlyModelViewSet {
  override model = PostModel;
  override serializerClass = PostSerializer;
}

export class HealthView extends APIView {
  override async get(): Promise<Response> {
    return Response.json({ status: "ok" }, { status: status.HTTP_200_OK });
  }
}

export class PostViewSet extends ModelViewSet {
  override model = PostModel;
  override serializerClass = PostSerializer;
  override permissionClasses = [IsAuthenticated];

  override async retrieve(context) {
    const post = await this.getObject(context);
    if (!post) throw new NotFound("Post not found.");
    return Response.json(await new PostSerializer({ instance: post }).data);
  }
}

const router = new DefaultRouter();
router.register("posts", PostViewSet);
router.register("public-posts", PublicPostViewSet);

export const urlpatterns = [
  path("api/", include(router.urls)),
  path("api/health/", HealthView.asView(), { name: "health" }),
  path(
    "api/schema/",
    OpenAPIView.asView({
      title: "My API",
      version: "1.0.0",
      router,
      prefix: "/api",
    }),
  ),
  path(
    "api/docs/",
    SwaggerUIView.asView({ schemaUrl: "/api/schema/", title: "Swagger UI" }),
  ),
  path(
    "api/scalar/",
    ScalarDocsView.asView({
      schemaUrl: "/api/schema/",
      title: "API Reference",
    }),
  ),
];
```

---

### 7. Security Defaults (Auto-Escaping, CSRF & Verified JWTs)

v0.60.0 hardens security defaults to match Django. Check your templates, forms,
and auth code for the following changes:

#### DTL Auto-Escaping

`{{ variable }}` expressions in DTL templates are now **HTML-escaped by
default**. If a view intentionally renders trusted HTML (for example, sanitized
Markdown output), mark it explicitly with `markSafe()` or the `| safe` filter:

```ts
// views.ts
import { markSafe } from "@alexi/core/views";

const html = markSafe("<p>Trusted HTML</p>");
```

```html
<!-- Or in a template when you trust the value -->
{{ rendered_markdown | safe }}

<!-- Or disable auto-escaping for a block -->
{% autoescape off %}
  {{ trusted_html }}
{% endautoescape %}
```

#### CSRF Protection

When `CsrfViewMiddleware` is enabled in `MIDDLEWARE`, all unsafe HTTP methods
(`POST`, `PUT`, `PATCH`, `DELETE`) require a valid CSRF token. Add
`{% csrf_token %}` inside every HTML `<form method="post">`:

```html
<form method="post" action="/posts/new/">
  {% csrf_token %}
  <input type="text" name="title" required />
  <button type="submit">Create</button>
</form>
```

For webhook or token-authenticated endpoints that must opt out of cookie CSRF
validation, wrap the view with `csrfExempt()` from `@alexi/core/middleware`.

#### Verified JWTs (No Silent Fallback)

- `AuthenticationMiddleware` and `loginRequired`/`permissionRequired` **always
  cryptographically verify** tokens on the server using `verifyToken()` — the
  old silent fallback to unverified `decodeToken()` has been removed.
- Ensure `SECRET_KEY` is configured in `settings.ts` (or via `SECRET_KEY` env
  var); `getSecretKey()` reads `settings.SECRET_KEY` first.
- `createTokenPair()` now stamps `tokenType: "access" | "refresh"` on issued
  tokens, and access-token verification rejects refresh tokens.
- **Browser / Service Worker only:** If your Service Worker runs without
  `SECRET_KEY` and intentionally reads claims locally, opt in explicitly:

```ts
// Service Worker settings ONLY — never enable decodeOnly on a server
AuthenticationMiddleware.configure({
  userModel: UserModel,
  fromJWT: (payload) => UserModel.fromJWT(payload),
  decodeOnly: true,
});
```

---

### 8. Native Desktop Migration (`@alexi/webui` / `@alexi/capacitor` → `deno desktop`)

`@alexi/webui` and `@alexi/capacitor` have been removed in `0.60.0`. Native
desktop apps now run directly on **Deno 2.9+'s built-in `deno desktop`** using
your standard `project/http.ts` entrypoint — with zero FFI host packages.

#### Before (`0.53.x`)

```ts
// project/webui.ts (remove this file)
import { getWebuiApplication } from "@alexi/webui";

const app = await getWebuiApplication({
  url: "http://localhost:8000/",
  webui: { title: "MyApp", width: 1400, height: 900 },
});
await app.launch();
```

```jsonc
// deno.jsonc (old tasks & imports — remove)
{
  "tasks": {
    "webui": "deno run -A --unstable-kv --unstable-ffi project/webui.ts",
    "build:webui": "deno compile -A --unstable-kv --unstable-ffi -o myapp project/webui.ts"
  },
  "imports": {
    "@alexi/webui": "jsr:@alexi/webui@^0.53.6",
    "@alexi/capacitor": "jsr:@alexi/capacitor@^0.53.6"
  }
}
```

#### After (`0.60.0`)

1. Delete `project/webui.ts` and `project/capacitor.ts` (and remove
   `@alexi/webui` / `@alexi/capacitor` from `deno.jsonc`).
2. Make sure `project/http.ts` statically imports `./settings.ts` (see
   [Step 3.2](#2-settings-two-phase-installed_apps-storages-templates--caches)).
3. Replace your desktop tasks in `deno.jsonc`:

```jsonc
{
  "tasks": {
    "desktop": "deno desktop --hmr -A --unstable-kv project/http.ts",
    "desktop:build": "deno task collectstatic && deno desktop -A --unstable-kv --include ./static --include ./src/myapp/templates -o ./dist/MyApp project/http.ts"
  }
}
```

For full packaging options (`"webview"` vs `"cef"`, icons, permissions, and
platform installers for `.app`, `.msi`, `.AppImage`), see the
[Native Desktop Apps (`deno desktop`) Guide](./desktop.md).

---

## Step 4: Verification Checklist

After updating dependencies, imports, and configuration, run through this
checklist to verify your upgraded project:

1. **Run Alexi's system checks (development & deployment):**

   ```bash
   # Standard system checks (models, settings, databases, storages)
   deno run -A --unstable-kv manage.ts check --settings ./project/settings.ts

   # Deployment security checks (SECRET_KEY, DEBUG, ALLOWED_HOSTS, HTTPS/CSRF/cookies)
   deno run -A --unstable-kv manage.ts check --deploy --settings ./project/production.ts

   # Optional: fail CI on warnings as well as errors
   deno run -A --unstable-kv manage.ts check --deploy --fail-level WARNING --settings ./project/production.ts
   ```

2. **Type-check your entrypoints and apps:**

   ```bash
   deno check manage.ts project/http.ts project/settings.ts project/urls.ts
   ```

3. **Rebuild assets and static files (if applicable):**

   ```bash
   # Only if your project uses @alexi/bundler
   deno run -A --unstable-kv --unstable-bundle manage.ts bundle --settings ./project/settings.ts

   # Collect static files into STATIC_ROOT
   deno run -A --unstable-kv manage.ts collectstatic --no-input --settings ./project/settings.ts
   ```

4. **Run your unit & integration test suite (including `TestClient` tests):**

   ```bash
   deno task test
   ```

   You can also write fast in-process HTTP tests with `@alexi/core/test`:

   ```ts
   import { assertStatus, TestClient } from "@alexi/core/test";
   import app from "./project/http.ts";

   Deno.test("home page and admin load", async () => {
     const client = new TestClient(app);
     assertStatus(await client.get("/"), 200);
     assertStatus(await client.get("/admin/login/"), 200);
   });
   ```

5. **Smoke-test the running application:**

   ```bash
   deno task dev
   ```

   Verify your key HTML pages (checking for any unintended escaped HTML), form
   submissions (`{% csrf_token %}`), API endpoints, and `/admin/` login/CRUD
   flows.

---

## Related Documentation

- [Getting Started](./getting-started.md)
- [Architecture Overview](./architecture.md)
- [Django vs Alexi Comparison](./django-comparison.md)
- [Native Desktop Apps (`deno desktop`)](./desktop.md)
- [Testing & `TestClient`](./core/testing.md)
- [Deployment Guide](./deployment.md)
