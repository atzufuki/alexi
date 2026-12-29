# IndexedDB Migrations (Frontend & Service Worker)

Alexi supports running the standard Django-style `Migration` and
`MigrationExecutor` pipeline directly against browser **IndexedDB** databases
using **Approach D (Hybrid)** from
[RFC #88](https://github.com/atzufuki/alexi/issues/88).

This enables offline-first web applications, Service Workers, and local-only
browser stores to evolve their IndexedDB object stores, indexes, and stored
record shapes using the exact same `Migration` / `DataMigration` abstractions
used on server backends (`PostgreSQL`, `SQLite`, `DenoKV`).

---

## Why Approach D (Hybrid)?

Server-side databases have a single controlled instance migrated at deploy time.
IndexedDB has one independent database instance **per user browser**, upgraded
at app or Service Worker startup time.

RFC #88 evaluated four approaches:

| Approach                                   | Summary                                                                                                                                                                                                                    | Trade-off                                                                                                                                                   |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A — No IndexedDB migrations**            | Rely purely on `RestBackend` and lazy `ensureStore()`.                                                                                                                                                                     | Simple, but cannot manage indexes or evolve local-only / offline-first data.                                                                                |
| **B — Native IDB versioning only**         | Manually hand-code `onupgradeneeded` callbacks per version number.                                                                                                                                                         | Uses browser primitives, but breaks Alexi's unified `Migration` model and is tedious to test/reverse.                                                       |
| **C — Full SQL-style migration emulation** | Emulate strict relational DDL tables/constraints in JS.                                                                                                                                                                    | Heavy runtime overhead, poor fit for schemaless JS objects.                                                                                                 |
| **D — Hybrid (Selected)**                  | Native IDB `versionchange` upgrades for **structure** (object stores & indexes) + transactional cursor scans for **data** (`addColumn`, `dropColumn`, `renameColumn`, `runDataMigration`), tracked in `_alexi_migrations`. | Best of both worlds: uses native IndexedDB primitives for real IDB schema while preserving Django-style migrations, deprecation rollbacks, and idempotency. |

---

## Architecture Overview

### 1. Structural Operations (Native IDB `versionchange`)

Object stores and indexes are real IndexedDB schema constructs that browsers
only allow mutating inside an `onupgradeneeded` (`versionchange`) transaction.
`IndexedDBBackend.runSchemaUpgrade()` serializes these upgrades through an
internal promise queue:

1. Closes the current `IDBDatabase` handle.
2. Reopens the database at `version + 1`.
3. Executes the structural change inside `onupgradeneeded`.
4. Refreshes the backend's live `IDBDatabase` handle and cached store list.
5. On error or abort, automatically reopens the database at the previous version
   so the backend remains connected and usable.

| Operation                        | IndexedDB Implementation                                                                                                                                                      | Idempotent?                                          |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `createTable(Model)`             | `db.createObjectStore(table, { keyPath, autoIncrement: true })` + creates field (`unique`, `dbIndex`), `meta.indexes`, and `meta.uniqueTogether` indexes in one version bump. | Yes (skips upgrade if store & indexes already exist) |
| `dropTable(table)`               | `db.deleteObjectStore(table)` + cleans `_meta`.                                                                                                                               | Yes                                                  |
| `renameTable(old, new)`          | Native IndexedDB 2.0 `tx.objectStore(old).name = new` (O(1), preserves records, keys, and indexes).                                                                           | Yes (`old === new` no-op)                            |
| `createIndex(table, cols, opts)` | `store.createIndex(name, keyPath, { unique })` (supports single & compound key paths).                                                                                        | Yes (skips upgrade if index already exists)          |
| `dropIndex(indexName)`           | Automatically locates owning store(s) and calls `store.deleteIndex(name)`.                                                                                                    | Yes                                                  |

### 2. Data Operations (Atomic `readwrite` Cursor Transactions)

Because IndexedDB object stores hold schemaless JavaScript objects, column and
data transformations run inside a **single atomic `readwrite` cursor
transaction** over the target store:

| Operation                         | Behavior                                                                                                                                                                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `addColumn(table, col, field)`    | Records column metadata in `_meta`; if `field.options.default` is defined (static value or factory), backfills existing records missing the property atomically; if `dbIndex` or `unique` is set, creates the IDB index. |
| `dropColumn(table, col)`          | Deletes the property from every stored record atomically and removes metadata.                                                                                                                                           |
| `renameColumn(table, old, new)`   | Moves values from `old` to `new` across every stored record atomically and updates metadata.                                                                                                                             |
| `copyColumnData(table, src, dst)` | Copies values from `src` to `dst` across every stored record atomically.                                                                                                                                                 |
| `runDataMigration(table, fn)`     | Runs `fn(record)` across every record in one `readwrite` transaction: return an object to update, `null` to delete, or `undefined` to leave unchanged. Throwing aborts the transaction so zero partial changes persist.  |

### 3. Tracking Stores

`createMigrationRecorder(backend)` and `createDeprecationRecorder(backend)`
automatically detect `IndexedDBBackend` (`config.engine === "indexeddb"`) and
store bookkeeping records in dedicated object stores:

- **`_alexi_migrations`** (`keyPath: "name"`): Applied migration history
  (`{ name, appLabel, appliedAt }`), managed by `IndexedDBMigrationRecorder`.
- **`_alexi_deprecations`** (`keyPath: "deprecatedName"`): Deprecated object
  stores and fields awaiting cleanup, managed by `IndexedDBDeprecationRecorder`.
- **`_meta`** (`keyPath: "key"`): Schema metadata (`schema:table:*`,
  `schema:column:*`, `schema:constraint:*`) so `columnExists()` and
  `alterColumn()` behave consistently even on empty stores.

All recorders and `IndexedDBSchemaEditor` resolve the live `IDBDatabase` handle
through the `IndexedDBBackend` instance rather than caching a raw `IDBDatabase`
reference, ensuring version upgrades never leave stale closed handles.

---

## Startup Lifecycle (Browser & Service Worker)

In server environments, `MigrationLoader.loadFromDirectory()` scans the
filesystem. In browsers and Service Workers there is no filesystem, so
migrations are imported statically and registered with
`MigrationLoader.register()` — allowing `@alexi/bundler` (esbuild) to bundle and
tree-shake them cleanly.

### Recommended Pattern: Blocking Startup Migration

Run pending migrations **before** handling requests or rendering UI so the
application never reads partially migrated records:

```ts
// src/myapp/workers/migrations.ts
import { IndexedDBBackend } from "@alexi/core/db/backends/indexeddb";
import { MigrationExecutor, MigrationLoader } from "@alexi/core/db/migrations";
import Migration0001 from "../migrations/0001_initial.ts";
import Migration0002 from "../migrations/0002_add_role.ts";
import Migration0003 from "../migrations/0003_split_name.ts";

export async function migrateIndexedDB(
  backend: IndexedDBBackend,
): Promise<void> {
  const loader = new MigrationLoader();
  loader.register(new Migration0001(), "myapp");
  loader.register(new Migration0002(), "myapp");
  loader.register(new Migration0003(), "myapp");

  const executor = new MigrationExecutor(backend, loader);
  const results = await executor.migrate({ verbosity: 0 });

  const failed = results.find((r) => !r.success);
  if (failed) {
    throw new Error(
      `IndexedDB migration '${failed.migration.getFullName()}' failed: ${failed.error}`,
    );
  }
}
```

#### In a Service Worker (`activate` / startup)

```ts
// src/myapp/workers/worker.ts
import { IndexedDBBackend } from "@alexi/core/db/backends/indexeddb";
import { setBackend } from "@alexi/core/db";
import { migrateIndexedDB } from "./migrations.ts";

let readyPromise: Promise<void> | null = null;

function ensureReady(): Promise<void> {
  if (!readyPromise) {
    readyPromise = (async () => {
      const backend = new IndexedDBBackend({ name: "myapp-offline" });
      await backend.connect();
      await migrateIndexedDB(backend);
      setBackend(backend);
    })();
  }
  return readyPromise;
}

self.addEventListener("activate", (event: ExtendableEvent) => {
  event.waitUntil(ensureReady());
});

self.addEventListener("fetch", (event: FetchEvent) => {
  event.respondWith(
    ensureReady().then(() => handleRequest(event.request)),
  );
});
```

#### Why Blocking Startup Over Background / Lazy Migration?

- **Predictable invariants:** Views and ORM queries always see the exact schema
  version matching the currently executing JS bundle.
- **Fast on repeat loads:** Once applied, `executor.migrate()` only reads
  `_alexi_migrations` (a single `getAll()` call, typically < 1 ms) and performs
  zero version upgrades.
- **No partial-read race conditions:** Background or lazy-on-read migrations
  complicate queries, sorting, and index lookups when half the store is on v1
  and half is on v2.

---

## Writing Migrations for IndexedDB

### Schema Migration (Auto-Reversible)

```ts
import { AutoField, CharField, Model } from "@alexi/core/db";
import {
  Migration,
  type MigrationSchemaEditor,
} from "@alexi/core/db/migrations";

class NoteModel extends Model {
  static override meta = {
    dbTable: "notes",
    indexes: [{ fields: ["title"], name: "idx_notes_title" }],
  };
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  slug = new CharField({ maxLength: 100, unique: true });
}

export default class Migration0001 extends Migration {
  override name = "0001_create_notes";
  override dependencies = [];

  override async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(NoteModel);
  }
  // backwards() is auto-derived via deprecation (deprecateModel)
}
```

### Adding a Field with Default Backfill + Index

```ts
import { CharField } from "@alexi/core/db";
import {
  Migration,
  type MigrationSchemaEditor,
} from "@alexi/core/db/migrations";

export default class Migration0002 extends Migration {
  override name = "0002_add_status";
  override dependencies = ["0001_create_notes"];

  override async forwards(schema: MigrationSchemaEditor): Promise<void> {
    // Atomically backfills existing records with status = "draft"
    // and creates native IDB index `idx_notes_status`
    await schema.addField(
      NoteModel,
      "status",
      new CharField({ maxLength: 32, default: "draft", dbIndex: true }),
    );
  }
}
```

### Transactional Data Migration (`runDataMigration`)

```ts
import {
  DataMigration,
  type MigrationSchemaEditor,
} from "@alexi/core/db/migrations";

export default class Migration0003 extends DataMigration {
  override name = "0003_split_author_name";
  override dependencies = ["0002_add_status"];

  override async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.runDataMigration("users", (record) => {
      if (typeof record.name !== "string") return undefined; // skip
      const [firstName = "", ...rest] = record.name.split(" ");
      return {
        ...record,
        firstName,
        lastName: rest.join(" "),
      };
    });
  }

  override async backwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.runDataMigration("users", (record) => {
      const updated = { ...record };
      updated.name = `${record.firstName ?? ""} ${record.lastName ?? ""}`
        .trim();
      delete updated.firstName;
      delete updated.lastName;
      return updated;
    });
  }
}
```

---

## Version Skew, Multi-Tab Upgrades & REST Sync Trade-Offs

### 1. Client Version Skew

Because users open your app on their own schedule, Browser A may jump from
`0001` directly to `0005`, while Browser B upgrades `0004 → 0005`:

- **Applied history is per browser:** `_alexi_migrations` records which
  migrations _this specific browser_ has applied. `MigrationExecutor` computes
  the exact topological chain of pending migrations for each user automatically.
- **Avoid deleting old migrations:** Keep historical migrations registered in
  your frontend bundle as long as older clients may still upgrade from them, or
  squash only after a forced cache/store reset version boundary.
- **Deprecation preserves user data:** `deprecateField` and `deprecateModel`
  rename rather than delete, protecting offline user data from accidental loss
  during upgrades. Periodically call `executor.cleanup({ minAgeDays: 30 })` to
  reclaim browser storage quota once upgrades have stabilized.

### 2. Multi-Tab Connection Blocking (`onblocked`)

In browsers, an IndexedDB `versionchange` upgrade cannot proceed while another
tab holds an open connection to the same database:

- `IndexedDBBackend.runSchemaUpgrade()` logs a warning on `onblocked` and waits
  for other connections to close.
- **Best practice for multi-tab apps:** Run IndexedDB access inside a **Service
  Worker** (single shared connection across all tabs), or listen for
  `versionchange` events on open connections and prompt/reload stale tabs so
  upgrades are never blocked indefinitely.

### 3. Interaction with `RestBackend` & Server Sync

Choose the strategy that matches how your app uses IndexedDB:

| Use Case                                                                   | Recommended Strategy                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Read-through HTTP cache** (server is source of truth via `RestBackend`)  | You often do **not** need data migrations at all — bump your cache DB name or call `backend.flush()` on schema changes and re-fetch fresh data from the REST API. Use migrations mainly for creating query indexes.                                                                                                                                     |
| **Local-only browser data** (drafts, preferences, offline-only workspaces) | Use the full `MigrationExecutor` + `IndexedDBSchemaEditor` pipeline described in this guide.                                                                                                                                                                                                                                                            |
| **Offline-first with bidirectional REST sync**                             | Keep local IndexedDB migrations **expand-and-contract** (additive first, backfill locally, sync via versioned REST API contracts or DTO serializers). Never assume the server and every cached client upgrade simultaneously — queue outbound mutations with explicit payload versions or migrate queued mutations before replaying them to the server. |

---

## Testing IndexedDB Migrations in Deno

Use `fake-indexeddb/auto` in unit tests to verify forward migrations, rollbacks,
`testMode` reversibility, and data transforms without launching a browser:

```ts
import "fake-indexeddb/auto";
import { assertEquals } from "jsr:@std/assert";
import { IndexedDBBackend } from "@alexi/core/db/backends/indexeddb";
import { MigrationExecutor, MigrationLoader } from "@alexi/core/db/migrations";

Deno.test("IndexedDB migrations are reversible", async () => {
  const backend = new IndexedDBBackend({ name: `test-${Date.now()}` });
  await backend.connect();

  try {
    const loader = new MigrationLoader();
    loader.register(new Migration0001(), "myapp");
    loader.register(new Migration0002(), "myapp");

    const executor = new MigrationExecutor(backend, loader);
    // Applies forward -> rolls back -> re-applies forward
    const results = await executor.migrate({ testMode: true, verbosity: 0 });
    assertEquals(results.every((r) => r.success), true);
  } finally {
    await backend.deleteDatabase();
  }
});
```

---

## Trade-Offs & Limitations

- **No cross-store DDL transactions:** IndexedDB separates `versionchange`
  transactions (structure) from `readwrite` transactions (data). Unlike
  PostgreSQL or SQLite (`supportsTransactionalDDL = true`), a migration that
  combines structural and data steps cannot roll back a committed store creation
  if a subsequent data step fails. Keep migrations small and single-purpose (one
  structural or one data change per migration).
- **No raw SQL (`executeSQL`):** `executeRaw()` logs a warning and no-ops on
  IndexedDB. Use `schema.runDataMigration()` or ORM queries inside a
  `DataMigration` for cross-backend data transformations.
- **No native foreign-key enforcement:** `addForeignKey` records metadata in
  `_meta` only; referential integrity is enforced at the ORM layer (`Collector`
  / `OnDelete`).
- **Browser storage eviction:** Browsers may evict IndexedDB under storage
  pressure unless persistent storage (`navigator.storage.persist()`) is granted.
  Always treat `_alexi_migrations` as disposable alongside the data it tracks —
  if a browser wipes the DB, startup migrations cleanly recreate everything from
  scratch.
- **Large local datasets:** Cursor-based `runDataMigration` runs inside a single
  `readwrite` transaction and is very fast for thousands of local records, but
  very large datasets (100k+ records) can delay app startup; keep transforms
  lightweight and avoid unnecessary `addColumn` defaults when missing properties
  can be handled lazily in model defaults.
