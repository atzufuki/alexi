# Alexi

A **Django-aligned full-stack framework for Deno**, written in TypeScript.

Alexi brings Django's batteries-included architecture to the Deno ecosystem: one
pure-TypeScript core package (`@alexi/core`) covering ORM, migrations,
class-based views, Django Template Language (DTL), forms, auth, admin, mail,
storage, staticfiles, URLs, middleware, and management commands — plus opt-in
packages for REST APIs, PostgreSQL/SQLite drivers, bundling, desktop (WebUI),
and mobile (Capacitor).

## Quick Start

Create a new full-stack project in seconds:

```bash
deno run -A jsr:@alexi/create my-project
cd my-project
deno task dev
```

This scaffolds a full-stack Posts application with:

- **Server** — SSR + REST API on `http://localhost:8000`
- **Service Worker** — shared DTL templates rendered in the browser via
  offline-capable SW
- **Admin panel** — auto-generated Django-style admin at `/admin/`
- **Desktop** — native window via `deno task webui`
- **Mobile** — iOS/Android via `deno task mobile:ios` /
  `deno task mobile:android`

## Package Architecture (v2)

Like Django's own ecosystem, Alexi ships **one zero-FFI, pure-TypeScript core
package (`@alexi/core`)** that runs cleanly on Deno, Deno Deploy, and Browser
Service Workers, alongside focused addon packages for DRF, native database
drivers, asset bundling, and runtime hosts:

| Package                    | Django Equivalent             | Role                                                                                                                                                                                                                                                                       |
| -------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`@alexi/core`**          | `django` (core + `contrib.*`) | Pure TS (`@std/path` only). Subpaths: `/conf`, `/apps`, `/exceptions`, `/signals`, `/http`, `/urls`, `/middleware`, `/management`, `/db` (ORM, migrations, DenoKV/IndexedDB/REST), `/views` (CBVs + DTL), `/forms`, `/mail`, `/storage`, `/auth`, `/admin`, `/staticfiles` |
| **`@alexi/restframework`** | `djangorestframework`         | `APIView`, `GenericAPIView`, `GenericViewSet`, `ModelViewSet`, `ReadOnlyModelViewSet`, `Serializer`, `ModelSerializer`, `SimpleRouter`/`DefaultRouter`, auth, permissions, throttling, pagination, filters, versioning, parsers, renderers                                 |
| **`@alexi/db-postgres`**   | `psycopg`                     | PostgreSQL ORM backend & migration schema editor (`npm:pg`)                                                                                                                                                                                                                |
| **`@alexi/db-sqlite`**     | SQLite driver                 | SQLite ORM backend & migration schema editor (`@db/sqlite`)                                                                                                                                                                                                                |
| **`@alexi/bundler`**       | `django-vite` / bundler       | `esbuild` client & Service Worker bundling (`ASSETFILES_DIRS`, `bundle` command)                                                                                                                                                                                           |
| **`@alexi/webui`**         | —                             | Native desktop host via `@webui/deno-webui`                                                                                                                                                                                                                                |
| **`@alexi/capacitor`**     | —                             | Mobile packaging for iOS and Android                                                                                                                                                                                                                                       |
| **`@alexi/create`**        | `django-admin startproject`   | Full-stack project scaffolding CLI                                                                                                                                                                                                                                         |

## Installation

### Create a New Project (Recommended)

```bash
deno run -A jsr:@alexi/create my-project
```

### Add to an Existing Project

```bash
deno add jsr:@alexi/core jsr:@alexi/restframework
```

Optional native database drivers and bundler:

```bash
deno add jsr:@alexi/db-postgres   # PostgreSQL
deno add jsr:@alexi/db-sqlite     # SQLite
deno add jsr:@alexi/bundler       # Client / Service Worker esbuild bundling
```

## Example

### Define a Model

```ts
// src/todos/models.ts
import {
  AutoField,
  BooleanField,
  CharField,
  Manager,
  Model,
} from "@alexi/core/db";

export class TodoModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  completed = new BooleanField({ default: false });

  static objects = new Manager(TodoModel);

  static override meta = {
    dbTable: "todos",
    ordering: ["-id"],
  };
}
```

### Create a Serializer

```ts
// src/todos/serializers.ts
import { ModelSerializer } from "@alexi/restframework";
import { TodoModel } from "./models.ts";

export class TodoSerializer extends ModelSerializer {
  static override meta = {
    model: TodoModel,
    fields: ["id", "title", "completed"],
    readOnlyFields: ["id"],
  };
}
```

