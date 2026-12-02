# Database Migrations

Alexi provides a Django-inspired migration system in `@alexi/core/db/migrations`
for managing database schema changes across PostgreSQL (`@alexi/db-postgres`),
SQLite (`@alexi/db-sqlite`), DenoKV (`@alexi/core/db/backends/denokv`), and
IndexedDB (`@alexi/core/db/backends/indexeddb`).

## Overview

The migration system allows you to:

- Define schema changes in version-controlled TypeScript migration files
- Apply and roll back migrations safely with a non-destructive deprecation model
- Track applied migrations and pending cleanups per backend
- Share migration logic across database backends

## Quick Start

### 1. Generate a Migration

```bash
deno task manage makemigrations users
```

`makemigrations` compares your current model definitions against existing
migrations using `StateComparator` and generates an **immediately runnable,
self-contained TypeScript migration file** (for example,
`src/users/migrations/0001_initial.ts`) — complete with frozen snapshot models,
exact minimal `@alexi/core/db` imports, topologically ordered `ForeignKey`
operations, and automatic `backwards()` reversal.

### 2. Review the Generated Migration

For standard schema changes (`createModel`, `deprecateModel`, `addField`,
`deprecateField`, `alterField`, `createIndex`, `dropIndex`), no manual editing
is required:

```typescript
import { Migration } from "@alexi/core/db/migrations";
import type {
  MigrationDependency,
  MigrationSchemaEditor,
} from "@alexi/core/db/migrations";
import { AutoField, CharField, DateTimeField, Model } from "@alexi/core/db";

// Snapshot model frozen at this migration's point in time
class UserModel extends Model {
  static override meta = {
    dbTable: "users",
  };

  id = new AutoField({ primaryKey: true });
  email = new CharField({ maxLength: 255, unique: true });
  name = new CharField({ maxLength: 100 });
  createdAt = new DateTimeField({ autoNowAdd: true });
}

export default class Migration0001Initial extends Migration {
  readonly name: string = "0001_initial";
  override dependencies: MigrationDependency[] = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(UserModel);
  }

  // backwards() is auto-generated from the forwards() operation log
}
```

If a field has a non-serializable option (such as a callable
`default: () => ...` or `uploadTo` function), `makemigrations` omits that option
and inserts a clear `// TODO:` comment so the generated file still compiles
cleanly.

### 3. Apply Migrations

```bash
deno task manage migrate
```

### 4. Verify & Check Status

```bash
# Confirm models and migrations are in sync (exits 0 with "No changes detected.")
deno task manage makemigrations --check

# Verify forward → rollback → re-apply reversibility
deno task manage migrate --test

# Show applied and pending migrations
deno task manage showmigrations
```

## `Migration` Class

Every migration extends `Migration` from `@alexi/core/db/migrations`:

```typescript
import {
  Migration,
  type MigrationSchemaEditor,
} from "@alexi/core/db/migrations";

export default class Migration0002 extends Migration {
  // Required: unique name within the app
  name = "0002_add_email_verified";

  // Dependencies that must run first
  dependencies = ["0001_create_users"];

  // Apply the migration
  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    // Schema changes here
  }

  // Reverse the migration (optional — omit for irreversible migrations)
  async backwards(schema: MigrationSchemaEditor): Promise<void> {
    // Undo changes here
  }
}
```

### Migration Properties & Methods

| Member         | Type / Returns          | Description                                             |
| -------------- | ----------------------- | ------------------------------------------------------- |
| `name`         | `string`                | Unique migration name (e.g. `0001_initial`)             |
| `dependencies` | `MigrationDependency[]` | Migrations that must run first                          |
| `appLabel`     | `string`                | Set automatically by the loader                         |
| `forwards()`   | `Promise<void>`         | Apply the migration (required)                          |
| `backwards()`  | `Promise<void>`         | Reverse the migration (optional — omit if irreversible) |
| `canReverse()` | `boolean`               | Returns `true` if `backwards()` is implemented          |

### Dependencies

Dependencies can be same-app strings or cross-app tuples:

```typescript
dependencies = [
  "0001_initial", // Same app
  ["auth", "0001_create_users"], // Different app
];
```

## Schema Editor (`MigrationSchemaEditor`)

### Creating Models

```typescript
await schema.createModel(UserModel);
```

### Adding Fields

```typescript
import { BooleanField } from "@alexi/core/db";

await schema.addField(
  UserModel,
  "emailVerified",
  new BooleanField({ default: false }),
);
```

