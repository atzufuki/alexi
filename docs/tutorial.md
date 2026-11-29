# Tutorial: Build a Blog App

This step-by-step tutorial walks you through building a full-stack blog
application with **Alexi v2**. You'll explore the generated project layout,
customize the ORM model and REST API, work with class-based views and DTL
templates, register the model in the admin panel, and run unit tests.

**What you'll learn:**

- Scaffolding a project with `@alexi/create`
- Working with `@alexi/core` and `@alexi/restframework`
- Defining ORM models, migrations, serializers, and ViewSets
- Building server-rendered views with DTL templates
- Running the same templates offline in a Service Worker
- Writing model and API tests

**Prerequisites:**

- Deno 2.0+ installed
- Basic TypeScript knowledge
- Familiarity with REST APIs

**Time:** ~25 minutes

---

## Part 1: Project Setup

### Step 1: Create the Project

Scaffold a new project with `@alexi/create`:

```bash
deno run -A jsr:@alexi/create my-blog
cd my-blog
```

### Step 2: Explore the Structure

```text
my-blog/
├── manage.ts                    # Management CLI entry point
├── deno.jsonc                   # Tasks, import map & compiler options
├── project/
│   ├── settings.ts              # Development settings (DATABASES, STORAGES, MIDDLEWARE)
│   ├── production.ts            # Production settings (Deno Deploy)
│   ├── urls.ts                  # Root URLconf (mounts /admin/ + app URLs)
│   ├── http.ts                  # Production HTTP entry point (`deno serve`)
│   ├── webui.ts                 # Desktop WebUI entry point
│   └── capacitor.ts             # Mobile Capacitor entry point
└── src/
    └── my-blog/                 # Unified app
        ├── mod.ts               # AppConfig & module exports
        ├── admin.ts             # AdminSite & ModelAdmin registrations
        ├── models.ts            # UserModel & PostModel
        ├── serializers.ts       # PostSerializer
        ├── viewsets.ts          # PostViewSet
        ├── urls.ts              # App URL routing (pages + /api/)
        ├── views.ts             # Class-based & function views
        ├── templates/my-blog/   # Shared DTL HTML templates
        ├── migrations/          # Schema migrations (`0001_init.ts`)
        ├── tests/               # Tests (`post_test.ts`)
        ├── assets/my-blog/      # Frontend TypeScript entry point
        └── workers/my-blog/     # Service Worker app
```

### Step 3: Start the Development Server

```bash
deno task dev
```

Open `http://localhost:8000` in your browser to see the server-rendered home
page, and `/posts/` for the blog posts list.

---

## Part 2: Understanding the Backend

### Step 4: Examine the App Config (`src/my-blog/mod.ts`)

```ts
import type { AppConfig } from "@alexi/core/apps";

export const MyBlogConfig: AppConfig = {
  name: "my-blog",
  verboseName: "MyBlog",
  appPath: new URL("./", import.meta.url).href,
};

export * from "./models.ts";
export * from "./views.ts";
export * from "./urls.ts";
export * from "./serializers.ts";
export * from "./viewsets.ts";
```

`MyBlogConfig` is registered directly in `INSTALLED_APPS` inside
`project/settings.ts`:

```ts
import { DbConfig } from "@alexi/core/db";
import { AuthConfig } from "@alexi/core/auth";
import { AdminConfig } from "@alexi/core/admin";
import { StaticfilesConfig } from "@alexi/core/staticfiles";
import { BundlerConfig } from "@alexi/bundler";
import { MyBlogConfig } from "@my-blog/mod.ts";

export const INSTALLED_APPS = [
  StaticfilesConfig,
  BundlerConfig,
  DbConfig,
  AuthConfig,
  AdminConfig,
  MyBlogConfig,
];
```

### Step 5: Examine the Models (`src/my-blog/models.ts`)

