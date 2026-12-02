# Models and ORM

Alexi's ORM in `@alexi/core/db` provides a Django-aligned interface for defining
models, relationships, queries, expressions, and transactions across multiple
database backends.

## Defining Models

Models are TypeScript classes that extend `Model` and declare typed `Field<T>`
instances as class properties:

```typescript
import {
  AutoField,
  BooleanField,
  CharField,
  DateTimeField,
  IntegerField,
  Manager,
  Model,
  TextField,
} from "@alexi/core/db";

export class TodoModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  description = new TextField({ blank: true });
  completed = new BooleanField({ default: false });
  priority = new IntegerField({ default: 0 });
  createdAt = new DateTimeField({ autoNowAdd: true });
  updatedAt = new DateTimeField({ autoNow: true });

  static objects = new Manager(TodoModel);

  static override meta = {
    dbTable: "todos",
    ordering: ["-createdAt"],
  };
}
```

## Field Types

### `AutoField`

Auto-incrementing integer primary key:

```typescript
id = new AutoField({ primaryKey: true });
```

### `CharField`

Fixed-length string field:

```typescript
title = new CharField({ maxLength: 200 });
name = new CharField({ maxLength: 100, blank: true });
code = new CharField({ maxLength: 10, unique: true });
```

Options:

- `maxLength` (required) — Maximum string length
- `blank` — Allow empty strings (default: `false`)
- `unique` — Enforce uniqueness (default: `false`)

### `TextField`

Variable-length text field (no max length):

```typescript
description = new TextField();
content = new TextField({ blank: true });
```

### `IntegerField`, `FloatField`, `DecimalField`

Numeric fields:

```typescript
count = new IntegerField();
priority = new IntegerField({ default: 0 });
age = new IntegerField({ null: true });
price = new FloatField({ default: 0.0 });
amount = new DecimalField({ maxDigits: 10, decimalPlaces: 2 });
```

### `BooleanField`

Boolean values:

```typescript
isActive = new BooleanField({ default: true });
completed = new BooleanField({ default: false });
```

### `DateTimeField` & `DateField`

Date and timestamp values:

```typescript
createdAt = new DateTimeField({ autoNowAdd: true });
updatedAt = new DateTimeField({ autoNow: true });
publishedAt = new DateTimeField({ null: true });
birthDate = new DateField({ null: true });
```

- `autoNowAdd` — Set to current time on creation
- `autoNow` — Update to current time on every save
- `null` — Allow null values

### `UUIDField`, `JSONField`, `BinaryField`

```typescript
externalId = new UUIDField({ unique: true });
metadata = new JSONField({ default: {} });
rawBytes = new BinaryField({ null: true });
```

### `FileField` & `ImageField` (Auto-Upload)

`FileField` stores the storage-relative path of an uploaded file and integrates
directly with `@alexi/core/storage` (`STORAGES.default` or a custom alias via
`storage`). Passing a `File` or `Blob` directly to `.set()` automatically
uploads the file when `await instance.save()` runs:

```typescript
import {
  AutoField,
  CharField,
  FileField,
  ImageField,
  Manager,
  Model,
} from "@alexi/core/db";
import { getStorage } from "@alexi/core/storage";

export class DocumentModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 255 });
  file = new FileField({
    uploadTo: "documents/",
    maxSize: 10 * 1024 * 1024, // 10 MB
    allowedExtensions: [".pdf", ".docx"],
  });
  thumbnail = new ImageField({
    uploadTo: "thumbnails/",
    maxSize: 5 * 1024 * 1024,
    null: true,
    blank: true,
  });

  static objects = new Manager(DocumentModel);
  static override meta = { dbTable: "documents" };
}

// Auto-upload on save(): pass a File or Blob directly to .set()
const doc = new DocumentModel();
doc.name.set("Quarterly Report");
doc.file.set(uploadedFile); // File or Blob
await doc.save(); // Validates & saves to STORAGES.default, stores path string

// Retrieve the public URL
const url = await getStorage().url(doc.file.get()!);
```

Options:

- `uploadTo` — Upload directory string (e.g. `"documents/"`) or callback
  `(instance, filename) => \`users/${instance.id}/${filename}\``
- `storage` — Optional `Storage` instance, storage alias string (e.g.
  `"archives"`), or factory `() => Storage` (defaults to `STORAGES.default`)
- `maxSize` — Maximum file size in bytes
- `allowedExtensions` — Allowed file extensions (e.g. `[".pdf", ".docx"]`)
- `allowedMimeTypes` — Allowed MIME types (e.g. `["application/pdf"]`)

`ImageField` extends `FileField` with image extensions and MIME types
pre-configured (`jpg`, `jpeg`, `png`, `gif`, `webp`, `svg`).

### Relations: `ForeignKey`, `OneToOneField`, `ManyToManyField` & `OnDelete`

Declare relationships with `ForeignKey`, `OneToOneField`, and `ManyToManyField`
using the `OnDelete` enum:

