# Database Migrations

Alexi provides a Django-inspired migration system for managing database schema
changes across PostgreSQL and DenoKV backends.

## Overview

The migration system allows you to:

- Define schema changes in version-controlled migration files
- Apply and rollback migrations safely
- Track which migrations have been applied
- Use the same migration code across different database backends

## Quick Start

### 1. Create a Migration

```bash
deno task manage makemigrations users --name create_users
```

This creates a migration file at `src/users/migrations/0001_create_users.ts`.

### 2. Edit the Migration

```typescript
import { Migration, MigrationSchemaEditor } from "@alexi/db/migrations";
import {
  AutoField,
  CharField,
  DateTimeField,
  EmailField,
  Model,
} from "@alexi/db";

// Snapshot model at this point in time
class UserModel extends Model {
  static meta = { dbTable: "users" };
  id = new AutoField({ primaryKey: true });
  email = new EmailField({ unique: true });
  name = new CharField({ maxLength: 100 });
  createdAt = new DateTimeField({ autoNowAdd: true });
}

export default class Migration0001 extends Migration {
  name = "0001_create_users";
  dependencies = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(UserModel);
  }

  async backwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.deprecateModel(UserModel);
  }
}
```

### 3. Apply Migrations

```bash
deno task manage migrate
```

### 4. Check Status

```bash
deno task manage showmigrations
```

## Migration Class

Every migration extends the `Migration` base class:

```typescript
import { Migration, MigrationSchemaEditor } from "@alexi/db/migrations";

export default class Migration0002 extends Migration {
  // Required: unique name within the app
  name = "0002_add_email_verified";

  // Dependencies that must run first
  dependencies = ["0001_create_users"];

  // Apply the migration
  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    // Schema changes here
  }

  // Reverse the migration (optional - omit for irreversible migrations)
  async backwards(schema: MigrationSchemaEditor): Promise<void> {
    // Undo changes here
  }
}
```

### Migration Properties

| Property       | Type                    | Description                                  |
| -------------- | ----------------------- | -------------------------------------------- |
| `name`         | `string`                | Unique migration name (e.g., `0001_initial`) |
| `dependencies` | `MigrationDependency[]` | Migrations that must run first               |
| `appLabel`     | `string`                | Set automatically by the loader              |

### Methods

| Method         | Returns   | Description                                              |
| -------------- | --------- | -------------------------------------------------------- |
| `forwards()`   | `Promise` | Apply the migration (required)                           |
| `backwards()`  | `Promise` | Reverse the migration (optional - omit for irreversible) |
| `canReverse()` | `boolean` | Returns `true` if `backwards()` is implemented           |

### Dependencies

Dependencies can be:

- **Same app**: Just the migration name (`"0001_initial"`)
- **Cross-app**: Tuple with app and name (`["auth", "0001_create_users"]`)

```typescript
dependencies = [
  "0001_initial", // Same app
  ["auth", "0001_create_users"], // Different app
];
```

## Schema Editor

The `MigrationSchemaEditor` provides methods for modifying database schema:

### Creating Models

```typescript
await schema.createModel(UserModel);
```

Creates a table based on the model's fields and meta options.

### Adding Fields

```typescript
import { BooleanField } from "@alexi/db";

await schema.addField(
  UserModel,
  "emailVerified",
  new BooleanField({ default: false }),
);
```

### Removing Fields (Deprecation)

Instead of deleting data, Alexi uses a **deprecation model** that renames
columns to `_deprecated_NNNN_<name>`:

```typescript
await schema.deprecateField(UserModel, "legacyField");
// Renames column to: _deprecated_0002_legacyField
```

This allows safe rollbacks without data loss.

### Altering Fields

```typescript
await schema.alterField(
  UserModel,
  "name",
  new CharField({ maxLength: 200 }), // Increased from 100
);
```

### Renaming Fields

```typescript
await schema.renameField(UserModel, "oldName", "newName");
```

### Creating Indexes

```typescript
// Simple index
await schema.createIndex(UserModel, ["email"]);

// Unique index
await schema.createIndex(UserModel, ["email"], { unique: true });

// Composite index
await schema.createIndex(UserModel, ["lastName", "firstName"]);
```

### Dropping Indexes

```typescript
await schema.dropIndex(UserModel, "idx_users_email");
```

### Dropping Fields (Permanent)

For permanent field deletion (use with caution - data will be lost):

```typescript
await schema.dropField(UserModel, "temporaryField");
```

> **Warning:** Unlike `deprecateField()`, this permanently deletes the column
> and its data. Only use this for cleanup or when you're certain the data is not
> needed (e.g., removing backup fields in reversible migrations).

### Deprecating Models

```typescript
await schema.deprecateModel(UserModel);
// Renames table to: _deprecated_0002_users
```

### Raw SQL (PostgreSQL only)