```ts
import { AbstractUser } from "@alexi/core/auth";
import {
  AutoField,
  BooleanField,
  CharField,
  DateTimeField,
  ImageField,
  Manager,
  Model,
  TextField,
} from "@alexi/core/db";

export class UserModel extends AbstractUser {
  static objects = new Manager(UserModel);
  static override meta = { dbTable: "users" };
}

export class PostModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  content = new TextField({ blank: true });
  cover = new ImageField({ uploadTo: "covers/", null: true, blank: true });
  published = new BooleanField({ default: false });
  createdAt = new DateTimeField({ autoNowAdd: true });
  updatedAt = new DateTimeField({ autoNow: true });

  static objects = new Manager(PostModel);

  static override meta = {
    dbTable: "posts",
    ordering: ["-createdAt"],
  };
}
```

### Step 6: Examine the Initial Migration (`src/my-blog/migrations/0001_init.ts`)

```ts
import { Migration } from "@alexi/core/db/migrations";
import type { MigrationSchemaEditor } from "@alexi/core/db/migrations";
import { PostModel, UserModel } from "../models.ts";

export default class Migration0001 extends Migration {
  readonly name = "0001_init";
  override dependencies = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(UserModel);
    await schema.createModel(PostModel);
  }
}
```

### Step 7: Examine the Serializer (`src/my-blog/serializers.ts`)

```ts
import { ModelSerializer } from "@alexi/restframework";
import { PostModel } from "@my-blog/models.ts";

export class PostSerializer extends ModelSerializer {
  static override meta = {
    model: PostModel,
    fields: [
      "id",
      "title",
      "content",
      "cover",
      "published",
      "createdAt",
      "updatedAt",
    ],
    readOnlyFields: ["id", "createdAt", "updatedAt"],
  };
}
```

### Step 8: Examine the ViewSet (`src/my-blog/viewsets.ts`)

```ts
import { action, ModelViewSet } from "@alexi/restframework";
import type { ViewSetContext } from "@alexi/restframework";
import { PostModel } from "@my-blog/models.ts";
import { PostSerializer } from "@my-blog/serializers.ts";

export class PostViewSet extends ModelViewSet {
  override model = PostModel;
  override serializerClass = PostSerializer;

  @action({ detail: true, methods: ["POST"] })
  async publish(context: ViewSetContext): Promise<Response> {
    const post = await this.getObject(context);
    post.published.set(true);
    await post.save();
    return Response.json(await new PostSerializer({ instance: post }).data);
  }
}
```

### Step 9: Examine Root & App URLs

`project/urls.ts` mounts `/admin/` and includes your app's routes:

```ts
import { include, path } from "@alexi/core/urls";
import { adminSite } from "@my-blog/admin.ts";
import { urlpatterns as appPatterns } from "@my-blog/urls.ts";

export const urlpatterns = [
  path("admin/", include(adminSite.urls)),
  path("", include(appPatterns)),
];
```

`src/my-blog/urls.ts` mounts class-based views via `.asView()` and registers
`PostViewSet` on a `DefaultRouter`:

```ts
import { include, path } from "@alexi/core/urls";
import { DefaultRouter } from "@alexi/restframework";
import { PostViewSet } from "@my-blog/viewsets.ts";
import {
  healthView,
  HomeView,
  PostCreateView,
  PostDeleteView,
  PostDetailView,
  PostListView,
  PostPublishView,
} from "@my-blog/views.ts";

const router = new DefaultRouter();
router.register("posts", PostViewSet);

const apiPatterns = [
  path("health/", healthView),
  ...router.urls,
];

export const urlpatterns = [
  path("", HomeView.asView()),
  path("posts/", PostListView.asView()),
  path("posts/new/", PostCreateView.asView()),
  path("posts/:id/", PostDetailView.asView()),
  path("posts/:id/publish/", PostPublishView.asView()),
  path("posts/:id/delete/", PostDeleteView.asView()),
  path("api/", include(apiPatterns)),
];
```

### Step 10: Test the REST API

