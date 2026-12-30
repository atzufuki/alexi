# Alexi

A **Django-aligned full-stack framework for Deno**, written in TypeScript.

Alexi brings Django's batteries-included architecture to the Deno ecosystem: one
pure-TypeScript core package (`@alexi/core`) covering ORM, migrations,
class-based views, Django Template Language (DTL), real-time SSE & WebSockets,
forms, auth, sessions, flash messages, caching, admin (with inline editing),
mail, storage, staticfiles, URLs, middleware, testing (`TestClient`), and
management commands (`check`, `dumpdata`, `loaddata`, and more) — plus opt-in
packages for REST APIs & OpenAPI 3.1, PostgreSQL/SQLite drivers, and asset
bundling. Native desktop packaging works directly via Deno 2.9+'s built-in
`deno desktop`.

## Quick Start

Create a new Django-style Alexi project in seconds:

```bash
deno run -A jsr:@alexi/create my-project
cd my-project
deno task dev
```

By default, `@alexi/create` generates a clean **minimal** starter project (just
like `django-admin startproject`) with `@alexi/core`, `/admin/` pre-mounted, and
a built-in welcome page at `http://localhost:8000/` when `DEBUG = true`. Add
your first app anytime with `deno run -A manage.ts startapp myapp`.

Prefer a pre-wired starter? Pass `--template` (`-t`):

| Template            | Description                                                                          |
| ------------------- | ------------------------------------------------------------------------------------ |
| `minimal` (default) | Clean Django-style project skeleton (`@alexi/core` only, `/admin/`, welcome page)    |
| `api`               | REST API starter (`@alexi/core` + `@alexi/restframework`, `/admin/`, `/api/health/`) |
| `posts`             | Full-stack Posts showcase (SSR + DRF + Service Worker)                               |

```bash
deno run -A jsr:@alexi/create my-api --template api
deno run -A jsr:@alexi/create my-blog --template posts
```

> **Note:** Project names use hyphens (`kebab-case`, not underscores). On Deno
> 2.9+, pass `--min-dep-age=0` when installing a brand-new JSR release published
> within the last 24 hours (see [Getting Started](./docs/getting-started.md)).

## Package Architecture

Starting with **v0.60.0**, Alexi ships **one zero-FFI, pure-TypeScript core
package (`@alexi/core`)** that runs cleanly on Deno, Deno Deploy, and Browser
Service Workers, alongside focused addon packages for DRF, native database
drivers, Cloudflare Workers adapters, asset bundling, and project scaffolding (7
packages total):

| Package                    | Django Equivalent             | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`@alexi/core`**          | `django` (core + `contrib.*`) | Pure TS (`@std/path` only). Subpaths: `/conf`, `/apps`, `/exceptions`, `/signals`, `/http`, `/urls`, `/middleware`, `/management` (`check`, `dumpdata`, `loaddata`, `startapp`, ...), `/db` (ORM, migrations, DenoKV/IndexedDB/REST), `/views` (CBVs, DTL, SSE & WebSockets), `/forms`, `/mail`, `/storage`, `/cache`, `/auth`, `/sessions`, `/messages`, `/admin` (with `TabularInline` & `StackedInline`), `/staticfiles`, `/test` (`TestClient`) |
| **`@alexi/restframework`** | `djangorestframework`         | `APIView`, `GenericAPIView`, `GenericViewSet`, `ModelViewSet`, `ReadOnlyModelViewSet`, `Serializer`, `ModelSerializer`, `SimpleRouter`/`DefaultRouter`, OpenAPI 3.1 (`SchemaGenerator`, `OpenAPIView`, `SwaggerUIView`, `ScalarDocsView`), auth, permissions, throttling, pagination, filters, versioning, parsers, renderers                                                                                                                       |
| **`@alexi/postgres`**      | `psycopg`                     | PostgreSQL ORM backend & migration schema editor (`npm:pg`)                                                                                                                                                                                                                                                                                                                                                                                         |
| **`@alexi/sqlite`**        | SQLite driver                 | SQLite ORM backend & migration schema editor (`@db/sqlite`)                                                                                                                                                                                                                                                                                                                                                                                         |
| **`@alexi/cloudflare`**    | Cloud platform adapters       | Pure-TS Cloudflare Workers adapters (starting with D1 ORM backend & async schema editor via `@alexi/cloudflare/d1`)                                                                                                                                                                                                                                                                                                                                 |
| **`@alexi/bundler`**       | `django-vite` / bundler       | `esbuild` client & Service Worker bundling (`ASSETFILES_DIRS`, `bundle` command)                                                                                                                                                                                                                                                                                                                                                                    |
| **`@alexi/create`**        | `django-admin startproject`   | Full-stack project scaffolding CLI                                                                                                                                                                                                                                                                                                                                                                                                                  |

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
deno add jsr:@alexi/postgres   # PostgreSQL
deno add jsr:@alexi/sqlite     # SQLite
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

