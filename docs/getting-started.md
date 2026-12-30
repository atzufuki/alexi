# Getting Started with Alexi

This guide walks you through creating your first Alexi project and understanding
its Django-aligned core concepts.

> **Upgrading from Alexi 0.53.x?** See the step-by-step
> [Upgrading from 0.53.x to 0.60.0 Guide](./upgrading-to-0.60.md) for
> `deno.jsonc` dependency updates, import path mappings, and breaking changes.

## Prerequisites

- [Deno 2.0+](https://deno.land/) installed
- Basic familiarity with TypeScript

## Create a New Project

Use `@alexi/create` to scaffold a clean Django-style project (default
`--template minimal`):

```bash
deno run -A jsr:@alexi/create my-project
```

By default, this generates a minimal project skeleton with `@alexi/core` only,
`/admin/` pre-mounted, and `DEBUG = true` — just like
`django-admin startproject`.

> **Notes:**
>
> - **Project naming:** Project names must use lowercase letters, numbers, and
>   hyphens (`kebab-case`, e.g., `my-project`) — underscores are not allowed.
> - **Fresh releases (Deno 2.9+):** Deno 2.9+ applies a default 24-hour
>   dependency-age policy to brand-new JSR releases. If you are installing a
>   release published within the last 24 hours, pass `--min-dep-age=0` (e.g.,
>   `deno run -A --min-dep-age=0 jsr:@alexi/create my-project`).

You can also choose a pre-wired starter template via `--template` (`-t`):

| Template            | Description                                                                          |
| ------------------- | ------------------------------------------------------------------------------------ |
| `minimal` (default) | Clean Django-style project skeleton (`@alexi/core` only, `/admin/`, welcome page)    |
| `api`               | REST API starter (`@alexi/core` + `@alexi/restframework`, `/admin/`, `/api/health/`) |
| `posts`             | Full-stack Posts showcase (SSR + DRF + Service Worker)                               |

```bash
# REST API starter
deno run -A jsr:@alexi/create my-api --template api

# Full-stack Posts showcase
deno run -A jsr:@alexi/create my-blog --template posts
```

### Start Development

```bash
cd my-project
deno task dev
```

Open `http://localhost:8000` in your browser to see the built-in Alexi welcome
page (automatically disabled once you define a root `""` route or set
`DEBUG = false`), and visit `/admin/` for the admin panel.

`deno task dev` runs `manage.ts runserver`, which includes automatic full-stack
reloading during development:

- **Backend auto-reload:** Saving backend `.ts`/`.tsx` files or `deno.json(c)`
  restarts the server process automatically and refreshes open browser tabs once
  it comes back up.
- **Instant browser live-reload (`/hmr`):** Saving `.html` templates, `.css`
  stylesheets, or frontend/Service Worker bundles (via `@alexi/bundler`)
  refreshes the browser immediately over Server-Sent Events without restarting
  the Deno server. The live-reload script is injected only in `runserver` when
  `DEBUG = true` (never in production `project/http.ts` or when
  `DEBUG = false`).
- Pass `--no-reload` to disable both backend auto-reload and browser
  live-reload.

Create your first app anytime with:

```bash
deno run -A manage.ts startapp blog
```

## Project Structure

Default (`--template minimal`):

```text
my-project/
├── manage.ts                    # Management CLI entry point
├── deno.jsonc                   # Tasks, import map (@alexi/core) & compiler options
├── .gitignore
├── .zed/
│   └── settings.json            # Zed Deno LSP configuration
├── README.md
└── project/
    ├── settings.ts              # Development settings (DEBUG = true)
    ├── production.ts            # Production settings (Deno Deploy)
    ├── urls.ts                  # Root URL configuration (mounts /admin/)
    └── http.ts                  # Production HTTP & desktop entry point (`deno serve` / `deno desktop`)
```

Full-stack showcase (`--template posts`) adds a unified `src/my-project/` app:

```text
src/my-project/                  # Unified app (--template posts)
├── mod.ts                       # Exports + MyProjectConfig
├── admin.ts                     # admin.site & ModelAdmin registrations
├── models.ts                    # Database models (UserModel, PostModel)
├── serializers.ts               # REST serializers
├── viewsets.ts                  # REST viewsets
├── urls.ts                      # App URL routing
├── views.ts                     # Class-based & function views
├── templates/                   # Shared DTL HTML templates
├── migrations/                  # Schema migrations (`Migration` subclasses)
├── tests/                       # Tests
├── static/                      # Bundled static output
├── assets/                      # Frontend TypeScript source
└── workers/                     # Service Worker source
```

## Editor Setup

### Zed

Install Zed's official **Deno** extension (`Extensions` → search for `Deno`).
Both this repository and every project scaffolded with `@alexi/create` include a
`.zed/settings.json` file that automatically enables the Deno language server
and formatter for JavaScript, TypeScript, and TSX files while disabling `vtsls`,
`typescript-language-server`, and `eslint` so `deno.json(c)` `jsr:` imports and
workspace links resolve cleanly without false `ts 2307` diagnostics.

## Core Concepts

Alexi follows Django's MVT (Model-View-Template) architecture with consistent
TypeScript `camelCase` public APIs and `UPPER_SNAKE_CASE` settings constants.

### App Configuration & `INSTALLED_APPS`

Every app exports a named `AppConfig` object from its `mod.ts` and registers it
directly in `INSTALLED_APPS`:

```ts
// project/settings.ts
import { DbConfig } from "@alexi/core/db";
import { AuthConfig } from "@alexi/core/auth";
import { AdminConfig } from "@alexi/core/admin";
import { StaticfilesConfig } from "@alexi/core/staticfiles";
import { BundlerConfig } from "@alexi/bundler";
import { MyProjectConfig } from "@my-project/mod.ts";

export const INSTALLED_APPS = [
  StaticfilesConfig,
  BundlerConfig,
  DbConfig,
  AuthConfig,
  AdminConfig,
  MyProjectConfig,
];
```

At startup, `@alexi/core/apps` runs two-phase loading: it registers all
`INSTALLED_APPS` first, then executes each app's `ready()` hook once (for
example, `AdminConfig.ready()` runs `admin.autodiscover()`).