```bash
# List all posts
curl http://localhost:8000/api/posts/

# Create a post
curl -X POST http://localhost:8000/api/posts/ \
  -H "Content-Type: application/json" \
  -d '{"title": "Hello Alexi v2", "content": "My first post.", "published": false}'

# Retrieve a post
curl http://localhost:8000/api/posts/1/

# Partially update a post
curl -X PATCH http://localhost:8000/api/posts/1/ \
  -H "Content-Type: application/json" \
  -d '{"title": "Updated Title"}'

# Publish via custom @action
curl -X POST http://localhost:8000/api/posts/1/publish/

# Delete a post
curl -X DELETE http://localhost:8000/api/posts/1/
```

---

## Part 3: Customizing the Backend

### Step 11: Add an Author Field & Filtering

Add `author = new CharField({ maxLength: 100, blank: true });` to `PostModel` in
`src/my-blog/models.ts`, include `"author"` in `PostSerializer.meta.fields`, and
wire DRF filter backends in `src/my-blog/viewsets.ts`:

```ts
import {
  ModelViewSet,
  OrderingFilter,
  QueryParamFilterBackend,
  SearchFilter,
} from "@alexi/restframework";
import { PostModel } from "@my-blog/models.ts";
import { PostSerializer } from "@my-blog/serializers.ts";

export class PostViewSet extends ModelViewSet {
  override model = PostModel;
  override serializerClass = PostSerializer;

  override filterBackends = [
    new QueryParamFilterBackend(),
    new OrderingFilter(),
    new SearchFilter(),
  ];

  override filtersetFields = ["published", "author"];
  override orderingFields = ["createdAt", "title"];
  override searchFields = ["title", "content"];
}
```

Test filtering, searching, and ordering:

```bash
curl "http://localhost:8000/api/posts/?published=true"
curl "http://localhost:8000/api/posts/?search=alexi"
curl "http://localhost:8000/api/posts/?ordering=-createdAt"
```

---

## Part 4: Server-Side Views & Templates

### Step 12: Examine Class-Based Views (`src/my-blog/views.ts`)

```ts
import { DetailView, ListView, TemplateView } from "@alexi/core/views";
import { PostModel } from "@my-blog/models.ts";

export class HomeView extends TemplateView {
  override templateName = "my-blog/index.html";

  override async getContextData(
    request: Request,
    params: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const base = await super.getContextData(request, params);
    return { ...base, title: "MyBlog" };
  }
}

export class PostListView extends ListView<typeof PostModel.prototype> {
  override model = PostModel;
  override templateName = "my-blog/post_list.html";
}

export class PostDetailView extends DetailView<typeof PostModel.prototype> {
  override model = PostModel;
  override templateName = "my-blog/post_detail.html";
  override pkUrlKwarg = "id";
}
```

### Step 13: Examine the Shared DTL Templates

Templates live in `src/my-blog/templates/my-blog/` and are shared between the
Deno server and the Service Worker. All `{{ ... }}` output is auto-escaped by
default:

```html
{# src/my-blog/templates/my-blog/post_list.html #}
{% extends "my-blog/base.html" %}

{% block content %}
<h1>Posts</h1>
{% for post in posts %}
<article>
  <h2><a href="/posts/{{ post.id }}/">{{ post.title }}</a></h2>
  <p>{{ post.content }}</p>
</article>
{% empty %}
<p>No posts yet.</p>
{% endfor %}
{% endblock %}
```

---

## Part 5: Service Worker Frontend

The Service Worker in `src/my-blog/workers/my-blog/` uses `RestBackend` from
`@alexi/core/db/backends/rest` so the exact same ORM queries and DTL templates
run in the browser:

```ts
// src/my-blog/workers/my-blog/settings.ts
import { RestBackend } from "@alexi/core/db/backends/rest";
import { PostEndpoint } from "./endpoints.ts";
import { urlpatterns } from "./urls.ts";

export const DATABASES = {
  default: new RestBackend({
    apiUrl: "/api",
    endpoints: [PostEndpoint],
  }),
};

export const ROOT_URLCONF = urlpatterns;
export const TEMPLATES = [{ APP_DIRS: true, DIRS: [] as string[] }];
```

