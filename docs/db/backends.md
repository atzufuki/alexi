# Database Backends

Alexi ORM supports multiple database backends behind one unified `Model` and
`QuerySet` API — spanning server SQL databases, Deno KV, browser IndexedDB, and
REST APIs.

## Overview

| Backend           | Package / Import                    | Use Case                                    | Environment                    |
| ----------------- | ----------------------------------- | ------------------------------------------- | ------------------------------ |
| **PostgreSQL**    | `@alexi/db-postgres`                | Production relational SQL (`npm:pg`)        | Deno server                    |
| **SQLite**        | `@alexi/db-sqlite`                  | Embedded local SQL (`@db/sqlite` FFI)       | Deno server (`--unstable-ffi`) |
| **Cloudflare D1** | `@alexi/cloudflare/d1`              | Edge SQLite on Cloudflare Workers (pure TS) | Cloudflare Workers             |
| **DenoKV**        | `@alexi/core/db/backends/denokv`    | Zero-config KV / Deno Deploy                | Deno server (`--unstable-kv`)  |
| **IndexedDB**     | `@alexi/core/db/backends/indexeddb` | Offline-first browser storage               | Browser / SW                   |
| **REST**          | `@alexi/core/db/backends/rest`      | Remote API communication                    | Browser / SW / Deno            |

> **Why PostgreSQL and SQLite are separate packages:** Keeping `npm:pg` and
> `@db/sqlite` FFI out of `@alexi/core` ensures `@alexi/core` stays 100% pure
> TypeScript with zero native dependencies, so it runs cleanly on Deno Deploy
> and in Browser / Service Worker bundles.

## Setup

In a full Alexi project, export `DATABASES` from `project/settings.ts` and let
`getHttpApplication()` / `getWorkerApplication()` initialize them automatically.
For standalone scripts or tests, call `setup({ DATABASES })` from `@alexi/core`:

### Server-Side Setup (DenoKV, PostgreSQL, or SQLite)

```typescript
// project/settings.ts (or standalone script)
import { setup } from "@alexi/core";
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";
import { PostgresBackend } from "@alexi/db-postgres";
import { SQLiteBackend } from "@alexi/db-sqlite";

export const DATABASES = {
  // Choose the backend that fits your deployment:
  default: new DenoKVBackend({ name: "myapp", path: "./data/myapp.db" }),
  // Or PostgreSQL:
  // default: new PostgresBackend({
  //   host: "localhost",
  //   database: "myapp",
  //   user: "postgres",
  //   password: "secret",
  // }),
  // Or SQLite (requires --unstable-ffi):
  // default: new SQLiteBackend({ path: "./data/myapp.sqlite" }),
};

// When running outside getHttpApplication():
await setup({ DATABASES });
```

### Browser / Service Worker Setup (Multiple Backends)

```typescript
import { setup } from "@alexi/core";
import { IndexedDBBackend } from "@alexi/core/db/backends/indexeddb";
import { RestBackend } from "@alexi/core/db/backends/rest";

const indexeddb = new IndexedDBBackend({ name: "myapp-cache" });
const rest = new RestBackend({ apiUrl: "https://api.myapp.com" });

await setup({
  DATABASES: {
    default: indexeddb, // Fast local access
    cache: indexeddb, // Explicit cache alias
    api: rest, // Remote REST API
  },
});
```

## Using Backends

### Default Backend

Without `.using()`, queries target the `"default"` backend:

```typescript
const todos = await TodoModel.objects.all().fetch();
```

### Specific Backend

Use `.using()` to target a named alias or backend instance:

```typescript
import { getBackendByName } from "@alexi/core/db";

// Use local cache
const cached = await TodoModel.objects.using("cache").all().fetch();

// Use REST API
const remote = await TodoModel.objects
  .using("api")
  .filter({ completed: false })
  .fetch();

// Use by backend instance
const backend = getBackendByName("api")!;
const todos = await TodoModel.objects.using(backend).all().fetch();

// Sync from API into cache
await remote.using("cache").save();
```

## PostgreSQL Backend (`@alexi/db-postgres`)

Production relational SQL backend powered by `npm:pg`, with full transaction /
savepoint support (`atomic()`), compiled `F()` and `Q()` SQL queries, and schema
migrations (`PostgresSchemaEditor` / `PostgresMigrationSchemaEditor`).

```typescript
import { PostgresBackend } from "@alexi/db-postgres";

const backend = new PostgresBackend({
  host: "localhost",
  port: 5432,
  database: "myapp",
  user: "postgres",
  password: Deno.env.get("POSTGRES_PASSWORD")!,
  // Or pass a connection string:
  // url: Deno.env.get("DATABASE_URL"),
});
```

