# @alexi/core

Pure-TypeScript, zero-FFI core package for the **Alexi** web framework —
bringing Django's batteries-included architecture to **Deno**, **Deno Deploy**,
**Browser / Service Workers**, and **Native Desktop (`deno desktop`)**.

`@alexi/core` depends only on `@std/path` (zero npm or native FFI dependencies),
so it runs cleanly in server runtimes, edge deployments, and bundled browser
Service Workers alike.

## Installation

Add `@alexi/core` to an existing Deno project:

```bash
deno add jsr:@alexi/core
```

Or scaffold a complete Django-style project from scratch with
[`@alexi/create`](https://jsr.io/@alexi/create):

```bash
deno run -A jsr:@alexi/create my-project
```

## Exported Subpaths

| Subpath                   | Role                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `@alexi/core`             | Application factories (`getHttpApplication`, `getWorkerApplication`), `setup()`, `Application`, `conf`          |
| `@alexi/core/conf`        | Single source of truth for framework settings (`settings`, `configureSettings`, `isSettingsConfigured`)         |
| `@alexi/core/apps`        | Central `AppRegistry` and `AppConfig` two-phase startup (`ready()` hooks)                                       |
| `@alexi/core/exceptions`  | Core exception hierarchy (`ImproperlyConfigured`, `SuspiciousOperation`, `PermissionDenied`, etc.)              |
| `@alexi/core/signals`     | Decoupled signal dispatcher (`Signal`, model & request lifecycle signals)                                       |
| `@alexi/core/http`        | Per-request `WeakMap` context, `HttpResponse`, `JsonResponse`, `EventStreamResponse` / `sseResponse`, shortcuts |
| `@alexi/core/urls`        | Django-style URL routing (`path`, `rePath`, `include`, `reverse`, path converters)                              |
| `@alexi/core/middleware`  | `BaseMiddleware`, CSRF, CORS, security headers, logging, error handling, and `CommonMiddleware`                 |
| `@alexi/core/management`  | Server-only CLI framework (`BaseCommand`, `getCliApplication`, `runserver`, `startapp`, `check`, etc.)          |
| `@alexi/core/db`          | ORM (`Model`, `Manager`, `QuerySet`, `Q`, `F`, `atomic()`), migrations, and DenoKV / IndexedDB / REST           |
| `@alexi/core/views`       | Class-based views (`View`, `TemplateView`, `ListView`, `DetailView`, etc.), DTL engine, and `WebSocketView`     |
| `@alexi/core/forms`       | Form and `ModelForm` validation, cleaning, and field definitions                                                |
| `@alexi/core/mail`        | Email sending (`EmailMessage`, `sendMail`) with SMTP, console, file, memory, and dummy backends                 |
| `@alexi/core/storage`     | File storage abstraction (`STORAGES`) with Filesystem, Memory, S3, and Firebase backends                        |
| `@alexi/core/cache`       | Pluggable caching (`CACHES`) with `MemoryCache`, `DenoKVCache`, and `DummyCache` backends                       |
| `@alexi/core/auth`        | Users, password hashing, JWT verification, permissions, `AuthenticationMiddleware`, `createsuperuser`           |
| `@alexi/core/sessions`    | Cookie and backend-persisted session middleware and stores                                                      |
| `@alexi/core/messages`    | Request-scoped flash messages framework (`messages.success`, `messages.error`, template integration)            |
| `@alexi/core/admin`       | Auto-generated Admin site (`admin.site`, `ModelAdmin`, `TabularInline`, `StackedInline`, autodiscovery)         |
| `@alexi/core/staticfiles` | Static file finders, `StaticFilesStorage`, `staticFilesMiddleware`, `mediaFilesMiddleware`, `collectstatic`     |
| `@alexi/core/test`        | Testing utilities and Django-style `TestClient`                                                                 |

> **Additional nested subpaths** are also exported for tree-shaking specific
> backends and utilities, including `@alexi/core/db/backends/denokv`,
> `@alexi/core/db/backends/indexeddb`, `@alexi/core/db/backends/rest`,
> `@alexi/core/db/migrations`, `@alexi/core/mail/backends/*`,
> `@alexi/core/storage/backends/*`, `@alexi/core/auth/jwt`,
> `@alexi/core/auth/models`, `@alexi/core/auth/commands`, and
> `@alexi/core/staticfiles/commands`.

## Quick Example

### 1. Define a Model

```ts
// src/todos/models.ts
import {
  AutoField,
  BooleanField,
  CharField,
  Manager,
  Model,
} from "@alexi/core/db";

export class TodoModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  completed = new BooleanField({ default: false });

  static objects = new Manager(TodoModel);

  static override meta = {
    dbTable: "todos",
    ordering: ["-id"],
  };
}
```

### 2. Define Routes & Views

```ts
// project/urls.ts
import { include, path } from "@alexi/core/urls";
import { admin } from "@alexi/core/admin";
import { TodoModel } from "../src/todos/models.ts";

async function listTodos(): Promise<Response> {
  const todos = await TodoModel.objects.all().fetch();
  return Response.json(
    todos.array().map((t) => ({
      id: t.id.get(),
      title: t.title.get(),
      completed: t.completed.get(),
    })),
  );
}

export const urlpatterns = [
  path("admin/", include(admin.site.urls)),
  path("todos/", listTodos, { name: "todo-list" }),
];
```

### 3. Configure Settings & Boot the Application

```ts
// project/settings.ts
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";
import { DbConfig } from "@alexi/core/db";
import { AuthConfig } from "@alexi/core/auth";
import { AdminConfig } from "@alexi/core/admin";
import { StaticfilesConfig } from "@alexi/core/staticfiles";

export const DEBUG = true;
export const ROOT_URLCONF = () => import("./urls.ts");

export const INSTALLED_APPS = [
  StaticfilesConfig,
  DbConfig,
  AuthConfig,
  AdminConfig,
];

export const DATABASES = {
  default: new DenoKVBackend({ name: "myapp", path: "./data/myapp.db" }),
};
```

```ts
// project/http.ts
import { getHttpApplication } from "@alexi/core";
import * as settings from "./settings.ts";

export default await getHttpApplication(settings);
```

Run with Deno (`--unstable-kv` is only needed when using `DenoKVBackend`):

```bash
deno serve -A --unstable-kv project/http.ts
# Or launch as a native desktop app (Deno 2.9+):
deno desktop -A --unstable-kv project/http.ts
```

For standalone scripts or tests outside `getHttpApplication()`, initialize
databases directly with `setup()`:

```ts
import { setup } from "@alexi/core";
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";

await setup({
  DATABASES: {
    default: new DenoKVBackend({ name: "myapp", path: "./data/myapp.db" }),
  },
});
```

### Management CLI

```ts
// manage.ts
import { getCliApplication } from "@alexi/core/management";

const cli = await getCliApplication({ programName: "manage.ts" });
await cli.execute(Deno.args);
```

## Companion Packages

| Package                                                       | Role                                                             |
| ------------------------------------------------------------- | ---------------------------------------------------------------- |
| [`@alexi/restframework`](https://jsr.io/@alexi/restframework) | DRF-style API views, ViewSets, serializers, routers, OpenAPI 3.1 |
| [`@alexi/db-postgres`](https://jsr.io/@alexi/db-postgres)     | PostgreSQL ORM backend & migration schema editor (`npm:pg`)      |
| [`@alexi/db-sqlite`](https://jsr.io/@alexi/db-sqlite)         | SQLite ORM backend & migration schema editor (`@db/sqlite` FFI)  |
| [`@alexi/bundler`](https://jsr.io/@alexi/bundler)             | Opt-in `esbuild` frontend & Service Worker bundler with `/hmr`   |
| [`@alexi/create`](https://jsr.io/@alexi/create)               | Django-style project scaffolding CLI (`minimal`, `api`, `posts`) |

## Documentation

- [Getting Started](https://github.com/atzufuki/alexi/blob/main/docs/getting-started.md)
- [Upgrading from 0.53.x to 0.60.0](https://github.com/atzufuki/alexi/blob/main/docs/upgrading-to-0.60.md)
- [Architecture Overview](https://github.com/atzufuki/alexi/blob/main/docs/architecture.md)
- [ORM Models](https://github.com/atzufuki/alexi/blob/main/docs/db/models.md) &
  [Database Backends](https://github.com/atzufuki/alexi/blob/main/docs/db/backends.md)
  &
  [Migrations](https://github.com/atzufuki/alexi/blob/main/docs/db/migrations.md)
- [URL Routing](https://github.com/atzufuki/alexi/blob/main/docs/urls.md),
  [Views & Templates](https://github.com/atzufuki/alexi/blob/main/docs/views.md),
  and
  [Real-Time: SSE & WebSockets](https://github.com/atzufuki/alexi/blob/main/docs/core/realtime.md)
- [Middleware](https://github.com/atzufuki/alexi/blob/main/docs/middleware/middleware.md),
  [Authentication](https://github.com/atzufuki/alexi/blob/main/docs/auth/authentication.md),
  [Sessions](https://github.com/atzufuki/alexi/blob/main/docs/core/sessions.md),
  [Flash Messages](https://github.com/atzufuki/alexi/blob/main/docs/core/messages.md),
  and [Caching](https://github.com/atzufuki/alexi/blob/main/docs/core/cache.md)
- [Admin Panel & Inlines](https://github.com/atzufuki/alexi/blob/main/docs/admin/admin.md),
  [Storage](https://github.com/atzufuki/alexi/blob/main/docs/storage/storage.md),
  and
  [Static Files](https://github.com/atzufuki/alexi/blob/main/docs/staticfiles/staticfiles.md)
- [Management Commands](https://github.com/atzufuki/alexi/blob/main/docs/core/management.md)
  &
  [Testing (`TestClient`)](https://github.com/atzufuki/alexi/blob/main/docs/core/testing.md)
- [Deployment Guide](https://github.com/atzufuki/alexi/blob/main/docs/deployment.md)
  &
  [Native Desktop Apps (`deno desktop`)](https://github.com/atzufuki/alexi/blob/main/docs/desktop.md)

## License

MIT — see [LICENSE](https://github.com/atzufuki/alexi/blob/main/LICENSE) on
[GitHub](https://github.com/atzufuki/alexi).