### Removing Fields (Deprecation)

Instead of destructively deleting data, Alexi's deprecation model renames
columns to `_deprecated_NNNN_<name>`:

```typescript
await schema.deprecateField(UserModel, "legacyField");
// Renames column to: _deprecated_0002_legacyField
```

### Altering & Renaming Fields

```typescript
import { CharField } from "@alexi/core/db";

await schema.alterField(
  UserModel,
  "name",
  new CharField({ maxLength: 200 }),
);

await schema.renameField(UserModel, "oldName", "newName");
```

### Creating & Dropping Indexes

```typescript
await schema.createIndex(UserModel, ["email"]);
await schema.createIndex(UserModel, ["email"], { unique: true });
await schema.createIndex(UserModel, ["lastName", "firstName"]);

await schema.dropIndex(UserModel, "idx_users_email");
```

### Dropping Fields (Permanent)

```typescript
await schema.dropField(UserModel, "temporaryField");
```

> **Warning:** Unlike `deprecateField()`, `dropField()` permanently deletes the
> column and its data.

### Deprecating Models

```typescript
await schema.deprecateModel(UserModel);
// Renames table to: _deprecated_0002_users
```

### Raw SQL (SQL Backends)

```typescript
await schema.executeRaw("UPDATE users SET name = LOWER(name)");
```

## Deprecation Model

1. **Never delete data on normal migrations** — Columns and tables are renamed,
   not dropped.
2. **Safe rollbacks** — Rollback restores the original column/table name.
3. **Scheduled cleanup** — Permanently purge expired deprecated items with:

```bash
# Preview cleanup plan
deno task manage migrate --cleanup --plan

# Permanently clean up (destructive)
deno task manage migrate --cleanup
```

## Data Migrations

For data-only transformations, extend `DataMigration`. Always declare a frozen
**snapshot model** inside the migration file — never import the live application
model.

### Non-Reversible Data Migration

```typescript
import { AutoField, CharField, Manager, Model } from "@alexi/core/db";
import {
  DataMigration,
  type MigrationSchemaEditor,
} from "@alexi/core/db/migrations";

// ✅ Snapshot model with Manager (needed for ORM queries inside DataMigration)
class ArticleModel extends Model {
  static override meta = { dbTable: "articles" };
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });

  static objects = new Manager(ArticleModel);
}

export default class Migration0004 extends DataMigration {
  name = "0004_uppercase_titles";
  dependencies = ["0003_normalize_emails"];

  async forwards(_schema: MigrationSchemaEditor): Promise<void> {
    const articles = await ArticleModel.objects.all().fetch();
    for (const article of articles.array()) {
      article.title.set(article.title.get().toUpperCase());
      await article.save({ updateFields: ["title"] });
    }
  }
}
```

### `DataMigration` and `--test`

During `migrate --test` (apply → rollback → re-apply), non-reversible
`DataMigration` subclasses (those without `backwards()`) are skipped in both the
backward and re-apply passes so they are never double-applied. Reversible
`DataMigration` subclasses with an explicit `backwards()` method participate in
the full reversibility test.

### Reversible Data Migration

Preserve original values in a temporary field and clean it up with `dropField()`
on rollback:

```typescript
import { AutoField, CharField, Model } from "@alexi/core/db";
import {
  DataMigration,
  type MigrationSchemaEditor,
} from "@alexi/core/db/migrations";

class UserModel extends Model {
  static override meta = { dbTable: "users" };
  id = new AutoField({ primaryKey: true });
  email = new CharField({ maxLength: 255, unique: true });
}

export default class Migration0003 extends DataMigration {
  name = "0003_normalize_emails";
  dependencies = ["0002_add_email_verified"];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.addField(
      UserModel,
      "originalEmail",
      new CharField({ maxLength: 255, null: true }),
    );
    await schema.executeSQL(`UPDATE users SET original_email = email`);
    await schema.executeSQL(`UPDATE users SET email = LOWER(email)`);
  }

  async backwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.executeSQL(`UPDATE users SET email = original_email`);
    await schema.dropField(UserModel, "originalEmail");
  }
}
```

## Management Commands

### `makemigrations`

Detects model changes against existing migrations and generates runnable
TypeScript migration files with frozen snapshot models and executable
`forwards()` operations.