## SQLite Backend (`@alexi/db-sqlite`)

Embedded relational SQL backend using `@db/sqlite` FFI bindings. Ideal for local
development, CI pipelines, single-file deployments, and desktop apps.

> **Requires:** `--unstable-ffi`

```typescript
import { SQLiteBackend } from "@alexi/db-sqlite";

const backend = new SQLiteBackend({
  path: "./data/app.db", // Use ":memory:" for ephemeral in-memory tests
});
```

```bash
deno run -A --unstable-ffi manage.ts runserver --settings ./project/settings.ts
```

## Cloudflare D1 Backend (`@alexi/cloudflare/d1`)

Pure-TypeScript, zero-FFI ORM backend and async migration schema editor for
Cloudflare Workers' D1 SQLite database binding (`env.DB`). Shares the pure-TS
SQLite query builder and DDL generator from `@alexi/core/db/dialects/sqlite`
without pulling in `@db/sqlite` FFI or `Deno.*` APIs.

```typescript
import { D1Backend, type D1Database } from "@alexi/cloudflare/d1";
import { setBackend } from "@alexi/core/db";

export default {
  async fetch(_request: Request, env: { DB: D1Database }) {
    setBackend(new D1Backend({ database: env.DB }));
    const todos = await TodoModel.objects.all().fetch();
    return Response.json(todos.array().map((t) => t.toDB()));
  },
};
```

### Cloudflare D1 Transaction Notes

Because Cloudflare D1 does not support interactive SQL `BEGIN` / `COMMIT` /
`ROLLBACK` / `SAVEPOINT` transactions, `D1Backend` models D1's batch atomicity
explicitly:

- Multi-statement writes inside `atomic()` (`update`, `partialUpdate`, `delete`,
  `bulkUpdate`, `updateMany`, `deleteMany`, and explicit-PK `insert` /
  `bulkInsert`) are buffered and committed atomically in one `db.batch([...])`
  call on exit (with genuine queue-index savepoints for nested `atomic()`).
- Interactive reads (`execute`, `getById`, `count`, `aggregate`, `executeRaw`)
  and auto-increment inserts without an explicit primary key throw
  `D1TransactionError` inside `atomic()`.
- Use `backend.batch([...])` directly when you need a mixed read/write atomic D1
  batch, and `D1SchemaEditor` (`@alexi/cloudflare/d1/schema`) for async DDL or
  `dryRun: true` SQL generation.

> **Release checklist note:** `@alexi/cloudflare` is a workspace package under
> `src/cloudflare/` and should be added to `.github/workflows/publish.yml` and
> `.github/workflows/release-prepare.yml` once approved by maintainers.

## DenoKV Backend (`@alexi/core/db/backends/denokv`)

Pure-Deno server-side storage backed by Deno KV (works locally and on Deno
Deploy).

```typescript
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";

const backend = new DenoKVBackend({
  name: "myapp",
  path: "./data/myapp.db", // Optional: omit for Deno Deploy managed KV
});
```

Run with `--unstable-kv`:

```bash
deno run --unstable-kv --allow-read --allow-write app.ts
```

## IndexedDB Backend (`@alexi/core/db/backends/indexeddb`)

Browser and Service Worker storage backed by IndexedDB.

```typescript
import { IndexedDBBackend } from "@alexi/core/db/backends/indexeddb";

const backend = new IndexedDBBackend({
  name: "myapp", // Database name
  version: 1, // Schema version (optional)
});

await backend.connect();
```

Features:

- Persistent browser & Service Worker storage
- Works offline with fast local queries
- Supports declarative schema migrations (see
  [IndexedDB Migrations](../indexeddb-migrations.md))

```typescript
// Cache articles for offline access
async function cacheArticles() {
  const articles = await ArticleModel.objects.using("api").all().fetch();
  await articles.using("cache").save();
}

// Load from cache (works offline)
async function loadCachedArticles() {
  return await ArticleModel.objects.using("cache").all().fetch();
}
```

## REST Backend (`@alexi/core/db/backends/rest`)

Communicates with an HTTP REST API server (such as an `@alexi/restframework`
backend).

```typescript
import { RestBackend } from "@alexi/core/db/backends/rest";

const backend = new RestBackend({
  apiUrl: "http://localhost:8000/api",
  debug: true,
});

await backend.connect();
```

### Configuration Options

