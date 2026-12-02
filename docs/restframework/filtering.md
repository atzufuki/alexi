# Filtering

Alexi REST Framework provides Django REST Framework-style filter backends for
filtering, ordering, and multi-field searching of querysets via URL query
parameters.

## Overview

Filter backends allow clients to filter API results using URL query parameters:

```
GET /api/todos/?completed=true
GET /api/todos/?priority__gte=5
GET /api/todos/?ordering=-createdAt
GET /api/todos/?search=important
```

## Quick Start

Enable filtering on a ViewSet (or `GenericAPIView`):

```typescript
import {
  ModelViewSet,
  OrderingFilter,
  QueryParamFilterBackend,
  SearchFilter,
} from "@alexi/restframework";

export class TodoViewSet extends ModelViewSet {
  override model = TodoModel;
  override serializerClass = TodoSerializer;

  // Enable filter backends
  override filterBackends = [
    new QueryParamFilterBackend(),
    new OrderingFilter(),
    new SearchFilter(),
  ];

  // Configure allowed fields
  override filtersetFields = ["id", "completed", "priority"];
  override orderingFields = ["createdAt", "title", "priority"];
  override searchFields = ["title", "description"];
  override ordering = ["-createdAt"]; // default ordering
}
```

## `QueryParamFilterBackend`

Filters results based on query parameters matching model fields.

### Configuration

```typescript
export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;

  override filterBackends = [new QueryParamFilterBackend()];
  override filtersetFields = ["id", "status", "authorId", "categoryId"];
}
```

### Basic Filtering

```
GET /api/articles/?status=published
GET /api/articles/?authorId=5
GET /api/articles/?status=published&authorId=5
```

### Lookup Expressions

Use double underscores for advanced lookups:

| Lookup        | Example                     | Description                  |
| ------------- | --------------------------- | ---------------------------- |
| `exact`       | `?id=5`                     | Exact match (default)        |
| `iexact`      | `?title__iexact=hello`      | Case-insensitive exact match |
| `contains`    | `?title__contains=guide`    | Contains substring           |
| `icontains`   | `?title__icontains=guide`   | Case-insensitive contains    |
| `startswith`  | `?title__startswith=How`    | Starts with                  |
| `istartswith` | `?title__istartswith=how`   | Case-insensitive starts with |
| `endswith`    | `?title__endswith=Guide`    | Ends with                    |
| `iendswith`   | `?title__iendswith=guide`   | Case-insensitive ends with   |
| `gt`          | `?priority__gt=5`           | Greater than                 |
| `gte`         | `?priority__gte=5`          | Greater than or equal        |
| `lt`          | `?priority__lt=5`           | Less than                    |
| `lte`         | `?priority__lte=5`          | Less than or equal           |
| `in`          | `?status__in=draft,pending` | In list (comma-separated)    |
| `isnull`      | `?deletedAt__isnull=true`   | Is null                      |
| `range`       | `?priority__range=1,5`      | Within range                 |

### Type Coercion

Query parameter values are automatically converted to appropriate types:

| String Value | Converted To       |
| ------------ | ------------------ |
| `"true"`     | `true`             |
| `"false"`    | `false`            |
| `"null"`     | `null`             |
| `"123"`      | `123` (number)     |
| `"3.14"`     | `3.14` (number)    |
| `"hello"`    | `"hello"` (string) |

### Security

**Important:** Only fields listed in `filtersetFields` can be filtered. This
prevents clients from filtering on sensitive or internal fields.

```typescript
// Only these fields can be filtered
override filtersetFields = ["id", "status", "categoryId"];

// This will be ignored:
// GET /api/articles/?internalScore=100
```

## `OrderingFilter`

Allows clients to order results via the `ordering` query parameter.

### Configuration

```typescript
export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;

  override filterBackends = [new OrderingFilter()];
  override orderingFields = ["createdAt", "title", "viewCount"];
  override ordering = ["-createdAt"]; // default ordering
}
```

### Usage

```
GET /api/articles/?ordering=title             # Ascending by title
GET /api/articles/?ordering=-createdAt        # Descending by createdAt
GET /api/articles/?ordering=-viewCount,title  # Multiple fields
```

### Default Ordering

Use the `ordering` property to set default ordering when no `ordering` parameter
is provided:

```typescript
override ordering = ["-createdAt"]; // newest first
override ordering = ["title"]; // alphabetical
override ordering = ["-priority", "title"]; // by priority, then title
```

### Allowed Fields

If `orderingFields` is set, only those fields can be used for ordering. If not
set, all fields are allowed.

```typescript
// Only allow ordering by these fields
override orderingFields = ["createdAt", "title"];

// This will be ignored:
// GET /api/articles/?ordering=secretScore
```

