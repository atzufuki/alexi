# Management Commands

Alexi provides a Django-inspired management command system for running
administrative tasks from the command line. This includes built-in commands for
common operations and the ability to create custom commands.

## Overview

Management commands are run through the `manage.ts` script in your project root:

```bash
deno run -A --unstable-kv manage.ts <command> [options]
```

The management system:

- Discovers and registers commands from installed apps
- Parses command-line arguments
- Provides a consistent interface for all commands
- Supports help text and argument validation

---

## Built-in Commands

### help

Display available commands or help for a specific command.

```bash
# List all commands
deno run -A manage.ts help

# Get help for a specific command
deno run -A manage.ts help runserver
deno run -A manage.ts help test
```

### runserver

Start the development server with Django-style backend auto-reload and browser
live-reload.

```bash
# Default (port 8000, auto-reload + browser live-reload enabled)
deno run -A --unstable-kv manage.ts runserver --settings ./project/settings.ts

# Custom port and host
deno run -A --unstable-kv manage.ts runserver --settings ./project/settings.ts --port 3000 --host 127.0.0.1

# Disable backend auto-reload, /hmr SSE, and browser live-reload injection
deno run -A --unstable-kv manage.ts runserver --settings ./project/settings.ts --no-reload

# Debug mode
deno run -A --unstable-kv manage.ts runserver --settings ./project/settings.ts --debug
```

| Option           | Type      | Default                 | Description                                                        |
| ---------------- | --------- | ----------------------- | ------------------------------------------------------------------ |
| `--port, -p`     | `number`  | `8000`                  | Port to listen on                                                  |
| `--host, -H`     | `string`  | `0.0.0.0`               | Host to bind to                                                    |
| `--settings, -s` | `string`  | `./project/settings.ts` | Settings module path                                               |
| `--no-reload`    | `boolean` | `false`                 | Disable backend auto-reload, `/hmr` SSE, and live-reload injection |
| `--debug`        | `boolean` | `false`                 | Enable CLI debug output                                            |

#### Backend Auto-Reload & Browser Live-Reload (`/hmr`)

By default (unless `--no-reload` is passed), `runserver` provides full-stack
automatic reloading without external tools:

- **Backend auto-reload (parent/child supervisor):** `runserver` supervises a
  child Deno process (`ALEXI_RUNSERVER_CHILD=1`) and watches `src/`, `project/`,
  and root `deno.json`/`deno.jsonc` (excluding `static/`, `dist/`, `.git/`, and
  configured bundle output directories). When a backend `.ts`, `.tsx`, `.json`,
  or `.jsonc` file changes, the child process is stopped gracefully (`SIGTERM`
  with fallback timeout), the port is released, and a fresh process is spawned.
  `SIGINT`/`SIGTERM` is forwarded cleanly to the child so stopping the server
  leaves zero orphan processes.
- **Built-in `/hmr` SSE endpoint:** Mounted automatically whenever `--no-reload`
  is not set (works with or without `@alexi/bundler`). On connect it emits
  `event: connected` with a server `bootId` (`{"bootId":"..."}`), and it
  broadcasts `data: reload` whenever:
  - a `.html` template or `.css` stylesheet changes (reloading templates in
    place and refreshing open browser tabs without restarting Deno), or
  - `@alexi/bundler` finishes rebuilding a frontend or Service Worker bundle.
- **Automatic dev-only browser script injection:** Active **only** when
  `DEBUG = true` and `--no-reload` is not set (never active when `DEBUG = false`
  or in production `project/http.ts`). Prepends a dev middleware that injects a
  minimal inline `<script>` before `</body>` on full `text/html` responses
  (skipping `HX-Request: true` HTMX partials, `101`, `204`, `3xx`, JSON, binary,
  and `text/event-stream` responses). The client connects to `/hmr`, reloads on
  `reload` events or when a backend restart produces a new `bootId`, and calls
  `registration.update()` first if a Service Worker is controlling the page.
- **Opting out (`--no-reload`):** Runs the HTTP server directly in a single
  process with no file watchers, no `/hmr` endpoint, and no HTML script
  injection.

### test

Run tests with an isolated test server and database.