```typescript
await schema.executeRaw("UPDATE users SET name = LOWER(name)");
```

## Deprecation Model

Alexi uses a **deprecation model** instead of destructive deletes:

1. **Never delete data** - Columns and tables are renamed, not dropped
2. **Safe rollbacks** - Rollback simply renames back to the original name
3. **Cleanup later** - Use `migrate --cleanup` to permanently remove old data

### Example: Removing a Field

```typescript
// forwards: deprecate the field
async forwards(schema: MigrationSchemaEditor): Promise<void> {
  await schema.deprecateField(UserModel, "phoneNumber");
}

// backwards: restore the field
async backwards(schema: MigrationSchemaEditor): Promise<void> {
  // The deprecation recorder tracks what was deprecated
  // Rollback automatically restores the original name
}
```

### Cleanup

After sufficient time (default 30 days), permanently remove deprecated items:

```bash
# Show what would be cleaned up
deno task manage migrate --cleanup --plan

# Actually clean up (destructive!)
deno task manage migrate --cleanup
```

## Data Migrations

For data-only changes (no schema changes), use `DataMigration`.

### Non-Reversible Data Migration

Data migrations that modify data in-place without preserving the original should
omit the `backwards()` method:

```typescript
import { DataMigration, MigrationSchemaEditor } from "@alexi/db/migrations";

// ✅ Use a snapshot model inside the migration file — never import the live model
class UserModel extends Model {
  static meta = { dbTable: "users" };
  id = new AutoField({ primaryKey: true });
  email = new EmailField({ unique: true });
}

export default class Migration0003 extends DataMigration {
  name = "0003_normalize_emails";
  dependencies = ["0002_add_email_verified"];

  async forwards(_schema: MigrationSchemaEditor): Promise<void> {
    const users = await UserModel.objects.all().fetch();
    for (const user of users.array()) {
      user.email.set(user.email.get().toLowerCase());
      await user.save();
    }
  }

  // No backwards() method = migration cannot be reversed
  // Attempting rollback will show an error and be blocked
}
```

> **Note:** Omitting `backwards()` will:
>
> - Show a warning when applying the migration
> - Block rollback with an error (cannot reverse)
> - Skip the migration **in both the backward and forward re-apply passes**
>   during `--test` mode — see
>   [DataMigration and --test](#datamigration-and---test)

### ORM Queries Inside Data Migrations

Use **snapshot models** (defined in the migration file) for all ORM calls inside
`forwards()` and `backwards()`. Never import the live model from the
application:

```typescript
// ✅ Good: snapshot model with Manager
import { AutoField, CharField, Manager, Model } from "@alexi/db";
import { DataMigration } from "@alexi/db/migrations";
import type { MigrationSchemaEditor } from "@alexi/db/migrations";

class ArticleModel extends Model {
  static meta = { dbTable: "articles" };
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

> **Important:** Snapshot models inside data migrations **do** need
> `static objects = new Manager(...)` because they perform live ORM queries.
> Schema-only migrations (`createModel`, `addField`, etc.) do not.

### DataMigration and `--test`

When you run `migrate --test`, the executor verifies every migration can be
applied → rolled back → re-applied. Non-reversible `DataMigration` subclasses
(those without a `backwards()` method) are **skipped in both the backward and
the forward re-apply passes**:

```
Applying users.0003_normalize_emails...         ← normal forward pass
  Applied users.0003_normalize_emails (12ms)

Testing reversibility...
  Skipping users.0003_normalize_emails (no backwards() method)
  ← backward pass: skipped, data is NOT rolled back
  ← forward pass:  skipped, migration is NOT re-applied
  Reversibility test passed!
```

This means:

- **The migration is not double-applied.** The data it wrote in the first
  forward pass is preserved as-is.
- **The skip is intentional.** If your data migration is truly irreversible,
  there is nothing safe to roll back or re-apply.
- Only reversible `DataMigration` subclasses (those with an explicit
  `backwards()` override) participate in the full forward → backward → forward
  cycle.

### Reversible Data Migration

For data migrations that need to be reversible, preserve original data in a
temporary field and use `dropField()` in `backwards()`:

```typescript
import { DataMigration, MigrationSchemaEditor } from "@alexi/db/migrations";
import { EmailField } from "@alexi/db";
import { UserModel } from "../models.ts";

export default class Migration0003 extends DataMigration {
  name = "0003_normalize_emails";
  dependencies = ["0002_add_email_verified"];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    // 1. Add field to preserve original values
    await schema.addField(
      UserModel,
      "originalEmail",
      new EmailField({ maxLength: 255, null: true }),
    );

    // 2. Copy original data to backup field
    await schema.executeSQL(`UPDATE users SET original_email = email`);

    // 3. Transform data in place
    await schema.executeSQL(`UPDATE users SET email = LOWER(email)`);
  }

  async backwards(schema: MigrationSchemaEditor): Promise<void> {
    // 1. Restore original data
    await schema.executeSQL(`UPDATE users SET email = original_email`);

    // 2. Drop the backup field (permanent deletion)
    await schema.dropField(UserModel, "originalEmail");
  }
}
```

With this approach:

- **Original data preserved** - The backup field retains the original values
- **Safe rollback** - `backwards()` restores data and drops the backup field
- **Fully reversible** - No deprecated fields left after rollback

## Management Commands

### makemigrations

Generate a new migration file:

```bash
# Create migration for an app
deno task manage makemigrations users