## `SearchFilter`

Provides multi-field text search across all configured `searchFields` using
compound `Q` expression trees (`Q.or()` across fields, `Q.and()` across multiple
space- or comma-separated search terms).

### Configuration

```typescript
export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;

  override filterBackends = [new SearchFilter()];
  override searchFields = ["title", "body", "^slug", "=code"];
}
```

### Lookup Prefixes

Mirrors DRF's `SearchFilter.lookup_prefixes`:

| Prefix   | Lookup        | Description                  |
| -------- | ------------- | ---------------------------- |
| _(none)_ | `icontains`   | Case-insensitive contains    |
| `^field` | `istartswith` | Case-insensitive starts with |
| `=field` | `iexact`      | Case-insensitive exact match |
| `$field` | `iregex`      | Case-insensitive regex       |
| `@field` | `icontains`   | Case-insensitive contains    |

### Usage

```
GET /api/articles/?search=typescript
GET /api/articles/?search=getting%20started
```

Multiple terms (`"getting started"`) are ANDed together while each term is ORed
across every field in `searchFields`.

## Combining Filter Backends

Multiple filter backends can be combined:

```typescript
export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;

  override filterBackends = [
    new QueryParamFilterBackend(),
    new OrderingFilter(),
    new SearchFilter(),
  ];

  override filtersetFields = ["status", "categoryId", "authorId"];
  override orderingFields = ["createdAt", "title", "viewCount"];
  override searchFields = ["title", "body"];
  override ordering = ["-createdAt"];
}
```

Now you can combine all features:

```
GET /api/articles/?status=published&ordering=-viewCount&search=typescript
```

## Reserved Parameters

The following query parameters are reserved and not used for filtering:

- `limit` — Pagination limit
- `offset` — Pagination offset
- `page` — Page number
- `page_size` — Page size
- `ordering` — Used by `OrderingFilter`
- `search` — Used by `SearchFilter`
- `format` — Response format

## Custom Filter Backend

Create a custom filter backend by implementing the `FilterBackend` interface:

```typescript
import type {
  FilterableViewSet,
  FilterBackend,
  ViewSetContext,
} from "@alexi/restframework";
import type { Model, QuerySet } from "@alexi/core/db";

export class MyCustomFilter implements FilterBackend {
  filterQueryset<T extends Model>(
    queryset: QuerySet<T>,
    context: ViewSetContext,
    _viewset: FilterableViewSet,
  ): QuerySet<T> {
    const url = new URL(context.request.url);
    const myParam = url.searchParams.get("my_param");

    if (myParam) {
      return queryset.filter({ someField: myParam });
    }

    return queryset;
  }
}

// Use it
export class MyViewSet extends ModelViewSet {
  override filterBackends = [new MyCustomFilter()];
}
```

## Full Example

```typescript
import {
  ModelSerializer,
  ModelViewSet,
  OrderingFilter,
  QueryParamFilterBackend,
  SearchFilter,
} from "@alexi/restframework";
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

// Model
export class TaskModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  description = new TextField({ blank: true });
  completed = new BooleanField({ default: false });
  priority = new IntegerField({ default: 0 });
  createdAt = new DateTimeField({ autoNowAdd: true });

  static objects = new Manager(TaskModel);
  static override meta = { dbTable: "tasks" };
}

// Serializer
export class TaskSerializer extends ModelSerializer {
  static override Meta = {
    model: TaskModel,
    fields: [
      "id",
      "title",
      "description",
      "completed",
      "priority",
      "createdAt",
    ],
    readOnlyFields: ["id", "createdAt"],
  };
}

// ViewSet with full filtering
export class TaskViewSet extends ModelViewSet {
  override model = TaskModel;
  override serializerClass = TaskSerializer;

  // Enable all filter backends
  override filterBackends = [
    new QueryParamFilterBackend(),
    new OrderingFilter(),
    new SearchFilter(),
  ];

  // Field configurations
  override filtersetFields = ["id", "completed", "priority"];
  override orderingFields = ["createdAt", "title", "priority"];
  override searchFields = ["title", "description"];
  override ordering = ["-createdAt"];
}

// Example API calls:
// GET /api/tasks/                                    # All tasks, newest first
// GET /api/tasks/?completed=false                    # Incomplete tasks
// GET /api/tasks/?priority__gte=5                    # High priority
// GET /api/tasks/?completed=false&priority__gte=5    # High priority incomplete
// GET /api/tasks/?ordering=priority                  # Order by priority
// GET /api/tasks/?ordering=-priority,title           # Order by priority desc, then title
// GET /api/tasks/?search=important                   # Search in title/description
// GET /api/tasks/?completed=false&ordering=-priority&search=urgent  # Combined
```