```bash
# Run all tests
deno run -A --unstable-kv manage.ts test

# With custom port
deno run -A --unstable-kv manage.ts test --port 8001

# Run specific tests
deno run -A --unstable-kv manage.ts test --pattern "src/**/tests/login_*"

# Stop at first failure
deno run -A --unstable-kv manage.ts test --failfast

# Keep test database for debugging
deno run -A --unstable-kv manage.ts test --keepdb
```

| Option           | Type      | Default                 | Description                    |
| ---------------- | --------- | ----------------------- | ------------------------------ |
| `--port, -p`     | `number`  | `8001`                  | Port for test server           |
| `--host, -H`     | `string`  | `127.0.0.1`             | Host for test server           |
| `--settings, -s` | `string`  | `./project/settings.ts` | Settings module                |
| `--pattern`      | `string`  | (from settings)         | Test file glob pattern         |
| `--filter`       | `string`  | -                       | Filter tests by name           |
| `--failfast`     | `boolean` | `false`                 | Stop at first failure          |
| `--keepdb`       | `boolean` | `false`                 | Keep test database after tests |

The test command:

1. Creates a temporary test database
2. Starts the server on the specified port
3. Runs tests matching the pattern
4. Cleans up the test database (unless `--keepdb`)

### startapp

Create a new application within your project.

```bash
deno run -A manage.ts startapp myapp --settings ./project/settings.ts
```

| Option       | Type      | Default  | Description              |
| ------------ | --------- | -------- | ------------------------ |
| `--settings` | `string`  | (prompt) | Settings module path     |
| `--no-input` | `boolean` | `false`  | Skip interactive prompts |

The command generates a unified app with server-side files under `src/myapp/`
and Service Worker files under `src/myapp/workers/myapp/`. It also exports a
named `MyappConfig` from `src/myapp/mod.ts` ready to add to `INSTALLED_APPS`.

After running `startapp`, add the config to your settings:

```ts
// project/settings.ts
import { MyappConfig } from "@myapp/mod.ts";

export const INSTALLED_APPS = [
  // ...existing apps...
  MyappConfig,
];
```

### flush

Clear all data from the database.

```bash
# With confirmation prompt
deno run -A --unstable-kv manage.ts flush

# Skip confirmation
deno run -A --unstable-kv manage.ts flush --yes
deno run -A --unstable-kv manage.ts flush --no-input

# Specific database
deno run -A --unstable-kv manage.ts flush --database ./data/myapp.db
```

| Option       | Type      | Default   | Description                       |
| ------------ | --------- | --------- | --------------------------------- |
| `--yes`      | `boolean` | `false`   | Skip confirmation                 |
| `--no-input` | `boolean` | `false`   | Skip confirmation (same as --yes) |
| `--database` | `string`  | (default) | Database path                     |

> ⚠️ **Warning:** This action is irreversible. All data will be permanently
> deleted.

### check

Run Alexi's Django-style system check framework to detect model, settings,
database, storage, and (with `--deploy`) production security issues.

```bash
# Run all standard system checks
deno run -A --unstable-kv manage.ts check --settings ./project/settings.ts

# Include production deployment security checks
deno run -A --unstable-kv manage.ts check --deploy --settings ./project/production.ts

# Run only checks with specific tags
deno run -A --unstable-kv manage.ts check --tag models --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts check --deploy --tag security --settings ./project/production.ts

# List available check tags
deno run -A manage.ts check --list-tags
deno run -A manage.ts check --deploy --list-tags

# Exit non-zero on warnings (useful in CI)
deno run -A --unstable-kv manage.ts check --deploy --fail-level WARNING --settings ./project/production.ts
```

| Option           | Type      | Default   | Description                                                                              |
| ---------------- | --------- | --------- | ---------------------------------------------------------------------------------------- |
| `--settings, -s` | `string`  | -         | Settings module path                                                                     |
| `--deploy`       | `boolean` | `false`   | Include production security checks (`Tags.security`)                                     |
| `--tag, -t`      | `array`   | -         | Run only checks with the given tag(s) (repeatable or comma-separated)                    |
| `--list-tags`    | `boolean` | `false`   | Print all available check tags and exit                                                  |
| `--fail-level`   | `string`  | `"ERROR"` | Minimum severity causing non-zero exit (`CRITICAL`, `ERROR`, `WARNING`, `INFO`, `DEBUG`) |
| `--database`     | `array`   | -         | Database alias(es) to pass to database checks                                            |