# With custom name
deno task manage makemigrations users --name add_profile_fields

# Create empty migration
deno task manage makemigrations users --empty

# Check for unmigrated changes (CI)
deno task manage makemigrations --check

# Dry run - show what would be generated
deno task manage makemigrations users --dry-run
```

### migrate

Apply or rollback migrations:

```bash
# Apply all pending migrations
deno task manage migrate

# Apply migrations for specific app
deno task manage migrate users

# Migrate to specific migration
deno task manage migrate users 0002_add_email

# Rollback all migrations for an app
deno task manage migrate users zero

# Show what would be done (dry run)
deno task manage migrate --plan

# Test reversibility (apply → rollback → apply)
deno task manage migrate --test

# Clean up deprecated items older than 30 days
deno task manage migrate --cleanup

# Clean up items older than 7 days
deno task manage migrate --cleanup --cleanup-days 7
```

### showmigrations

Display migration status:

```bash
# Show all migrations
deno task manage showmigrations

# Show migrations for specific app
deno task manage showmigrations users

# Include deprecation information
deno task manage showmigrations --deprecations

# Simple list format
deno task manage showmigrations --list
```

Output example:

```
users
─────
  [X] 0001_create_users (applied: 2024-01-15 10:30:00)
  [X] 0002_add_email_verified (applied: 2024-01-16 14:22:00)
  [ ] 0003_add_profile

Total: 3 migration(s)
  Applied: 2
  Pending: 1
```

## Backend Support

### PostgreSQL

Uses SQL tables for migration tracking:

- `_alexi_migrations` - Applied migrations
- `_alexi_deprecations` - Deprecated items pending cleanup

```typescript
import { setup } from "@alexi/db";
import { PostgresBackend } from "@alexi/db/backends/postgres";

const backend = new PostgresBackend({
  host: "localhost",
  database: "myapp",
  user: "postgres",
  password: "secret",
});

await setup({ backend });
```

### DenoKV

Uses KV keys for migration tracking:

- `["_alexi", "migrations", "<name>"]` - Applied migrations
- `["_alexi", "deprecations", "<name>"]` - Deprecated items

```typescript
import { setup } from "@alexi/db";
import { DenoKVBackend } from "@alexi/db/backends/denokv";

const backend = new DenoKVBackend({
  path: "./data/myapp.db",
});

await backend.connect();
await setup({ backend });
```

### IndexedDB (Browser / Service Worker)

Uses native IndexedDB `versionchange` upgrades for object stores and indexes
paired with transactional cursor scans for data migrations, tracked in:

- `_alexi_migrations` - Applied migrations (`IndexedDBMigrationRecorder`)
- `_alexi_deprecations` - Deprecated items (`IndexedDBDeprecationRecorder`)

See the dedicated [IndexedDB Migrations Guide](../indexeddb-migrations.md) for
the hybrid design, browser/Service Worker startup lifecycle, version-skew
handling, and REST sync trade-offs.

### Recorder Factory

The migration system automatically selects the correct recorder based on your
backend:

```typescript
import { createMigrationRecorder } from "@alexi/db/migrations";

// Automatically returns PostgresMigrationRecorder or DenoKVMigrationRecorder
const recorder = createMigrationRecorder(backend);

// Check if migration was applied
const isApplied = await recorder.isApplied("users.0001_create_users");

// Get all applied migrations
const applied = await recorder.getAppliedMigrations();
```

## Best Practices

### 1. Keep Migrations Small

Each migration should do one thing:

```typescript
// ✅ Good: Single purpose
class Migration0002 extends Migration {
  name = "0002_add_email_verified";
  // Only adds one field
}

// ❌ Bad: Multiple unrelated changes
class Migration0002 extends Migration {
  name = "0002_various_changes";
  // Adds fields, removes fields, creates indexes...
}
```

### 2. Include Model Snapshots

Always include the model definition as it was at migration time. Never import
the live model class — it changes over time and will drift from what the
migration needs.

```typescript
// ✅ Good: Frozen snapshot — only the fields that existed at this point in time
class UserModel extends Model {
  static meta = { dbTable: "users" };
  id = new AutoField({ primaryKey: true });
  email = new EmailField();
}

