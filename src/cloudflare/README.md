# @alexi/cloudflare

Pure-TypeScript, zero-FFI Cloudflare Workers platform adapters for **Alexi**
(`@alexi/core`), starting with **`@alexi/cloudflare/d1`** — the asynchronous
Cloudflare D1 ORM backend and migration schema editor.

> **100% Pure TypeScript:** `@alexi/cloudflare` has zero FFI, zero npm, zero
> `Deno.*`, and zero `@cloudflare/workers-types` hard dependencies. Structural
> `D1Database` / `D1PreparedStatement` / `D1Result` TypeScript interfaces match
> Cloudflare Workers' real `env.DB` binding directly, so your Worker bundles
> cleanly with `esbuild` or Wrangler.

## Installation

```bash
deno add jsr:@alexi/core jsr:@alexi/cloudflare
```

## Exported Subpaths

| Subpath                       | Contents                                                                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `@alexi/cloudflare`           | Re-exports D1 public API (`D1Backend`, `D1Config`, `D1SchemaEditor`, `D1MigrationSchemaEditor`, `D1TransactionError`, D1 structural types) |
| `@alexi/cloudflare/d1`        | `D1Backend`, `D1Config`, `D1SchemaEditor`, `D1MigrationSchemaEditor`, `D1TransactionError`, `SQLiteQueryBuilder`, D1 structural types      |
| `@alexi/cloudflare/d1/schema` | `D1SchemaEditor`, `D1MigrationSchemaEditor`, `D1Database`                                                                                  |

## Quick Start (Cloudflare Worker)

```ts
// src/worker.ts
import {
  AutoField,
  CharField,
  Manager,
  Model,
  setBackend,
} from "@alexi/core/db";
import { D1Backend, type D1Database } from "@alexi/cloudflare/d1";

class Todo extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });

  static objects = new Manager(Todo);
  static override meta = { dbTable: "todos" };
}

interface Env {
  DB: D1Database;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // connect() / disconnect() are lazy no-ops matching Workers request lifecycle
    setBackend(new D1Backend({ database: env.DB }));

    if (request.method === "POST") {
      const body = await request.json() as { title: string };
      const todo = await Todo.objects.create({ title: body.title });
      return Response.json(
        { id: todo.id.get(), title: todo.title.get() },
        { status: 201 },
      );
    }

    const todos = await Todo.objects.all().orderBy("-id").fetch();
    return Response.json(
      todos.array().map((t) => ({ id: t.id.get(), title: t.title.get() })),
    );
  },
};
```

## Transactions (`atomic()`) & `D1Database.batch()`

Cloudflare D1 does **not** support interactive SQL `BEGIN` / `COMMIT` /
`ROLLBACK` / `SAVEPOINT` transactions. Instead, D1 guarantees atomicity through
`db.batch([...])`, which executes an array of prepared statements inside a
single SQLite transaction and rolls back the entire batch on any error.

`D1Backend` models these semantics explicitly and honestly:

- **Buffered multi-statement writes in `atomic()`:** `update`, `partialUpdate`,
  `delete`, `deleteById`, `bulkUpdate`, `updateMany`, `deleteMany`, and `insert`
  / `bulkInsert` with **explicit primary keys** (such as `UUIDField`) are
  buffered in memory and committed atomically in a single `db.batch([...])` call
  when `atomic()` completes.
- **Genuine rollback & savepoints:** Throwing an error inside `atomic()`
  discards the write buffer without sending any statement to D1. Nested
  `atomic()` blocks use queue-index savepoints so inner errors roll back only
  the inner writes and inner `onCommit()` callbacks.
- **Loud failures for unsupported interactive operations:** Attempting an
  interactive read (`execute`, `getById`, `existsById`, `count`, `aggregate`,
  `executeRaw`) or an auto-increment `insert()` without an explicit primary key
  inside `atomic()` throws `D1TransactionError` instead of returning stale data
  or silently pretending rollback works.
- **Direct atomic batches (`backend.batch()`):** For mixed read/write batches or
  raw SQL batches, call `backend.batch([...])` directly:

```ts
import { atomic, F, onCommit } from "@alexi/core/db";

// Atomic multi-statement write committed via a single db.batch([...])
await atomic(async () => {
  await Account.objects
    .filter({ id: fromId })
    .update({ balance: F("balance").sub(100) });
  await Account.objects
    .filter({ id: toId })
    .update({ balance: F("balance").add(100) });
  onCommit(() => console.log("Transfer committed!"));
});

// Direct D1 batch escape hatch
const results = await backend.batch([
  {
    sql: 'UPDATE "accounts" SET "balance" = "balance" - ? WHERE "id" = ?',
    params: [100, fromId],
  },
  { sql: 'SELECT "balance" FROM "accounts" WHERE "id" = ?', params: [fromId] },
]);
```