#### Built-in System Checks

- **Models (`models`):** duplicate `dbTable` names (`models.E028`), multiple
  `primaryKey: true` fields (`models.E026`), nonexistent or `ManyToManyField`
  references in `meta.ordering` (`models.E015`), `meta.indexes`
  (`models.E012`/`E013`), and `meta.uniqueTogether` (`models.E012`/`E013`),
  invalid `CharField.maxLength` (`fields.E121`), `ForeignKey` with
  `OnDelete.SET_NULL` without `null: true` (`fields.E320`), and unresolved
  string relation targets (`fields.E300`).
- **Databases & Storages (`database`, `files`, `staticfiles`, `settings`):**
  unconfigured `DATABASES` (`databases.W001`) or missing `default` alias
  (`databases.W002`), unconfigured `STORAGES` (`files.W001`) or missing
  `default` alias (`files.W002`), deprecated `DEFAULT_FILE_STORAGE`
  (`files.W003`), and missing trailing slash on `STATIC_URL` / `MEDIA_URL`
  (`staticfiles.W001` / `files.W004`).
- **Deployment Security (`security`, `--deploy` only):** missing
  `SecurityMiddleware` (`security.W001`), missing `CsrfViewMiddleware`
  (`security.W003`), unset `SECURE_HSTS_SECONDS` (`security.W004`), unset
  `SECURE_HSTS_INCLUDE_SUBDOMAINS` / `SECURE_HSTS_PRELOAD` (`security.W005` /
  `security.W021`), disabled `SECURE_CONTENT_TYPE_NOSNIFF` (`security.W006`),
  unset `SECURE_SSL_REDIRECT` (`security.W008`), missing or weak `SECRET_KEY`
  (`security.W009`), unset `SESSION_COOKIE_SECURE` (`security.W012`),
  `DEBUG === true` (`security.W018`), and empty or wildcard `ALLOWED_HOSTS`
  (`security.W020` / `security.W025`).

#### Registering Custom Checks & Silencing Warnings

Register custom checks (for example, inside `AppConfig.ready()`) with
`registerCheck(fn, ...tags)`:

```ts
import {
  CheckError,
  CheckWarning,
  registerCheck,
  Tags,
} from "@alexi/core/management";

registerCheck((context) => {
  const errors = [];
  if (!context.settings?.DEFAULT_FROM_EMAIL) {
    errors.push(
      new CheckWarning("DEFAULT_FROM_EMAIL is empty.", {
        hint: "Set DEFAULT_FROM_EMAIL in project/settings.ts.",
        obj: "settings.DEFAULT_FROM_EMAIL",
        id: "myapp.W001",
      }),
    );
  }
  return errors;
}, Tags.settings);

// Deployment-only custom check (runs only with --deploy)
registerCheck(
  (context) => {
    if (!context.settings?.CACHES) {
      return [
        new CheckError("Production requires a configured cache backend.", {
          id: "myapp.E001",
        }),
      ];
    }
    return [];
  },
  Tags.caches,
  { deploy: true },
);
```

Known check IDs can be silenced in settings via `SILENCED_SYSTEM_CHECKS`:

```ts
// project/production.ts
export const SILENCED_SYSTEM_CHECKS = ["security.W004", "security.W008"];
```

### dumpdata

Serialize database records to deterministic Django-style JSON fixtures.

```bash
# Dump all models to stdout (compact JSON)
deno run -A --unstable-kv manage.ts dumpdata --settings ./project/settings.ts

# Pretty-print with 2-space indentation to a file
deno run -A --unstable-kv manage.ts dumpdata --indent 2 --output fixtures/all.json --settings ./project/settings.ts

# Dump a single app or app.Model
deno run -A --unstable-kv manage.ts dumpdata blog --indent 2 --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts dumpdata blog.Author blog.Post --indent 2 --settings ./project/settings.ts

# Exclude apps or models and serialize foreign keys via naturalKey()
deno run -A --unstable-kv manage.ts dumpdata --exclude auth --exclude sessions --natural-foreign --indent 2 --settings ./project/settings.ts
```