### Create a ViewSet

```ts
// src/todos/viewsets.ts
import { ModelViewSet, QueryParamFilterBackend } from "@alexi/restframework";
import { TodoModel } from "./models.ts";
import { TodoSerializer } from "./serializers.ts";

export class TodoViewSet extends ModelViewSet {
  override model = TodoModel;
  override serializerClass = TodoSerializer;

  override filterBackends = [new QueryParamFilterBackend()];
  override filtersetFields = ["id", "completed"];
}
```

### Register Routes

```ts
// src/todos/urls.ts
import { include, path } from "@alexi/core/urls";
import { DefaultRouter } from "@alexi/restframework";
import { TodoViewSet } from "./viewsets.ts";
import { HomeView } from "./views.ts";

const router = new DefaultRouter();
router.register("todos", TodoViewSet);

export const urlpatterns = [
  path("", HomeView.asView(), { name: "home" }),
  path("api/", include(router.urls)),
];
```

### Root URLs & Settings

```ts
// project/urls.ts
import { include, path } from "@alexi/core/urls";
import { admin } from "@alexi/core/admin";
import { urlpatterns as todoPatterns } from "@todos/urls.ts";

export const urlpatterns = [
  path("admin/", include(admin.site.urls)),
  path("", include(todoPatterns)),
];
```

```ts
// project/settings.ts
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";
import { DbConfig } from "@alexi/core/db";
import { AuthConfig, AuthenticationMiddleware } from "@alexi/core/auth";
import { AdminConfig } from "@alexi/core/admin";
import { FileSystemStorage } from "@alexi/core/storage/backends/filesystem";
import { StaticfilesConfig, StaticFilesStorage } from "@alexi/core/staticfiles";
import { TodosConfig } from "@todos/mod.ts";
import { UserModel } from "@todos/models.ts";

export const INSTALLED_APPS = [
  StaticfilesConfig,
  DbConfig,
  AuthConfig,
  AdminConfig,
  TodosConfig,
];

export const ROOT_URLCONF = () => import("./urls.ts");
export const AUTH_USER_MODEL = UserModel;

export const DATABASES = {
  default: new DenoKVBackend({ name: "todos", path: "./data/todos.db" }),
};

export const STORAGES = {
  default: {
    BACKEND: new FileSystemStorage({
      location: "./uploads",
      baseUrl: "/uploads/",
    }),
  },
  staticfiles: {
    BACKEND: new StaticFilesStorage({
      location: "./static",
      baseUrl: "/static/",
    }),
  },
};

export const MIDDLEWARE = [
  AuthenticationMiddleware.configure({ userModel: UserModel }),
];
```

### Production HTTP Entrypoint

```ts
// project/http.ts
import { getHttpApplication, isSettingsConfigured } from "@alexi/core";

export default isSettingsConfigured() || Deno.env.get("ALEXI_SETTINGS_MODULE")
  ? await getHttpApplication()
  : await getHttpApplication(await import("./settings.ts"));
```

```bash
deno serve -A --unstable-kv project/http.ts
```

Now you have a full REST API & SSR server:

```text
GET    /                              # Server-rendered HTML view
GET    /admin/                        # Auto-generated Admin Panel
GET    /api/todos/                    # List all todos
POST   /api/todos/                    # Create a todo
GET    /api/todos/:id/                # Retrieve a todo
PUT    /api/todos/:id/                # Replace a todo
PATCH  /api/todos/:id/                # Partially update a todo
DELETE /api/todos/:id/                # Delete a todo
GET    /api/todos/?completed=true     # Filter by completed
```

## ORM Highlights

```ts
import { atomic, F, Q } from "@alexi/core/db";

// Query with compound Q expressions and lookups
const results = await TodoModel.objects
  .filter(Q.or({ title__icontains: "urgent" }, { completed: false }))
  .orderBy("-id")
  .limit(10)
  .fetch();

// Atomic transactions with nested savepoints
await atomic(async () => {
  const todo = await TodoModel.objects.create({ title: "Ship v2" });
  todo.completed.set(true);
  await todo.save({ updateFields: ["completed"] });
});

// Multi-database selection
const remote = await TodoModel.objects.using("api").all().fetch();
```

## REST Framework Highlights