```bash
# Detect changes and generate a runnable migration for an app
deno task manage makemigrations users

# With custom migration name suffix
deno task manage makemigrations users --name add_profile_fields

# Create an empty migration skeleton for manual data or raw SQL migrations
deno task manage makemigrations users --empty

# Check for unmigrated changes (CI)
deno task manage makemigrations --check

# Preview generated TypeScript without writing files
deno task manage makemigrations users --dry-run
```

### `migrate`

```bash
# Apply all pending migrations
deno task manage migrate

# Apply migrations for a specific app or target
deno task manage migrate users
deno task manage migrate users 0002_add_email

# Rollback all migrations for an app
deno task manage migrate users zero

# Show execution plan (dry run)
deno task manage migrate --plan

# Test reversibility (apply → rollback → apply)
deno task manage migrate --test

# Clean up deprecated items
deno task manage migrate --cleanup --cleanup-days 7
```

### `showmigrations`

```bash
deno task manage showmigrations
deno task manage showmigrations users
deno task manage showmigrations --deprecations
deno task manage showmigrations --list
```

## Backend Support

### PostgreSQL (`@alexi/db-postgres`)

Uses SQL tables `_alexi_migrations` and `_alexi_deprecations`:

```typescript
import { setup } from "@alexi/core";
import { PostgresBackend } from "@alexi/db-postgres";

const backend = new PostgresBackend({
  host: "localhost",
  database: "myapp",
  user: "postgres",
  password: "secret",
});

await setup({ DATABASES: { default: backend } });
```

### SQLite (`@alexi/db-sqlite`)

Uses SQL tables `_alexi_migrations` and `_alexi_deprecations` via
`SQLiteSchemaEditor` / `SQLiteMigrationSchemaEditor` (requires
`--unstable-ffi`):

```typescript
import { setup } from "@alexi/core";
import { SQLiteBackend } from "@alexi/db-sqlite";

const backend = new SQLiteBackend({ path: "./data/myapp.db" });
await setup({ DATABASES: { default: backend } });
```

### DenoKV (`@alexi/core/db/backends/denokv`)

Uses KV keys `["_alexi", "migrations", "<name>"]` and
`["_alexi", "deprecations", "<name>"]`:

```typescript
import { setup } from "@alexi/core";
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";

const backend = new DenoKVBackend({ path: "./data/myapp.db" });
await setup({ DATABASES: { default: backend } });
```

### IndexedDB (`@alexi/core/db/backends/indexeddb`)

Uses native IndexedDB `versionchange` upgrades paired with cursor scans. See the
[IndexedDB Migrations Guide](../indexeddb-migrations.md).

### Recorder Factory

```typescript
import { createMigrationRecorder } from "@alexi/core/db/migrations";

const recorder = createMigrationRecorder(backend);
const isApplied = await recorder.isApplied("users.0001_create_users");
const applied = await recorder.getAppliedMigrations();
```

## Best Practices

1. **Keep migrations small and single-purpose.**
2. **Always use frozen snapshot models** with
   `static override meta = { dbTable: "..." }` — never import live application
   models inside migration files.
3. **Rely on auto-reversal for schema operations** — omit `backwards()` for
   standard schema migrations so `MigrationExecutor` reverses them
   automatically, and override `backwards()` when using `executeSQL()` or custom
   rollback logic.
4. **Use `deprecateField()` / `deprecateModel()`** instead of destructive drops.
5. **Run `migrate --test`** in CI to verify forward → rollback → re-apply. See
   [CI Migration Testing](./migrations-ci.md).

## Import Reference

```typescript
// Migration classes & schema editor
import {
  DataMigration,
  Migration,
  MigrationSchemaEditor,
} from "@alexi/core/db/migrations";

// Migration types
import type {
  DeprecationInfo,
  MigrationDependency,
  MigrationOptions,
} from "@alexi/core/db/migrations";

// Recorder factory & interfaces
import {
  createDeprecationRecorder,
  createMigrationRecorder,
  DenoKVDeprecationRecorder,
  DenoKVMigrationRecorder,
  PostgresDeprecationRecorder,
  PostgresMigrationRecorder,
} from "@alexi/core/db/migrations";
import type {
  IDeprecationRecorder,
  IMigrationRecorder,
} from "@alexi/core/db/migrations";

// State comparison, code generation & execution
import {
  generateMigrationFile,
  MigrationExecutor,
  MigrationLoader,
  ModelState,
  ProjectState,
  StateComparator,
} from "@alexi/core/db/migrations";
```