| Option              | Type       | Default   | Description                                                         |
| ------------------- | ---------- | --------- | ------------------------------------------------------------------- |
| `[app[.Model] ...]` | positional | (all)     | Restrict dump to the specified app(s) or `app.Model` label(s)       |
| `--settings, -s`    | `string`   | -         | Settings module path                                                |
| `--database`        | `string`   | `default` | Named database backend from `DATABASES`                             |
| `--indent`          | `number`   | -         | Pretty-print JSON with this many indentation spaces                 |
| `--output, -o`      | `string`   | (stdout)  | Write JSON fixture output to a file path                            |
| `--exclude, -e`     | `array`    | -         | Exclude app or `app.Model` label(s) (repeatable or comma-separated) |
| `--natural-foreign` | `boolean`  | `false`   | Emit `naturalKey()` arrays for FK/O2O/M2M relations when supported  |
| `--natural-primary` | `boolean`  | `false`   | Omit `pk` for models implementing `naturalKey()`                    |
| `--pks`             | `array`    | -         | Dump only objects with these primary keys (single model only)       |

Output is fully deterministic: models are ordered topologically by `ForeignKey`
dependencies (tie-broken alphabetically), records are sorted by primary key, and
field keys are sorted alphabetically.

### loaddata

Load one or more Django-style JSON fixture files into the database inside an
`atomic()` transaction, automatically ordering models and self-referential
records so `ForeignKey` targets exist before dependents are saved.

```bash
# Load a single fixture
deno run -A --unstable-kv manage.ts loaddata fixtures/initial.json --settings ./project/settings.ts

# Load multiple fixture files in one atomic transaction
deno run -A --unstable-kv manage.ts loaddata fixtures/authors.json fixtures/posts.json --settings ./project/settings.ts

# Filter by app or ignore fields removed from a model
deno run -A --unstable-kv manage.ts loaddata fixtures/all.json --app blog --ignorenonexistent --settings ./project/settings.ts
```

| Option                    | Type       | Default   | Description                                                 |
| ------------------------- | ---------- | --------- | ----------------------------------------------------------- |
| `<fixture.json ...>`      | positional | required  | One or more JSON fixture file paths to load                 |
| `--settings, -s`          | `string`   | -         | Settings module path                                        |
| `--database`              | `string`   | `default` | Named database backend from `DATABASES`                     |
| `--app`                   | `string`   | -         | Load only records belonging to the specified app label      |
| `--exclude, -e`           | `array`    | -         | Skip records matching app or `app.Model` label(s)           |
| `--ignorenonexistent, -i` | `boolean`  | `false`   | Ignore fixture fields that do not exist on the target model |

Existing primary keys are updated in place (upsert semantics), and natural
foreign keys emitted by `dumpdata --natural-foreign` are resolved automatically
via the target model's `objects.getByNaturalKey()` (or `naturalKey()` lookup).

### makemigrations

Detect model schema changes against existing migrations and generate
**immediately runnable, self-contained TypeScript migration files** with frozen
snapshot models — just like Django's `makemigrations`.

```bash
# Detect model changes and generate a runnable migration for an app
deno run -A --unstable-kv manage.ts makemigrations blog

# Specify a custom migration name suffix
deno run -A --unstable-kv manage.ts makemigrations blog --name add_slug_index

# Create a clean empty migration skeleton for manual data or SQL migrations
deno run -A --unstable-kv manage.ts makemigrations blog --empty

# Check for unmigrated model changes (useful in CI)
deno run -A --unstable-kv manage.ts makemigrations --check

# Print the generated migration TypeScript without writing to disk
deno run -A --unstable-kv manage.ts makemigrations blog --dry-run
```

| Option             | Type       | Default      | Description                                                    |
| ------------------ | ---------- | ------------ | -------------------------------------------------------------- |
| `[app]`            | positional | -            | App label to generate a migration for (optional for `--check`) |
| `--name, -n`       | `string`   | (inferred)   | Custom migration name suffix (e.g. `add_email`)                |
| `--empty`          | `boolean`  | `false`      | Generate an empty migration skeleton for manual operations     |
| `--check`          | `boolean`  | `false`      | Exit non-zero if unmigrated model changes exist                |
| `--dry-run`        | `boolean`  | `false`      | Print the generated migration without writing files            |
| `--migrations-dir` | `string`   | `Deno.cwd()` | Root directory containing app migration folders                |

Generated migrations automatically emit:

