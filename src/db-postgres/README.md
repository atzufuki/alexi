# @alexi/db-postgres

PostgreSQL ORM backend and migration schema editor for **Alexi**
(`@alexi/core/db`), powered by `npm:pg`.

Provides connection pooling, compiled `Q()` and `F()` SQL queries, context-bound
`atomic()` transactions with nested savepoints, and schema migrations.

> **Why is PostgreSQL a separate package?** Keeping `npm:pg` out of
> `@alexi/core` ensures `@alexi/core` stays 100% pure TypeScript with zero npm
> or FFI dependencies so it runs cleanly on Deno Deploy and in Browser / Service
> Worker bundles.

## Installation

```bash
deno add jsr:@alexi/core jsr:@alexi/db-postgres
```

## Exported Subpaths

| Subpath                     | Contents                                                                                                                                           |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@alexi/db-postgres`        | `PostgresBackend`, `PostgresConfig`, `PostgresSchemaEditor`, `PostgresMigrationSchemaEditor`, `PostgresQueryBuilder`, value converters & type maps |
| `@alexi/db-postgres/schema` | `PostgresSchemaEditor`, `PostgresMigrationSchemaEditor`, `PostgresQueryable`                                                                       |

## Configuration (`DATABASES`)

### Using a Connection String (`DATABASE_URL`)

```ts
// project/settings.ts
import { DbConfig } from "@alexi/core/db";
import { PostgresBackend } from "@alexi/db-postgres";

export const INSTALLED_APPS = [
  DbConfig,
  // ...your apps
];

export const DATABASES = {
  default: new PostgresBackend({
    engine: "postgres",
    name: "myapp",
    connectionString: Deno.env.get("DATABASE_URL"),
    // Use "schema" test isolation on managed PostgreSQL (Deno Deploy, Supabase, Railway)
    // where the database role does not have CREATEDB privileges:
    testIsolation: "schema",
  }),
};
```

### Using Individual Parameters

The underlying `npm:pg` driver also automatically reads standard PostgreSQL
environment variables (`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`,
`PGDATABASE`):

```ts
import { PostgresBackend } from "@alexi/db-postgres";

export const DATABASES = {
  default: new PostgresBackend({
    engine: "postgres",
    name: "myapp",
    host: "localhost",
    port: 5432,
    user: "postgres",
    password: Deno.env.get("POSTGRES_PASSWORD"),
    ssl: false,
    schema: "public",
    pool: {
      min: 0,
      max: 10,
      idleTimeoutMillis: 10_000,
    },
  }),
};
```

### Standalone Usage

Outside `getHttpApplication()`, initialize the backend with `setup()` from
`@alexi/core`:

```ts
import { setup } from "@alexi/core";
import { PostgresBackend } from "@alexi/db-postgres";

await setup({
  DATABASES: {
    default: new PostgresBackend({
      engine: "postgres",
      name: "myapp",
      connectionString: Deno.env.get("DATABASE_URL"),
    }),
  },
});
```

## Migrations

Use Alexi's built-in migration commands from `@alexi/core/db` (via `DbConfig` in
`INSTALLED_APPS`):

```bash
# Generate a new migration for an app
deno run -A manage.ts makemigrations myapp --settings ./project/settings.ts

# Apply pending migrations
deno run -A manage.ts migrate --settings ./project/settings.ts

# Dry-run migrations against an isolated test database or schema
deno run -A manage.ts migrate --test --settings ./project/settings.ts

# Show migration status
deno run -A manage.ts showmigrations --settings ./project/settings.ts
```

For low-level DDL control, import `PostgresSchemaEditor` (or
`PostgresMigrationSchemaEditor`) directly from `@alexi/db-postgres/schema`.

## Documentation

- [Database Backends](https://github.com/atzufuki/alexi/blob/main/docs/db/backends.md)
- [ORM Models & QuerySets](https://github.com/atzufuki/alexi/blob/main/docs/db/models.md)
- [Database Migrations](https://github.com/atzufuki/alexi/blob/main/docs/db/migrations.md)
- [Migrations in CI](https://github.com/atzufuki/alexi/blob/main/docs/db/migrations-ci.md)
- [Deployment Guide](https://github.com/atzufuki/alexi/blob/main/docs/deployment.md)

## License

MIT — see [LICENSE](https://github.com/atzufuki/alexi/blob/main/LICENSE) on
[GitHub](https://github.com/atzufuki/alexi).