### Models

Models live in `models.ts` and import fields and `Model`/`Manager` from
`@alexi/core/db`:

```ts
import {
  AutoField,
  BooleanField,
  CharField,
  Manager,
  Model,
} from "@alexi/core/db";

export class PostModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  published = new BooleanField({ default: false });

  static objects = new Manager(PostModel);

  static override meta = {
    dbTable: "posts",
    ordering: ["-id"],
  };
}
```

### Views & Templates

Alexi includes Django-style class-based views (`View`, `TemplateView`,
`ListView`, `DetailView`, `FormView`, `CreateView`, `UpdateView`, `DeleteView`,
`RedirectView`) mounted via `.asView()`:

```ts
// src/my-project/views.ts
import { ListView, TemplateView } from "@alexi/core/views";
import { PostModel } from "./models.ts";

export class HomeView extends TemplateView {
  override templateName = "my-project/index.html";
}

export class PostListView extends ListView<PostModel> {
  override model = PostModel;
  override templateName = "my-project/post_list.html";
  override paginateBy = 20;
}
```

```ts
// src/my-project/urls.ts
import { path } from "@alexi/core/urls";
import { HomeView, PostListView } from "./views.ts";

export const urlpatterns = [
  path("", HomeView.asView(), { name: "home" }),
  path("posts/", PostListView.asView(), { name: "post-list" }),
];
```

DTL templates auto-escape `{{ variable }}` output by default and support
`{% extends %}`, `{% block %}`, `{% include %}`, `{% for %}`, `{% if %}`,
`{% with %}`, `{% url %}`, `{% static %}`, `{% csrf_token %}`, and built-in
filters.

### Serializers

Serializers handle validation and conversion between model instances and JSON:

```ts
import { ModelSerializer } from "@alexi/restframework";
import { PostModel } from "./models.ts";

export class PostSerializer extends ModelSerializer {
  static override meta = {
    model: PostModel,
    fields: ["id", "title", "published"],
    readOnlyFields: ["id"],
  };
}
```

### ViewSets & Routers

ViewSets expose full REST CRUD endpoints, and `DefaultRouter` wires their URLs
automatically:

```ts
import { ModelViewSet } from "@alexi/restframework";
import { PostModel } from "./models.ts";
import { PostSerializer } from "./serializers.ts";

export class PostViewSet extends ModelViewSet {
  override model = PostModel;
  override serializerClass = PostSerializer;
}
```

```ts
import { DefaultRouter } from "@alexi/restframework";
import { PostViewSet } from "./viewsets.ts";

const router = new DefaultRouter();
router.register("posts", PostViewSet);

export const urlpatterns = router.urls;
```

## Database & Storage Configuration

### Database Backends

| Backend    | Package                             | Use Case                                    |
| ---------- | ----------------------------------- | ------------------------------------------- |
| DenoKV     | `@alexi/core/db/backends/denokv`    | Zero-setup server & Deno Deploy persistence |
| PostgreSQL | `@alexi/postgres`                   | Production relational SQL database          |
| SQLite     | `@alexi/sqlite`                     | Embedded local relational SQL database      |
| IndexedDB  | `@alexi/core/db/backends/indexeddb` | Browser / Service Worker offline storage    |
| REST       | `@alexi/core/db/backends/rest`      | Browser ORM mapped to REST API endpoints    |