```typescript
import {
  AutoField,
  CharField,
  ForeignKey,
  Manager,
  ManyToManyField,
  Model,
  OnDelete,
  OneToOneField,
} from "@alexi/core/db";

export class ProjectModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(ProjectModel);
  static override meta = { dbTable: "projects" };
}

export class TagModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 50, unique: true });

  static objects = new Manager(TagModel);
  static override meta = { dbTable: "tags" };
}

export class TaskModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  project = new ForeignKey(ProjectModel, {
    onDelete: OnDelete.CASCADE,
    relatedName: "tasks",
  });
  tags = new ManyToManyField(TagModel, { relatedName: "tasks" });

  static objects = new Manager(TaskModel);
  static override meta = { dbTable: "tasks" };
}
```

#### `OnDelete` Behaviors

`OnDelete` is actively enforced across all backends (SQL and DenoKV/IndexedDB):

| Option                 | Behavior when referenced parent is deleted                        |
| ---------------------- | ----------------------------------------------------------------- |
| `OnDelete.CASCADE`     | Delete referencing child rows                                     |
| `OnDelete.PROTECT`     | Throw `ProtectedError` if any referencing child rows exist        |
| `OnDelete.SET_NULL`    | Set foreign key column to `null` (requires `null: true`)          |
| `OnDelete.SET_DEFAULT` | Set foreign key column to its `default` value                     |
| `OnDelete.DO_NOTHING`  | Leave child rows untouched (let the database enforce constraints) |

## Model `meta` Options (`static override meta`)

Configure table naming, default ordering, composite uniqueness, indexes, and
abstract inheritance with `static override meta`:

```typescript
export class ArticleModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  slug = new CharField({ maxLength: 200 });
  authorId = new IntegerField();
  createdAt = new DateTimeField({ autoNowAdd: true });

  static objects = new Manager(ArticleModel);

  static override meta = {
    dbTable: "articles",
    ordering: ["-createdAt"],
    uniqueTogether: [["authorId", "slug"]],
    indexes: [
      { fields: ["slug"], unique: true },
      { fields: ["authorId", "-createdAt"] },
    ],
  };
}
```

Supported `ModelMeta` options:

- `dbTable` — Explicit database table name
- `ordering` — Default `orderBy` applied automatically to queries (unless
  overridden with `.orderBy()`)
- `uniqueTogether` — Composite uniqueness constraints enforced on save and in
  database schemas
- `indexes` — Index definitions
  (`{ fields: string[], unique?: boolean, name?: string }`)
- `abstract` — When `true`, marks an abstract base model (no table created)
- `verboseName` / `verboseNamePlural` — Human-readable names used by Admin

## QuerySet API

### Retrieving Objects

```typescript
// All objects
const todos = await TodoModel.objects.all().fetch();

// Filter (AND)
const urgent = await TodoModel.objects
  .filter({ completed: false, priority__gte: 5 })
  .fetch();

// Exclude
const incomplete = await TodoModel.objects
  .exclude({ completed: true })
  .fetch();

// Single object (throws DoesNotExist or MultipleObjectsReturned)
const todo = await TodoModel.objects.get({ id: 1 });

// First / last
const newest = await TodoModel.objects.orderBy("-createdAt").first();
const oldest = await TodoModel.objects.orderBy("-createdAt").last();
```

### Compound Queries with `Q` Expressions

Combine `AND`, `OR`, and `NOT` conditions using `Q`:

```typescript
import { Q } from "@alexi/core/db";

const matches = await TodoModel.objects
  .filter(
    new Q({ title__icontains: "urgent" })
      .or(new Q({ priority__gte: 8 }))
      .and(new Q({ completed: false })),
  )
  .fetch();
```

### Field-to-Field Queries & Atomic Updates with `F()`

Reference model field values directly in filters and `.update()` calls using
`F()` (compiled to SQL expressions on Postgres/SQLite and evaluated per-record
on DenoKV/IndexedDB):

```typescript
import { F } from "@alexi/core/db";

// Compare two fields
const popular = await ArticleModel.objects
  .filter({ views__gt: F("likes").mul(10) })
  .fetch();

// Atomic in-place increment (avoids read-modify-write race conditions)
await ArticleModel.objects
  .filter({ id: 42 })
  .update({ views: F("views").add(1) });
```

Supported arithmetic methods on `F`: `.add()`, `.sub()`, `.mul()`, `.div()`,
`.mod()`.

### Lookup Expressions

