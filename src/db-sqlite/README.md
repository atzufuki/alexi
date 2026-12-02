# @alexi/db-sqlite

SQLite ORM backend and migration schema editor for **Alexi** (`@alexi/core/db`),
powered by `jsr:@db/sqlite` native Deno FFI bindings.

Ideal for local development, CI pipelines, single-file deployments, and native
desktop apps (`deno desktop`) where an external database server is not required.

> **Requires `--unstable-ffi`:** Because `@db/sqlite` loads SQLite via Deno FFI,
> pass `--unstable-ffi` when running commands or tests that use this backend.
> Keeping `@alexi/db-sqlite` separate from `@alexi/core` ensures `@alexi/core`
> remains 100% pure TypeScript with zero FFI dependencies.

## Installation

```bash
deno add jsr:@alexi/core jsr:@alexi/db-sqlite
```

## Exported Subpaths

| Subpath                   | Contents                                                                                                                                             |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@alexi/db-sqlite`        | `SQLiteBackend`, `SQLiteConfig`, `SQLiteSchemaEditor`, `SQLiteMigrationSchemaEditor`, `SQLiteQueryBuilder`, `SQLiteDB`, value converters & type maps |
| `@alexi/db-sqlite/schema` | `SQLiteSchemaEditor`, `SQLiteMigrationSchemaEditor`, `SQLiteDB`                                                                                      |

## Configuration (`DATABASES`)

Configure `SQLiteBackend` in `project/settings.ts`:

```ts
// project/settings.ts
import { DbConfig } from "@alexi/core/db";
import { SQLiteBackend } from "@alexi/db-sqlite";

export const INSTALLED_APPS = [
  DbConfig,
  // ...your apps
];

export const DATABASES = {
  default: new SQLiteBackend({
    path: "./data/app.db",
  }),
};
```

Start the server or management commands with `--unstable-ffi`:

```bash
deno run -A --unstable-ffi manage.ts runserver --settings ./project/settings.ts
```

## In-Memory Testing (`:memory:`)

SQLite's `:memory:` mode (also the default when `path` is omitted) gives fast,
isolated relational databases for unit tests without touching the filesystem:

```ts
import { setup } from "@alexi/core";
import { SQLiteBackend } from "@alexi/db-sqlite";

Deno.test("runs queries against in-memory SQLite", async () => {
  const backend = new SQLiteBackend({ path: ":memory:" });
  await setup({ DATABASES: { default: backend } });

  try {
    // Run migrations or create tables and execute ORM queries...
  } finally {
    await backend.disconnect();
  }
});
```

Run tests with `--unstable-ffi`:

```bash
deno test -A --unstable-ffi
```

## Migrations

Use Alexi's built-in migration commands from `@alexi/core/db` (via `DbConfig` in
`INSTALLED_APPS`):

```bash
# Generate a new migration
deno run -A --unstable-ffi manage.ts makemigrations myapp --settings ./project/settings.ts

# Apply pending migrations
deno run -A --unstable-ffi manage.ts migrate --settings ./project/settings.ts

# Show migration status
deno run -A --unstable-ffi manage.ts showmigrations --settings ./project/settings.ts
```

For low-level DDL control, import `SQLiteSchemaEditor` (or
`SQLiteMigrationSchemaEditor`) directly from `@alexi/db-sqlite/schema`.

## Documentation

- [Database Backends](https://github.com/atzufuki/alexi/blob/main/docs/db/backends.md)
- [ORM Models & QuerySets](https://github.com/atzufuki/alexi/blob/main/docs/db/models.md)
- [Database Migrations](https://github.com/atzufuki/alexi/blob/main/docs/db/migrations.md)
- [Testing & `TestClient`](https://github.com/atzufuki/alexi/blob/main/docs/core/testing.md)
- [Native Desktop Apps (`deno desktop`)](https://github.com/atzufuki/alexi/blob/main/docs/desktop.md)

## License

MIT — see [LICENSE](https://github.com/atzufuki/alexi/blob/main/LICENSE) on
[GitHub](https://github.com/atzufuki/alexi).