| Option            | Type      | Description                      |
| ----------------- | --------- | -------------------------------- |
| `apiUrl`          | `string`  | Base URL for API requests        |
| `debug`           | `boolean` | Enable request logging           |
| `tokenStorageKey` | `string`  | LocalStorage key for auth tokens |
| `authEndpoints`   | `object`  | Custom auth endpoint paths       |
| `endpoints`       | `array`   | Declarative `ModelEndpoint` list |

### Request Mapping

| ORM Operation               | HTTP Method | Endpoint       |
| --------------------------- | ----------- | -------------- |
| `all().fetch()`             | GET         | `/todos/`      |
| `filter({ id: 1 }).fetch()` | GET         | `/todos/?id=1` |
| `get({ id: 1 })`            | GET         | `/todos/1/`    |
| `create({ ... })`           | POST        | `/todos/`      |
| `save()` (existing)         | PUT         | `/todos/1/`    |
| `delete()`                  | DELETE      | `/todos/1/`    |

### `ModelEndpoint` (Declarative Endpoints)

`ModelEndpoint` provides a declarative, DRF-style way to configure REST
endpoints with custom actions and singleton queries:

```typescript
import {
  DetailAction,
  ListAction,
  ModelEndpoint,
  RestBackend,
  SingletonQuery,
} from "@alexi/core/db/backends/rest";
import { OrganisationModel, ProjectModel } from "./models.ts";

class ProjectEndpoint extends ModelEndpoint {
  model = ProjectModel;
  path = "/projects/";

  // POST /projects/:id/publish/
  publish = new DetailAction();
  unpublish = new DetailAction();

  // DELETE /projects/:id/archive/
  archive = new DetailAction({ method: "DELETE" });

  // GET /projects/published/ → returns array
  published = new ListAction({ method: "GET" });

  // GET /projects/statistics/ → returns single object
  statistics = new ListAction({ method: "GET", single: true });
}

class OrganisationEndpoint extends ModelEndpoint {
  model = OrganisationModel;
  path = "/organisations/";

  // filter({ current: true }) → GET /organisations/current/
  current = new SingletonQuery();

  activate = new DetailAction();
  deactivate = new DetailAction();
}

const backend = new RestBackend({
  apiUrl: "https://api.example.com/api",
  endpoints: [ProjectEndpoint, OrganisationEndpoint],
});
```

#### Descriptor Types

| Descriptor       | DRF Equivalent          | Generates                                          |
| ---------------- | ----------------------- | -------------------------------------------------- |
| `DetailAction`   | `@action(detail=True)`  | `POST /endpoint/:id/action-name/`                  |
| `ListAction`     | `@action(detail=False)` | `GET\|POST /endpoint/action-name/`                 |
| `SingletonQuery` | Custom queryset / mixin | `filter({ field: true })` → `GET /endpoint/field/` |

#### Using Endpoints

```typescript
// ORM with SingletonQuery
const org = await OrganisationModel.objects
  .using(backend)
  .filter({ current: true })
  .first();

// Type-safe action calls
await backend.action(ProjectEndpoint, "publish", 42, { notify: true });
const published = await backend.action(ProjectEndpoint, "published");
```

## Switching Backends in ViewSets

```typescript
import { getBackendByName } from "@alexi/core/db";
import { ModelViewSet } from "@alexi/restframework";
import type { ViewSetContext } from "@alexi/restframework";

export class TodoViewSet extends ModelViewSet {
  override model = TodoModel;
  override serializerClass = TodoSerializer;
  override backend = getBackendByName("default");

  override async getQueryset(_context: ViewSetContext) {
    return TodoModel.objects.using("default").all();
  }
}
```

## `DatabaseBackend` Interface

All backends extend `DatabaseBackend` from `@alexi/core/db`, implementing
connection lifecycle (`connect`, `disconnect`), CRUD (`execute`, `insert`,
`update`, `delete`), bulk operations (`bulkInsert`, `bulkUpdate`, `deleteMany`),
and transactions (`beginTransaction`, `atomic`, `onCommit`).

## Best Practices

1. **Pass pre-constructed instances in `DATABASES`** — Allows `esbuild` in
   `@alexi/bundler` to tree-shake server drivers (`@alexi/db-postgres`,
   `@alexi/db-sqlite`) out of browser/SW bundles.
2. **Use named backends** — Configure aliases (`default`, `cache`, `api`) in
   `DATABASES` and switch cleanly with `.using(alias)`.
3. **Handle offline gracefully** — Fall back to IndexedDB cache when
   `RestBackend` requests fail due to network errors.
4. **Use `atomic()` for multi-step writes** — Wrap related writes in `atomic()`
   so partial failures roll back cleanly.