| Lookup             | Description               | Example                                 |
| ------------------ | ------------------------- | --------------------------------------- |
| `exact`            | Exact match (default)     | `{ id: 1 }` or `{ id__exact: 1 }`       |
| `iexact`           | Case-insensitive exact    | `{ title__iexact: "hello" }`            |
| `contains`         | Contains substring        | `{ title__contains: "test" }`           |
| `icontains`        | Case-insensitive contains | `{ title__icontains: "test" }`          |
| `startswith`       | Starts with               | `{ title__startswith: "Hello" }`        |
| `istartswith`      | Case-insensitive starts   | `{ title__istartswith: "hello" }`       |
| `endswith`         | Ends with                 | `{ title__endswith: "world" }`          |
| `iendswith`        | Case-insensitive ends     | `{ title__iendswith: "world" }`         |
| `gt` / `gte`       | Greater than / or equal   | `{ priority__gte: 5 }`                  |
| `lt` / `lte`       | Less than / or equal      | `{ priority__lte: 5 }`                  |
| `in`               | In list                   | `{ status__in: ["active", "pending"] }` |
| `isnull`           | Is null                   | `{ deletedAt__isnull: true }`           |
| `range`            | Within range              | `{ priority__range: [1, 5] }`           |
| `regex` / `iregex` | Regular expression        | `{ slug__iregex: "^alexi-" }`           |

### Ordering, Limiting, Counting & Aggregations

```typescript
import { Avg, Count, Max, Min, Sum } from "@alexi/core/db";

const top10 = await TodoModel.objects
  .orderBy("-priority", "title")
  .limit(10)
  .offset(0)
  .fetch();

const count = await TodoModel.objects.filter({ completed: true }).count();
const exists = await TodoModel.objects.filter({ title: "Important" }).exists();

const stats = await TodoModel.objects.aggregate({
  total: Count("id"),
  avgPriority: Avg("priority"),
  maxPriority: Max("priority"),
});
```

### Eager Loading (`selectRelated` & `prefetchRelated`)

Avoid N+1 queries by eager-loading forward relations with `selectRelated()` and
reverse / many-to-many relations with `prefetchRelated()`:

```typescript
// Forward ForeignKey / OneToOneField
const tasks = await TaskModel.objects
  .selectRelated("project")
  .fetch();

for (const task of tasks.array()) {
  console.log(task.project.get()?.name.get());
}

// Reverse ForeignKey / ManyToManyField
const projects = await ProjectModel.objects
  .prefetchRelated("tasks")
  .fetch();
```

## Transactions: `atomic()` & `onCommit()`

Run multiple ORM writes inside a context-bound database transaction using
`atomic()` (with nested savepoint support on SQL backends) and schedule side
effects after commit with `onCommit()`:

```typescript
import { atomic, onCommit } from "@alexi/core/db";

await atomic(async () => {
  const project = await ProjectModel.objects.create({ name: "v0.60 Launch" });
  await TaskModel.objects.create({
    title: "Publish release notes",
    project: project.id.get(),
  });

  // Runs only if the outermost transaction commits successfully
  onCommit(async () => {
    await notifyTeam(project.id.get());
  });
});
```

If any error is thrown inside the `atomic()` callback, the transaction (or inner
savepoint) rolls back and queued `onCommit()` callbacks are discarded. Pass
`{ using: "replica" }` to target a named database backend.

## Creating, Updating & Deleting Objects

```typescript
// Create in one step
const todo = await TodoModel.objects.create({
  title: "Learn Alexi",
  completed: false,
});

// Manual creation
const next = new TodoModel();
next.title.set("Ship v0.60");
next.completed.set(false);
await next.save();

// Update single instance
todo.completed.set(true);
await todo.save();

// Bulk update
await TodoModel.objects
  .filter({ completed: false })
  .update({ priority: 0 });

// Delete single instance or queryset
await todo.delete();
await TodoModel.objects.filter({ completed: true }).delete();
```

## Multiple Backends

Configure pre-constructed backend instances with `setup()` from `@alexi/core`
(or export `DATABASES` in `project/settings.ts`):

```typescript
import { setup } from "@alexi/core";
import { SQLiteBackend } from "@alexi/db-sqlite";
import { IndexedDBBackend } from "@alexi/core/db/backends/indexeddb";
import { RestBackend } from "@alexi/core/db/backends/rest";

await setup({
  DATABASES: {
    default: new SQLiteBackend({ path: "./data/app.db" }),
    cache: new IndexedDBBackend({ name: "app-cache" }),
    api: new RestBackend({ apiUrl: "https://api.example.com" }),
  },
});

// Query a specific backend alias
const cached = await TodoModel.objects.using("cache").all().fetch();
const remote = await TodoModel.objects.using("api").filter({ completed: true })
  .fetch();

// Sync between backends
await remote.using("cache").save();
```

## Iterating Results & Empty QuerySets

```typescript
// Array access
const qs = await TodoModel.objects.all().fetch();
for (const todo of qs.array()) {
  console.log(todo.title.get());
}

// Async iteration
for await (const todo of TodoModel.objects.all()) {
  console.log(todo.title.get());
}

// Empty QuerySet
function getTodosForUser(userId: number | null) {
  if (!userId) return TodoModel.objects.none();
  return TodoModel.objects.filter({ userId });
}
```