```ts
import {
  action,
  IsAuthenticated,
  JWTAuthentication,
  ModelViewSet,
  OrderingFilter,
  PageNumberPagination,
  QueryParamFilterBackend,
  SearchFilter,
} from "@alexi/restframework";
import type { ViewSetContext } from "@alexi/restframework";

export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;
  override authenticationClasses = [JWTAuthentication];
  override permissionClasses = [IsAuthenticated];
  override paginationClass = PageNumberPagination;

  override filterBackends = [
    new QueryParamFilterBackend(),
    new OrderingFilter(),
    new SearchFilter(),
  ];

  override filtersetFields = ["id", "status", "author"];
  override orderingFields = ["createdAt", "title"];
  override searchFields = ["title", "body"];
  override ordering = ["-createdAt"];

  @action({ detail: true, methods: ["POST"] })
  async publish(context: ViewSetContext): Promise<Response> {
    const article = await this.getObject(context);
    article.published.set(true);
    await article.save({ updateFields: ["published"] });
    return Response.json(
      await new ArticleSerializer({ instance: article }).data,
    );
  }
}
```

## Project Structure

Running `deno run -A jsr:@alexi/create my-project` creates a Django-aligned
unified project:

```text
my-project/
├── manage.ts                    # Management CLI entry point
├── deno.jsonc                   # Tasks, import map & compiler options
├── project/
│   ├── settings.ts              # Development settings (DATABASES, STORAGES, etc.)
│   ├── production.ts            # Production settings (Deno Deploy)
│   ├── urls.ts                  # Root URL configuration (mounts /admin/ + app)
│   ├── http.ts                  # Production HTTP entrypoint (`deno serve`)
│   ├── webui.ts                 # Desktop WebUI entrypoint
│   └── capacitor.ts             # Mobile Capacitor entrypoint
└── src/
    └── my-project/              # Unified app
        ├── mod.ts               # AppConfig & module exports
        ├── admin.ts             # AdminSite & ModelAdmin registrations
        ├── models.ts            # ORM models (UserModel, PostModel)
        ├── serializers.ts       # REST serializers
        ├── viewsets.ts          # REST viewsets
        ├── urls.ts              # App URL routing
        ├── views.ts             # Class-based & function views
        ├── templates/           # Shared DTL templates (SSR + Service Worker)
        ├── migrations/          # Schema migrations (`Migration` subclasses)
        ├── tests/               # Unit & integration tests
        ├── static/              # Built static output
        ├── assets/              # Frontend TypeScript entry points
        └── workers/             # Service Worker app (offline-capable)
```

## Management Commands

```bash
deno task dev
deno run -A --unstable-kv manage.ts startapp blog
deno run -A --unstable-kv manage.ts makemigrations my-project --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts migrate --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts createsuperuser --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts collectstatic --no-input --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts bundle --settings ./project/settings.ts
```

## Requirements

- Deno 2.0+
- `--unstable-kv` flag when using the DenoKV backend
- `--unstable-ffi` flag only when using `@alexi/db-sqlite` or `@alexi/webui`

## Documentation

See the [docs/](./docs/) directory for detailed guides:

### Getting Started

- [Getting Started](./docs/getting-started.md)
- [Tutorial: Build a Blog App](./docs/tutorial.md)
- [Django vs Alexi](./docs/django-comparison.md)
- [v2 Architecture](./docs/architecture-v2.md)
- [Deployment Guide](./docs/deployment.md)

### Core & Modules

- [URL Routing](./docs/urls.md)
- [Views & Templates](./docs/views.md)
- [Offline MPA Guide](./docs/offline-mpa.md)
- [Middleware](./docs/middleware/middleware.md)
- [Management Commands](./docs/core/management.md)
- [ORM Models](./docs/db/models.md)
- [Database Backends](./docs/db/backends.md)
- [REST Framework ViewSets](./docs/restframework/viewsets.md)
- [REST Framework Serializers](./docs/restframework/serializers.md)
- [REST Framework Filtering](./docs/restframework/filtering.md)
- [Static Files](./docs/staticfiles/staticfiles.md)
- [Authentication](./docs/auth/authentication.md)
- [Admin Panel](./docs/admin/admin.md)
- [WebUI (Desktop)](./docs/webui/webui.md)
- [Capacitor (Mobile)](./docs/capacitor/capacitor.md)

## License

MIT License — see [LICENSE](./LICENSE) for details.

## Links

- [GitHub Repository](https://github.com/atzufuki/alexi)
- [JSR Scope (`@alexi`)](https://jsr.io/@alexi)
- [Issue Tracker](https://github.com/atzufuki/alexi/issues)