- **`bulkCreate()` & `bulkUpdate()`:** Outside `atomic()`, both methods execute
  all statements in a single atomic `db.batch([...])` call (`bulkCreate()` uses
  `INSERT ... RETURNING *` so auto-increment primary keys are returned in one
  round-trip).
- **`supportsTransactionalDDL`:** Returns `false` because D1 cannot
  interactively roll back multi-step migration sessions. Individual
  multi-statement DDL operations in `D1SchemaEditor` (such as `createTable()`
  with indexes and `ManyToManyField` through tables) still execute atomically
  via `db.batch([...])`.

### Cloudflare Workers Concurrency & `nodejs_compat`

`atomic()` uses `AsyncLocalStorage` (`node:async_hooks`) to isolate transaction
contexts across overlapping async requests in the same Cloudflare Worker
isolate.

Enable the `nodejs_compat` (or `nodejs_als`) compatibility flag in your Wrangler
configuration when using `atomic()` in Cloudflare Workers:

```toml
# wrangler.toml
compatibility_flags = ["nodejs_compat"]
```

```jsonc
// wrangler.jsonc
{
  "compatibility_flags": ["nodejs_compat"]
}
```

> **Running without `nodejs_compat`:** When `AsyncLocalStorage` is unavailable,
> Alexi disables implicit ambient transaction propagation (so unrelated
> standalone queries never hijack or join another request's active `atomic()`
> transaction) and **fails closed** on overlapping unlinked `atomic()` calls on
> the same `D1Backend` instance with `TransactionContextError`. If you cannot
> enable `nodejs_compat` / `nodejs_als`, use one of these explicit patterns
> instead:
>
> 1. **Direct atomic batches (`backend.batch([...])`):** Stateless and safe for
>    concurrent requests with zero `AsyncLocalStorage` requirement.
> 2. **Explicit transaction binding (`{ transaction: tx }` /
>    `db.withTransaction(tx)`):** Bind writes, `onCommit()`, and nested
>    savepoints explicitly to the `tx` handle from `atomic(async (tx) => ...)`,
>    while leaving `db` unbound so concurrent standalone reads/writes execute
>    independently:
>    ```ts
>    await db.atomic(async (tx) => {
>      const txDb = db.withTransaction(tx);
>
>      await Account.objects.using(txDb)
>        .filter({ id: fromId })
>        .update({ balance: F("balance").sub(100) });
>
>      // Or pass `{ transaction: tx }` directly to `.using()`, `.save()`, `.delete()`, `onCommit()`, or nested `atomic()`
>      await db.atomic(async () => {
>        await Account.objects.using(db, { transaction: tx })
>          .filter({ id: toId })
>          .update({ balance: F("balance").add(100) });
>      }, { transaction: tx });
>    });
>    ```
> 3. **Per-request `D1Backend` instances:** Construct a fresh
>    `const db = new D1Backend({ database: env.DB })` per `fetch()` request when
>    concurrent requests each run their own `db.atomic(async (tx) => ...)` with
>    explicit `tx` binding.

## Migrations & Schema Editor

`D1SchemaEditor` (also exported as `D1MigrationSchemaEditor` from
`@alexi/cloudflare/d1/schema`) implements both `SchemaEditor` and
`IBackendSchemaEditor` asynchronously over `D1Database`:

```ts
import { D1SchemaEditor } from "@alexi/cloudflare/d1/schema";

// Dry-run SQL generation (e.g. for `wrangler d1 migrations`)
const dryEditor = new D1SchemaEditor(env.DB, { dryRun: true });
await dryEditor.createTable(Todo);
const statements = dryEditor.getGeneratedSQL();

// Live async DDL execution
const editor = new D1SchemaEditor(env.DB);
await editor.createTable(Todo);
```

`MigrationExecutor` automatically detects `engine: "d1"` and uses
`SQLiteMigrationRecorder` and `SQLiteDeprecationRecorder` (`_alexi_migrations`
and `_alexi_deprecations` tables).

## Documentation

- [Database Backends](https://github.com/atzufuki/alexi/blob/main/docs/db/backends.md)
- [ORM Models & QuerySets](https://github.com/atzufuki/alexi/blob/main/docs/db/models.md)
- [Database Migrations](https://github.com/atzufuki/alexi/blob/main/docs/db/migrations.md)
- [Architecture Specification](https://github.com/atzufuki/alexi/blob/main/docs/architecture.md)

## License

MIT — see [LICENSE](https://github.com/atzufuki/alexi/blob/main/LICENSE) on
[GitHub](https://github.com/atzufuki/alexi).