```ts
// project/settings.ts
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";

export const DATABASES = {
  default: new DenoKVBackend({ name: "myapp", path: "./data/myapp.db" }),
};
```

### File Storage (`STORAGES`)

Alexi uses Django 4.2+'s `STORAGES` dictionary for media uploads and collected
static files:

```ts
import { FileSystemStorage } from "@alexi/core/storage/backends/filesystem";
import { StaticFilesStorage } from "@alexi/core/staticfiles";

export const MEDIA_ROOT = "./uploads";
export const MEDIA_URL = "/uploads/";

export const STORAGES = {
  default: {
    BACKEND: new FileSystemStorage({
      location: MEDIA_ROOT,
      baseUrl: MEDIA_URL,
    }),
  },
  staticfiles: {
    BACKEND: new StaticFilesStorage({
      location: "./static",
      baseUrl: "/static/",
    }),
  },
};
```

Swap `FileSystemStorage` for `S3Storage` (`@alexi/core/storage/backends/s3`) or
`FirebaseStorage` (`@alexi/core/storage/backends/firebase`) in production.

## Management Commands

```bash
# Development server
deno task dev

# Create a new app inside your project
deno run -A --unstable-kv manage.ts startapp blog

# Generate and apply schema migrations
deno run -A --unstable-kv manage.ts makemigrations my-project --settings ./project/settings.ts
deno run -A --unstable-kv manage.ts migrate --settings ./project/settings.ts

# Create an admin superuser
deno run -A --unstable-kv manage.ts createsuperuser --settings ./project/settings.ts

# Bundle frontend & Service Worker assets
deno task bundle

# Collect static files for production
deno task collectstatic

# Run production HTTP server
deno task serve
```

## Common Tasks

### Add a New Model & API Endpoint

1. Define the model in `src/my-project/models.ts`:

```ts
export class CategoryModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(CategoryModel);
  static override meta = { dbTable: "categories" };
}
```

2. Create a serializer in `src/my-project/serializers.ts`:

```ts
export class CategorySerializer extends ModelSerializer {
  static override meta = {
    model: CategoryModel,
    fields: ["id", "name"],
    readOnlyFields: ["id"],
  };
}
```

3. Create a ViewSet in `src/my-project/viewsets.ts`:

```ts
export class CategoryViewSet extends ModelViewSet {
  override model = CategoryModel;
  override serializerClass = CategorySerializer;
}
```

4. Register it with the router in `src/my-project/urls.ts`:

```ts
router.register("categories", CategoryViewSet);
```

### Add Filtering & Ordering

```ts
import {
  ModelViewSet,
  OrderingFilter,
  QueryParamFilterBackend,
  SearchFilter,
} from "@alexi/restframework";

export class PostViewSet extends ModelViewSet {
  override model = PostModel;
  override serializerClass = PostSerializer;

  override filterBackends = [
    new QueryParamFilterBackend(),
    new OrderingFilter(),
    new SearchFilter(),
  ];
  override filtersetFields = ["published"];
  override orderingFields = ["title", "createdAt"];
  override searchFields = ["title", "content"];
}
```

### Add a Custom Action

```ts
import { action, ModelViewSet } from "@alexi/restframework";
import type { ViewSetContext } from "@alexi/restframework";

export class PostViewSet extends ModelViewSet {
  override model = PostModel;
  override serializerClass = PostSerializer;

  @action({ detail: true, methods: ["POST"] })
  async publish(context: ViewSetContext): Promise<Response> {
    const post = await this.getObject(context);
    post.published.set(true);
    await post.save({ updateFields: ["published"] });
    return Response.json(await new PostSerializer({ instance: post }).data);
  }
}
```

This creates `POST /api/posts/:id/publish/`.

## Next Steps

- [Settings Reference (`@alexi/core/conf`)](./core/settings.md)
- [Forms & `ModelForm`](./core/forms.md)
- [Email (`@alexi/core/mail`)](./core/mail.md)
- [Signals & Exceptions](./core/signals.md)
- [Asset Bundler (`@alexi/bundler`)](./bundler.md)
- [Upgrading from 0.53.x to 0.60.0](./upgrading-to-0.60.md)
- [Tutorial: Build a Blog App](./tutorial.md)
- [Django vs Alexi Comparison](./django-comparison.md)
- [Architecture Overview](./architecture.md)
- [Native Desktop Apps (`deno desktop`)](./desktop.md)
- [Deployment Guide](./deployment.md)