- Only the exact `@alexi/core/db` imports actually used (zero unused imports)
- Frozen snapshot `Model` subclasses with `static override meta` (`dbTable`,
  `ordering`, `uniqueTogether`, `indexes`) and target models for `ForeignKey`
  relations
- Topologically ordered executable `forwards(schema: MigrationSchemaEditor)`
  operations (`createModel`, `deprecateModel`, `addField`, `deprecateField`,
  `alterField`, `createIndex`, `dropIndex`)
- Automatic rollback via `MigrationExecutor` auto-reversal (`backwards()` is
  omitted by default)

See the [Database Migrations Guide](../db/migrations.md) for the full
`makemigrations` → `migrate` → `migrate <app> zero` → `migrate --test` workflow.

---

## Creating Custom Commands

### Basic Structure

Create a command by extending `BaseCommand`:

```ts
// src/myapp/commands/mycommand.ts
import { BaseCommand, failure, success } from "@alexi/core/management";
import type {
  CommandOptions,
  CommandResult,
  IArgumentParser,
} from "@alexi/core/management";

export class MyCommand extends BaseCommand {
  // Required: command name (what users type)
  readonly name = "mycommand";

  // Required: short help text
  readonly help = "Do something useful";

  // Optional: longer description
  override readonly description = "This command does something useful. " +
    "It supports various options for customization.";

  // Optional: usage examples
  override readonly examples = [
    "manage.ts mycommand                  - Run with defaults",
    "manage.ts mycommand --verbose        - Run with verbose output",
    "manage.ts mycommand --count 5        - Process 5 items",
  ];

  // Configure command arguments
  override addArguments(parser: IArgumentParser): void {
    parser.addArgument("--verbose", {
      type: "boolean",
      default: false,
      alias: "-v",
      help: "Enable verbose output",
    });

    parser.addArgument("--count", {
      type: "number",
      default: 10,
      alias: "-c",
      help: "Number of items to process",
    });

    parser.addArgument("name", {
      required: true,
      help: "Name to process",
    });
  }

  // Execute the command
  async handle(options: CommandOptions): Promise<CommandResult> {
    const verbose = options.args.verbose as boolean;
    const count = options.args.count as number;
    const name = options.args._[0] as string; // Positional argument

    if (verbose) {
      this.info(`Processing ${count} items for ${name}...`);
    }

    try {
      // Do the work
      for (let i = 0; i < count; i++) {
        // ... process items
        if (verbose) {
          this.debug(`Processed item ${i + 1}`, options.debug);
        }
      }

      this.success(`Processed ${count} items!`);
      return success();
    } catch (error) {
      this.error(`Failed: ${error.message}`);
      return failure(error.message);
    }
  }
}
```

### Argument Types

| Type      | Description       | Example                 |
| --------- | ----------------- | ----------------------- |
| `string`  | Text value        | `--name "John"`         |
| `number`  | Numeric value     | `--port 8000`           |
| `boolean` | Flag (true/false) | `--verbose`             |
| `array`   | Multiple values   | `--tags foo --tags bar` |

### Argument Configuration

```ts
parser.addArgument("--option", {
  type: "string", // Argument type
  default: "value", // Default value
  required: false, // Is it required?
  alias: "-o", // Short alias
  help: "Description", // Help text
  choices: ["a", "b"], // Valid values (optional)
});
```

### Positional Arguments

```ts
parser.addArgument("filename", {
  required: true,
  help: "File to process",
});

// Access in handle():
const filename = options.args._[0] as string;
```

### Output Methods

The `BaseCommand` class provides helper methods for output:

```ts
// Success message (green ✓)
this.success("Operation completed");

// Error message (red ✗)
this.error("Something went wrong");

// Warning message (yellow ⚠)
this.warn("This might cause issues");

// Info message (blue ℹ)
this.info("Processing started");

// Debug message (only if debug mode)
this.debug("Variable value: ...", options.debug);

// Raw output
this.stdout.log("Plain text");
this.stderr.error("Error text");
```

### Return Values

Commands must return a `CommandResult`:

```ts
import { failure, success } from "@alexi/core/management";

// Success
return success();
return success("Operation completed");
return { exitCode: 0 };

// Failure
return failure("Error message");
return failure("Error message", 2); // Custom exit code
return { exitCode: 1, message: "Error" };
```

---

## Registering Commands

### In an App Module