export default class Migration0001 extends Migration {
  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(UserModel);
  }
}
```

```typescript
// ❌ Bad: Importing the live model — it will grow new fields over time
import { UserModel } from "../models.ts";

export default class Migration0001 extends Migration {
  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(UserModel); // breaks when the live model changes
  }
}
```

#### Snapshot model rules

- **`static meta = { dbTable: "..." }` is required.** The value must match the
  actual database table name exactly — it does not default to the class name.
- **Only include fields that existed at this point in time.** Adding a field
  that was introduced later will cause the snapshot to be out of sync.
- **No `Manager`, no application logic.** Snapshot models are used only for
  schema operations; they do not need `static objects` or any methods.
- **`dbTable` is the source of truth for raw SQL.** Any raw SQL strings in
  `forwards()` or `backwards()` must reference this exact value, not the class
  name. To find the correct `dbTable` for an existing table, check the snapshot
  model in the migration that created it.

### 3. Always Implement backwards()

Unless truly irreversible, always implement rollback:

```typescript
async forwards(schema: MigrationSchemaEditor): Promise<void> {
  await schema.addField(UserModel, "bio", new TextField({ blank: true }));
}

async backwards(schema: MigrationSchemaEditor): Promise<void> {
  await schema.deprecateField(UserModel, "bio");
}
```

### 4. Use Deprecation for Removals

Never use `dropColumn` or `dropTable` directly:

```typescript
// ✅ Good: Use deprecation
await schema.deprecateField(UserModel, "legacyField");

// ❌ Bad: Direct deletion (data loss, can't rollback)
await schema.executeRaw("ALTER TABLE users DROP COLUMN legacy_field");
```

### 5. Test Migrations

Run migrations in test mode to verify reversibility:

```bash
deno task manage migrate --test
```

This applies migrations, rolls them back, and re-applies them to catch issues.

## Troubleshooting

### Migration Not Found

```
Error: Migration 'users.0002_add_email' not found
```

Check that:

1. The file exists in `src/users/migrations/`
2. The file has a default export extending `Migration`
3. The `name` property matches the expected name

### no such table (during --test with data migrations)

```
Error: no such table: users
```

If a data migration calls `Model.objects.using("default")` (or uses the default
backend implicitly) during `--test` mode, it may hit the **original** database
instead of the isolated test copy — where the schema migration has not yet been
applied.

**Root cause:** `--test` runs migrations against an isolated in-memory copy of
the backend. If the global backend registry still points to the original
backend, ORM calls inside `forwards()` will use the wrong connection.

**Fix (framework-side):** `migrate --test` automatically replaces every
registered backend in the global registry with the test copy for the duration of
the run, and restores originals afterwards. This is handled transparently — no
changes are needed in your migration code.

**If you still see the error:**

1. Make sure you are on a recent version of `@alexi/core` (the fix shipped in
   the same release that resolved issue #380).
2. Confirm your snapshot model uses `static meta = { dbTable: "..." }` with the
   correct table name — a wrong `dbTable` will also produce a "no such table"
   error.
3. Ensure the migration that creates the table is listed in `dependencies`
   before the data migration.

### Circular Dependencies

```
Error: Circular dependency detected: users.0001 → auth.0001 → users.0001
```

Refactor to break the cycle, possibly using a third migration.

### Cannot Rollback Irreversible Migration

```
Error: Cannot rollback users.0003_data_cleanup: migration has no backwards() method
```

If a migration has no `backwards()` method, it cannot be rolled back. You may
need to create a new migration to undo the changes manually.

### Deprecated Item Not Found During Rollback

If a deprecated column was manually deleted, rollback will fail. Restore from
backup or recreate the column manually.

## Import Reference

```typescript
// Migration classes
import {
  DataMigration,
  Migration,
  MigrationSchemaEditor,
} from "@alexi/db/migrations";

// Migration types
import type {
  DeprecationInfo,
  MigrationDependency,
  MigrationOptions,
} from "@alexi/db/migrations";

// Recorder factory (for custom tooling)
import {
  createDeprecationRecorder,
  createMigrationRecorder,
} from "@alexi/db/migrations";

// Recorder interfaces
import type {
  IDeprecationRecorder,
  IMigrationRecorder,
} from "@alexi/db/migrations";

// Specific recorders (rarely needed directly)
import {
  DenoKVDeprecationRecorder,
  DenoKVMigrationRecorder,
  PostgresDeprecationRecorder,
  PostgresMigrationRecorder,
} from "@alexi/db/migrations";

// State comparison (for makemigrations)
import {
  ModelState,
  ProjectState,
  StateComparator,
} from "@alexi/db/migrations";

// Executor (for custom tooling)
import { MigrationExecutor, MigrationLoader } from "@alexi/db/migrations";
```