### Production HTTP & Desktop Entrypoint

```ts
// project/http.ts
import { getHttpApplication, isSettingsConfigured } from "@alexi/core";
import * as defaultSettings from "./settings.ts";

export default isSettingsConfigured() || Deno.env.get("ALEXI_SETTINGS_MODULE")
  ? await getHttpApplication()
  : await getHttpApplication(defaultSettings);
```

```bash
deno serve -A --unstable-kv project/http.ts
# Or launch as a native desktop app (Deno 2.9+):
deno desktop -A --unstable-kv project/http.ts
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
  const todo = await TodoModel.objects.create({ title: "Ship v0.60.0" });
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

Running `deno run -A jsr:@alexi/create my-project` creates a minimal
Django-aligned project ready for `deno task dev` and `manage.ts startapp`:

```text
my-project/
├── manage.ts                    # Management CLI entry point
├── deno.jsonc                   # Tasks, import map (@alexi/core) & compiler options
├── .gitignore
├── README.md
└── project/
    ├── settings.ts              # Development settings (DEBUG = true, DATABASES, STORAGES)
    ├── production.ts            # Production settings (Deno Deploy)
    ├── urls.ts                  # Root URL configuration (mounts /admin/)
    └── http.ts                  # Production HTTP entrypoint (`deno serve`)
```

Running with `--template posts` adds a unified full-stack `src/my-project/` app
(models, serializers, viewsets, views, DTL templates, migrations, tests, assets,
and Service Worker).

## Management Commands

```bash
deno task dev
deno run -A --unstable-kv manage.ts startapp blog
deno run -A --unstable-kv manage.ts makemigrations my-project --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts migrate --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts check --deploy --settings ./project/production.ts
deno run -A --unstable-kv manage.ts dumpdata --indent 2 --output fixtures/data.json --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts loaddata fixtures/data.json --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts createsuperuser --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts collectstatic --no-input --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts bundle --settings ./project/settings.ts
```

## Requirements

- Deno 2.0+ (Deno 2.9+ for native desktop packaging with `deno desktop`)
- `--unstable-kv` flag when using the DenoKV backend
- `--unstable-ffi` flag only when using `@alexi/sqlite`

## Documentation

See the [docs/](./docs/) directory for detailed guides:

### Getting Started

- [Getting Started](./docs/getting-started.md)
- [Upgrading from 0.53.x to 0.60.0](./docs/upgrading-to-0.60.md)
- [Tutorial: Build a Blog App](./docs/tutorial.md)
- [Django vs Alexi](./docs/django-comparison.md)
- [Architecture Overview](./docs/architecture.md)
- [Deployment Guide](./docs/deployment.md)

### Core & Modules

- [Settings Reference (`@alexi/core/conf`)](./docs/core/settings.md)
- [URL Routing](./docs/urls.md)
- [Views & Templates](./docs/views.md)
- [Forms & `ModelForm`](./docs/core/forms.md)
- [Real-Time: SSE & WebSockets](./docs/core/realtime.md)
- [Offline MPA Guide](./docs/offline-mpa.md)
- [Middleware](./docs/middleware/middleware.md)
- [Signals & Exceptions](./docs/core/signals.md)
- [Management Commands](./docs/core/management.md)
- [ORM Models](./docs/db/models.md)
- [Database Backends](./docs/db/backends.md)
- [REST Framework ViewSets](./docs/restframework/viewsets.md)
- [REST Framework Serializers](./docs/restframework/serializers.md)
- [REST Framework Filtering](./docs/restframework/filtering.md)
- [REST Framework OpenAPI 3.1 & Docs](./docs/restframework/schema.md)
- [Static Files](./docs/staticfiles/staticfiles.md)
- [Asset Bundler (`@alexi/bundler`)](./docs/bundler.md)
- [Email (`@alexi/core/mail`)](./docs/core/mail.md)
- [Authentication](./docs/auth/authentication.md)
- [Sessions](./docs/core/sessions.md)
- [Flash Messages](./docs/core/messages.md)
- [Caching (`@alexi/core/cache`)](./docs/core/cache.md)
- [Testing & `TestClient`](./docs/core/testing.md)
- [Admin Panel & Inlines](./docs/admin/admin.md)
- [Native Desktop Apps (`deno desktop`)](./docs/desktop.md)

## License

MIT License — see [LICENSE](./LICENSE) for details.

## Links

- [GitHub Repository](https://github.com/atzufuki/alexi)
- [JSR Scope (`@alexi`)](https://jsr.io/@alexi)
- [Issue Tracker](https://github.com/atzufuki/alexi/issues)