| ORM Operation                                | REST API Call          |
| -------------------------------------------- | ---------------------- |
| `PostModel.objects.all().fetch()`            | `GET /api/posts/`      |
| `PostModel.objects.get({ id: 1 })`           | `GET /api/posts/1/`    |
| `PostModel.objects.create({ title: "..." })` | `POST /api/posts/`     |
| `post.save()`                                | `PUT /api/posts/1/`    |
| `post.save({ updateFields: ["published"] })` | `PATCH /api/posts/1/`  |
| `post.delete()`                              | `DELETE /api/posts/1/` |

---

## Part 6: Admin Panel

`src/my-blog/admin.ts` registers `PostModel` with the admin site:

```ts
import { AdminSite, ModelAdmin, register } from "@alexi/core/admin";
import { PostModel } from "@my-blog/models.ts";

export const adminSite = new AdminSite({
  title: "MyBlog Admin",
  urlPrefix: "/admin",
});

@register(PostModel, adminSite)
export class PostAdmin extends ModelAdmin {
  listDisplay = ["id", "title", "published", "createdAt"];
  searchFields = ["title", "content"];
  listFilter = ["published"];
  ordering = ["-createdAt"];
}
```

Create a superuser and sign in at `http://localhost:8000/admin/`:

```bash
deno run -A --unstable-kv manage.ts createsuperuser --settings ./project/settings.ts
```

---

## Part 7: Writing & Running Tests

Open `src/my-blog/tests/post_test.ts`:

```ts
import { assertEquals, assertExists } from "jsr:@std/assert@1";
import { setup } from "@alexi/core";
import { reset } from "@alexi/core/db";
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";
import { PostModel } from "@my-blog/models.ts";

Deno.test({
  name: "PostModel: CRUD operations",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const backend = new DenoKVBackend({ name: "test", path: ":memory:" });
    await setup({ DATABASES: { default: backend } });

    try {
      const post = await PostModel.objects.create({
        title: "Hello Alexi",
        content: "My first post.",
        published: false,
      });

      assertExists(post.id.get());
      assertEquals(post.title.get(), "Hello Alexi");

      post.published.set(true);
      await post.save({ updateFields: ["published"] });

      const updated = await PostModel.objects.get({ id: post.id.get() });
      assertEquals(updated.published.get(), true);

      await post.delete();
      const deleted = await PostModel.objects
        .filter({ id: post.id.get() })
        .first();
      assertEquals(deleted, null);
    } finally {
      await reset();
      await backend.disconnect();
    }
  },
});
```

Run tests with:

```bash
deno task test
```

---

## Part 8: Next Steps

### Protect Endpoints with JWT Authentication

```ts
import {
  IsAuthenticated,
  JWTAuthentication,
  ModelViewSet,
} from "@alexi/restframework";

export class PostViewSet extends ModelViewSet {
  override model = PostModel;
  override serializerClass = PostSerializer;
  override authenticationClasses = [JWTAuthentication];
  override permissionClasses = [IsAuthenticated];
}
```

### Add Related Models (`ForeignKey` / `ManyToManyField`)

```ts
import {
  AutoField,
  CharField,
  ForeignKey,
  Manager,
  Model,
  OnDelete,
} from "@alexi/core/db";

export class CategoryModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  slug = new CharField({ maxLength: 120, unique: true });

  static objects = new Manager(CategoryModel);
  static override meta = { dbTable: "categories" };
}

export class PostModel extends Model {
  // ...existing fields...
  category = new ForeignKey(CategoryModel, {
    onDelete: OnDelete.SET_NULL,
    null: true,
    relatedName: "posts",
  });
}
```

### Deploy to Production

Run locally via `deno task serve`
(`deno serve -A --unstable-kv project/http.ts`) or see the
[Deployment Guide](./deployment.md) for Deno Deploy instructions.