Commands are auto-discovered from the `commands/mod.ts` file in each app:

```ts
// src/myapp/commands/mod.ts
export { MyCommand } from "./mycommand.ts";
export { AnotherCommand } from "./another.ts";
```

The app must export these from its main module:

```ts
// src/myapp/mod.ts
import type { AppConfig } from "@alexi/core/apps";

export const MyappConfig: AppConfig = {
  name: "myapp",
  verboseName: "My Application",
  appPath: new URL("./", import.meta.url).href,
};

export * from "./commands/mod.ts";
```

### Manual Registration

You can also register commands manually in `manage.ts`:

```ts
// manage.ts
import { getCliApplication } from "@alexi/core/management";
import { MyCommand } from "./src/myapp/commands/mycommand.ts";

const cli = await getCliApplication({
  commands: [MyCommand],
  programName: "myapp",
});

await cli.execute(Deno.args);
```

---

## `getCliApplication()`

`getCliApplication()` is the recommended entry point for building a CLI:

```ts
import {
  alexiManagementCommands,
  getCliApplication,
} from "@alexi/core/management";

// Basic usage for a custom CLI
const cli = await getCliApplication({ programName: "myapp" });
await cli.execute(Deno.args);

// Alexi/Django-style manage.ts behavior via explicit commands
const manage = await getCliApplication({
  programName: "manage.ts",
  title: "Alexi Management Commands",
  commands: alexiManagementCommands,
});
await manage.execute(Deno.args);

// With options
const configured = await getCliApplication({
  debug: true,
  projectRoot: "./myproject",
  commands: [MyCommand, AnotherCommand],
  programName: "myapp",
});

await configured.execute(Deno.args);
```

### Configuration

| Option        | Type                   | Description                       |
| ------------- | ---------------------- | --------------------------------- |
| `debug`       | `boolean`              | Enable debug mode                 |
| `projectRoot` | `string`               | Project root directory            |
| `commands`    | `CommandConstructor[]` | Commands to register              |
| `programName` | `string`               | Program name shown in usage/help  |
| `title`       | `string`               | Help title shown in general help  |
| `usage`       | `string \| string[]`   | Override help usage text          |
| `version`     | `string`               | Version text shown by `--version` |

## `ManagementUtility`

`ManagementUtility` remains available as the lower-level CLI runner used by
`getCliApplication()`.

### Methods

```ts
// Register a single command
cli.registerCommand(MyCommand);

// Register multiple commands
cli.registerCommands([MyCommand, AnotherCommand]);

// Execute with arguments
await cli.execute(["runserver", "--port", "3000"]);

// Get the command registry
const registry = cli.getRegistry();

// Check debug mode
const isDebug = cli.isDebug();

// Get project root
const root = cli.getProjectRoot();
```

---

## Example: Database Seed Command

A practical example of a custom command that seeds the database:

