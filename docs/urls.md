# URL Routing

Alexi provides a Django-aligned URL dispatcher in `@alexi/core/urls` with
`path()`, `rePath()`, `include()`, typed path converters, `resolve()`,
`reverse()`, and `redirect()`.

## Overview

URL patterns map incoming URL paths to view functions (or class-based views via
`.asView()`):

```typescript
import { include, path } from "@alexi/core/urls";
import { admin } from "@alexi/core/admin";

export const urlpatterns = [
  path("", homeView, { name: "home" }),
  path("about/", aboutView, { name: "about" }),
  path("admin/", include(admin.site.urls)),
  path("api/", include(apiPatterns)),
];
```

## `path()`

Creates a URL pattern that maps a route to a view function or `include()`.

### Basic Usage

```typescript
import { path } from "@alexi/core/urls";
import { aboutView, contactView, homeView } from "./views.ts";

export const urlpatterns = [
  path("", homeView, { name: "home" }),
  path("about/", aboutView, { name: "about" }),
  path("contact/", contactView, { name: "contact" }),
];
```

### Django Path Converters & Dynamic Parameters

`@alexi/core/urls` supports Django's typed path converters (`<int:id>`,
`<str:name>`, `<slug:slug>`, `<uuid:pk>`, `<path:rest>`) as well as `:param`
segments:

| Converter | Matches                                | Example                           |
| --------- | -------------------------------------- | --------------------------------- |
| `int`     | Zero or positive integers (`[0-9]+`)   | `path("users/<int:id>/", ...)`    |
| `str`     | Any non-empty string excluding `/`     | `path("tag/<str:name>/", ...)`    |
| `slug`    | Letters, numbers, hyphens, underscores | `path("posts/<slug:slug>/", ...)` |
| `uuid`    | Formatted UUID                         | `path("items/<uuid:pk>/", ...)`   |
| `path`    | Any non-empty string including `/`     | `path("files/<path:rest>", ...)`  |

```typescript
import { path } from "@alexi/core/urls";

export const urlpatterns = [
  path("users/", listUsers, { name: "user-list" }),
  path("users/<int:id>/", getUser, { name: "user-detail" }),
  path("posts/<slug:slug>/", getPostBySlug, { name: "post-detail" }),
  path("files/<path:filepath>", serveFile, { name: "file-serve" }),
];
```

Matched parameters are passed to the view function as `params`:

```typescript
async function getUser(
  _request: Request,
  params: Record<string, string>,
): Promise<Response> {
  const user = await UserModel.objects.get({ id: Number(params.id) });
  return Response.json(user);
}
```

Register custom path converters with `registerConverter()` from
`@alexi/core/urls`.

## `rePath()`

For routes requiring regular expression matching, use `rePath()` with named
capture groups:

```typescript
import { rePath } from "@alexi/core/urls";

export const urlpatterns = [
  rePath("^articles/(?<year>[0-9]{4})/$", archiveByYear, {
    name: "article-archive-year",
  }),
];
```

## `include()` & Namespaces

Include nested URL patterns under a common prefix, with optional `appName` /
`namespace` support:

```typescript
// src/articles/urls.ts
import { path } from "@alexi/core/urls";
import * as views from "./views.ts";

export const appName = "articles";

export const urlpatterns = [
  path("", views.list, { name: "list" }),
  path("<int:id>/", views.detail, { name: "detail" }),
  path("<int:id>/comments/", views.comments, { name: "comments" }),
];
```

```typescript
// project/urls.ts
import { include, path } from "@alexi/core/urls";
import { urlpatterns as articleUrls } from "@articles/urls.ts";

export const urlpatterns = [
  path("articles/", include(articleUrls, "articles")),
];
```

You can also use `pathInclude("articles/", articleUrls)` as a shorthand for
`path("articles/", include(articleUrls))`.

## Class-Based Views & REST Framework Routers

### Class-Based Views (`.asView()`)

Mount CBVs from `@alexi/core/views` or `APIView` subclasses from
`@alexi/restframework` using `.asView()`:

```typescript
import { path } from "@alexi/core/urls";
import { ArticleDetailView, ArticleListView } from "./views.ts";

export const urlpatterns = [
  path("articles/", ArticleListView.asView(), { name: "article-list" }),
  path("articles/<int:pk>/", ArticleDetailView.asView(), {
    name: "article-detail",
  }),
];
```

### REST Framework `DefaultRouter`

```typescript
import { include, path } from "@alexi/core/urls";
import { DefaultRouter } from "@alexi/restframework";
import { ArticleViewSet, UserViewSet } from "./viewsets.ts";

const router = new DefaultRouter();
router.register("articles", ArticleViewSet);
router.register("users", UserViewSet);

export const urlpatterns = [
  path("api/health/", () => Response.json({ status: "ok" }), {
    name: "api-health",
  }),
  path("api/", include(router.urls)),
];
```

## `resolve()`, `reverse()` & `redirect()`

### `resolve()`

Match a URL path against a pattern list:

```typescript
import { resolve } from "@alexi/core/urls";

const result = resolve("/articles/123/", urlpatterns);
if (result) {
  console.log(result.view); // matched view function
  console.log(result.params); // { id: "123" }
  console.log(result.name); // "article-detail"
}
```

### `reverse()`

Generate a URL from a route name (supports explicit patterns or the active
`ROOT_URLCONF` automatically, including namespaced names like
`"articles:detail"` and lazy children such as `admin.site.urls`):

```typescript
import { reverse } from "@alexi/core/urls";

const url = reverse("article-detail", { id: "123" });
// → "/articles/123/"

const listUrl = reverse("articles:list");
// → "/articles/"
```

### `redirect()`

Return a 302 (or 301 permanent) HTTP redirect `Response` by URL path or named
route:

```typescript
import { redirect } from "@alexi/core/urls";

// Redirect to a path
return redirect("/articles/");

// Permanent redirect (301)
return redirect("/new-home/", { permanent: true });
```

## Using with `Application`

In a full Alexi project, point `ROOT_URLCONF` in `project/settings.ts` at your
root `urls.ts`:

```typescript
// project/settings.ts
export const ROOT_URLCONF = () => import("./urls.ts");
```

For standalone servers or tests, construct `Application` directly from
`@alexi/core`:

```typescript
import { Application } from "@alexi/core";
import { urlpatterns } from "./urls.ts";

const app = new Application({ urls: urlpatterns });
Deno.serve({ port: 8000 }, app.handler);
```

## Best Practices

1. **Use trailing slashes** — Follow Django convention: `path("articles/", ...)`
   (paired with `CommonMiddleware` for `APPEND_SLASH`).
2. **Use typed path converters** — Prefer `<int:id>` and `<slug:slug>` so
   invalid segments don't match your view.
3. **Name every route** — Enables `reverse()` in TypeScript and `{% url %}` in
   DTL templates.
4. **Organize by app** — Put each app's routes in `src/<app>/urls.ts` and mount
   them in `project/urls.ts` via `include()`.
5. **Use `DefaultRouter` for REST CRUD** — Mount `include(router.urls)` under
   `path("api/", ...)`.