```ts
// src/myapp/commands/seed.ts
import { BaseCommand, failure, success } from "@alexi/core/management";
import type {
  CommandOptions,
  CommandResult,
  IArgumentParser,
} from "@alexi/core/management";
import { setup } from "@alexi/core";
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";
import { TaskModel, UserModel } from "../models.ts";

export class SeedCommand extends BaseCommand {
  readonly name = "seed";
  readonly help = "Seed the database with sample data";

  override readonly description =
    "Creates sample users and tasks for development and testing.";

  override readonly examples = [
    "manage.ts seed                    - Seed with default count",
    "manage.ts seed --users 10         - Create 10 users",
    "manage.ts seed --tasks 50         - Create 50 tasks",
    "manage.ts seed --clear            - Clear existing data first",
  ];

  override addArguments(parser: IArgumentParser): void {
    parser.addArgument("--users", {
      type: "number",
      default: 5,
      help: "Number of users to create",
    });

    parser.addArgument("--tasks", {
      type: "number",
      default: 20,
      help: "Number of tasks to create",
    });

    parser.addArgument("--clear", {
      type: "boolean",
      default: false,
      help: "Clear existing data before seeding",
    });
  }

  async handle(options: CommandOptions): Promise<CommandResult> {
    const userCount = options.args.users as number;
    const taskCount = options.args.tasks as number;
    const clear = options.args.clear as boolean;

    try {
      // Initialize database
      await setup({
        DATABASES: {
          default: new DenoKVBackend({ name: "myapp" }),
        },
      });

      // Clear existing data if requested
      if (clear) {
        this.info("Clearing existing data...");
        await UserModel.objects.all().delete();
        await TaskModel.objects.all().delete();
        this.success("Existing data cleared");
      }

      // Create users
      this.info(`Creating ${userCount} users...`);
      const users = [];

      for (let i = 1; i <= userCount; i++) {
        const user = await UserModel.objects.create({
          username: `user${i}`,
          email: `user${i}@example.com`,
          isActive: true,
        });
        users.push(user);
        this.debug(`Created user: ${user.username.get()}`, options.debug);
      }

      this.success(`Created ${userCount} users`);

      // Create tasks
      this.info(`Creating ${taskCount} tasks...`);

      for (let i = 1; i <= taskCount; i++) {
        const user = users[Math.floor(Math.random() * users.length)];
        await TaskModel.objects.create({
          title: `Task ${i}`,
          description: `Description for task ${i}`,
          status: Math.random() > 0.5 ? "open" : "closed",
          assigneeId: user.id.get(),
        });
      }

      this.success(`Created ${taskCount} tasks`);

      // Summary
      this.stdout.log("");
      this.stdout.log("┌─────────────────────────────────────┐");
      this.stdout.log("│         Seeding Complete!           │");
      this.stdout.log("└─────────────────────────────────────┘");
      this.stdout.log(`  Users:  ${userCount}`);
      this.stdout.log(`  Tasks:  ${taskCount}`);
      this.stdout.log("");

      return success();
    } catch (error) {
      this.error(`Seeding failed: ${error.message}`);
      return failure(error.message);
    }
  }
}
```

---

## Testing Commands

Commands can be tested by mocking the console output:

```ts
import { assertEquals } from "jsr:@std/assert@1";
import { MyCommand } from "./mycommand.ts";

Deno.test("MyCommand: runs successfully", async () => {
  const command = new MyCommand();

  // Mock console
  const logs: string[] = [];
  const mockConsole = {
    log: (...args: unknown[]) => logs.push(args.join(" ")),
    error: (...args: unknown[]) => logs.push(`ERROR: ${args.join(" ")}`),
    warn: (...args: unknown[]) => logs.push(`WARN: ${args.join(" ")}`),
    info: (...args: unknown[]) => logs.push(`INFO: ${args.join(" ")}`),
  };

  command.setConsole(mockConsole);

  // Run command
  const result = await command.run(["--count", "5", "testname"]);

  // Assertions
  assertEquals(result.exitCode, 0);
  assert(logs.some((l) => l.includes("Processed 5 items")));
});
```

---

## API Reference

### Types

```ts
/**
 * Options passed to command handle method
 */
interface CommandOptions {
  args: ParsedArguments; // Parsed arguments
  rawArgs: string[]; // Raw CLI arguments
  debug: boolean; // Debug mode flag
}

/**
 * Command execution result
 */
interface CommandResult {
  exitCode: number; // 0 = success
  message?: string; // Optional message
}

/**
 * Argument configuration
 */
interface ArgumentConfig {
  type?: "string" | "number" | "boolean" | "array";
  default?: unknown;
  required?: boolean;
  help?: string;
  alias?: string;
  choices?: readonly (string | number)[];
}
```

### BaseCommand

```ts
abstract class BaseCommand {
  // Required overrides
  abstract readonly name: string;
  abstract readonly help: string;
  abstract handle(options: CommandOptions): Promise<CommandResult>;

  // Optional overrides
  description?: string;
  examples?: string[];
  addArguments(parser: IArgumentParser): void;

  // Output helpers
  protected success(message: string): void;
  protected error(message: string): void;
  protected warn(message: string): void;
  protected info(message: string): void;
  protected debug(message: string, isDebug: boolean): void;

  // Console access
  protected stdout: IConsole;
  protected stderr: IConsole;
  setConsole(stdout: IConsole, stderr?: IConsole): void;

  // Execution
  run(args: string[], debug?: boolean): Promise<CommandResult>;
  printHelp(parser?: IArgumentParser): void;
}
```

### Helper Functions

```ts
// Create success result
function success(message?: string): CommandResult;

// Create failure result
function failure(message?: string, exitCode?: number): CommandResult;
```
