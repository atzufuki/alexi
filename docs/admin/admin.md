# Admin Panel

Alexi provides a Django-inspired admin interface in `@alexi/core/admin` for
managing your ORM models through a server-rendered web UI.

## Overview

The admin panel is a server-rendered **Multi-Page Application (MPA)** powered by
`@alexi/core/views` DTL templates (with HTML auto-escaping enabled by default)
and locally vendored [HTMX](https://htmx.org) for smooth navigation and dynamic
inline forms. Authentication delegates directly to `@alexi/core/auth` with
cryptographic HS256 JWT verification (`HttpOnly` cookie or `Authorization`
header / session user) and CSRF protection on all state-changing requests.

Features:

- Default global `admin.site` singleton with automatic `admin.ts` discovery via
  `AdminConfig.ready()`
- Mount with standard Django-style routing:
  `path("admin/", include(admin.site.urls))`
- Auto-generated CRUD interfaces for all registered models
- List views with search, sidebar filtering, sorting, and pagination
- Add and edit forms with server-side validation, fieldsets, and read-only
  fields
- Inline child model editing (`TabularInline` & `StackedInline`) saved
  transactionally inside `atomic()`
- Delete confirmation pages and bulk actions (`delete_selected` plus custom
  actions)
- CSRF-protected forms and `POST /admin/logout/`
- Object- and model-level permission hooks (`hasViewPermission`,
  `hasAddPermission`, `hasChangePermission`, `hasDeletePermission`)

## Architecture

```
Browser                                  Server (@alexi/core/admin)
───────                                  ──────────────────────────
<body hx-boost="true">           ←→      path("admin/", include(admin.site.urls))
HttpOnly adminToken cookie               @alexi/core/auth (verifyToken / getRequestUser)
+ CSRF cookie / hidden token             @alexi/core/views DTL templates (auto-escaped)
```

### URL Routes

| URL                            | Method | Description                                   |
| ------------------------------ | ------ | --------------------------------------------- |
| `/admin/`                      | GET    | Dashboard — list of registered models         |
| `/admin/login/`                | GET    | Login page                                    |
| `/admin/login/`                | POST   | Authenticate against `AUTH_USER_MODEL`        |
| `/admin/logout/`               | POST   | Clear auth cookie (CSRF-protected) & redirect |
| `/admin/:model/`               | GET    | Change list (object list)                     |
| `/admin/:model/`               | POST   | Bulk action (e.g. delete selected)            |
| `/admin/:model/add/`           | GET    | Add object form                               |
| `/admin/:model/add/`           | POST   | Create new object (and inline children)       |
| `/admin/:model/:id/`           | GET    | Edit object form                              |
| `/admin/:model/:id/`           | POST   | Save changes to object (and inline children)  |
| `/admin/:model/:id/delete/`    | GET    | Delete confirmation                           |
| `/admin/:model/:id/delete/`    | POST   | Confirm and delete object                     |
| `/admin/static/css/admin.css`  | GET    | Admin stylesheet                              |
| `/admin/static/js/admin.js`    | GET    | Admin UI helper script                        |
| `/admin/static/js/htmx.min.js` | GET    | Locally vendored HTMX runtime                 |

## Quick Start

### 1. Enable `AdminConfig` in Settings

Add `AuthConfig` and `AdminConfig` to `INSTALLED_APPS`, configure
`AUTH_USER_MODEL`, and set `SECRET_KEY`:

```typescript
// project/settings.ts
import { DbConfig } from "@alexi/core/db";
import { AuthConfig } from "@alexi/core/auth";
import { AdminConfig } from "@alexi/core/admin";
import { SessionsConfig } from "@alexi/core/sessions";
import { CsrfViewMiddleware } from "@alexi/core/middleware";
import { SessionMiddleware } from "@alexi/core/sessions";
import { AuthenticationMiddleware } from "@alexi/core/auth";
import { BlogConfig } from "@blog/mod.ts";
import { UserModel } from "@blog/models.ts";

export const SECRET_KEY = Deno.env.get("SECRET_KEY") ?? "dev-secret-change-me";
export const AUTH_USER_MODEL = UserModel;

export const INSTALLED_APPS = [
  DbConfig,
  SessionsConfig,
  AuthConfig,
  AdminConfig,
  BlogConfig,
];

export const MIDDLEWARE = [
  SessionMiddleware,
  CsrfViewMiddleware,
  AuthenticationMiddleware.configure({ userModel: UserModel }),
];
```

During two-phase startup, `AdminConfig.ready()` automatically calls
`admin.autodiscover()` to import `<appPath>/admin.ts` from every installed app.

### 2. Register Models in `<app>/admin.ts`

Register your models on the default `admin.site` singleton:

```typescript
// src/blog/admin.ts (auto-discovered by AdminConfig.ready())
import { admin, ModelAdmin } from "@alexi/core/admin";
import { ArticleModel, UserModel } from "./models.ts";

// Simple registration with defaults
admin.site.register(ArticleModel);

// Custom ModelAdmin
class UserAdmin extends ModelAdmin {
  override listDisplay = ["id", "email", "firstName", "isActive"];
  override searchFields = ["email", "firstName", "lastName"];
  override listFilter = ["isActive"];
  override ordering = ["-dateJoined"];
}

admin.site.register(UserModel, UserAdmin);
```

### 3. Mount `admin.site.urls` in `project/urls.ts`

Mount the admin URL patterns with `path()` and `include()` from
`@alexi/core/urls`:

```typescript
// project/urls.ts
import { include, path } from "@alexi/core/urls";
import { admin } from "@alexi/core/admin";
import { urlpatterns as blogPatterns } from "@blog/urls.ts";

export const urlpatterns = [
  path("admin/", include(admin.site.urls)),
  path("", include(blogPatterns)),
];
```

`admin.site.urls` resolves the configured database backend and settings lazily
at request time, so importing `urls.ts` before `setup()` completes works
seamlessly.

### 4. Create a Superuser

Use the `createsuperuser` management command contributed by `AuthConfig`:

```bash
deno run -A --unstable-kv manage.ts createsuperuser --settings ./project/settings.ts
```

### 5. Settings Requirements

| Setting           | Description                                                                        |
| ----------------- | ---------------------------------------------------------------------------------- |
| `SECRET_KEY`      | Required to sign and cryptographically verify HS256 JWT tokens and CSRF signatures |
| `AUTH_USER_MODEL` | Your `AbstractUser` subclass (from `@alexi/core/auth`) used for admin login        |
| `DATABASES`       | Default ORM backend queried by admin views                                         |

## Custom `AdminSite` Instances

For most applications, the global `admin.site` singleton is all you need. If you
want a separate admin portal (for example, a staff-only site mounted at
`/staff/` with its own model registrations and branding), instantiate a custom
`AdminSite`:

```typescript
// src/staff/admin.ts
import { AdminSite, ModelAdmin } from "@alexi/core/admin";
import { SupportTicketModel } from "./models.ts";

export const staffAdminSite = new AdminSite({
  title: "Staff Portal",
  header: "Support Administration",
  urlPrefix: "/staff",
});

class SupportTicketAdmin extends ModelAdmin {
  override listDisplay = ["id", "subject", "status", "createdAt"];
}

staffAdminSite.register(SupportTicketModel, SupportTicketAdmin);
```

Mount your custom `AdminSite` the same way via `.urls`:

```typescript
// project/urls.ts
import { include, path } from "@alexi/core/urls";
import { admin } from "@alexi/core/admin";
import { staffAdminSite } from "@staff/admin.ts";

export const urlpatterns = [
  path("admin/", include(admin.site.urls)),
  path("staff/", include(staffAdminSite.urls)),
];
```

### `AdminSite` Options

| Option        | Type       | Default            | Description                         |
| ------------- | ---------- | ------------------ | ----------------------------------- |
| `title`       | `string`   | `"Admin"`          | Site title in browser tab           |
| `header`      | `string`   | `"Administration"` | Header text displayed in the UI     |
| `urlPrefix`   | `string`   | `"/admin"`         | URL prefix for all admin routes     |
| `siteClasses` | `string[]` | `[]`               | Additional CSS classes for the site |

### `AdminSite` Methods & Properties

| Member                         | Description                                               |
| ------------------------------ | --------------------------------------------------------- |
| `urls`                         | Relative `URLPattern[]` suitable for `include(site.urls)` |
| `register(model, adminClass?)` | Register a model with an optional `ModelAdmin` subclass   |
| `unregister(model)`            | Remove a model from the registry                          |
| `clear()`                      | Remove all registered models (useful in tests)            |
| `isRegistered(model)`          | Check if a model is registered                            |
| `getModelAdmin(model)`         | Get the `ModelAdmin` instance for a model                 |
| `getModelAdminByName(name)`    | Get `ModelAdmin` by lowercase model name string           |
| `getRegisteredModels()`        | Get all registered model classes                          |
| `getModelAdmins()`             | Get all `ModelAdmin` instances                            |
| `reverse(name, params?)`       | Resolve a named URL (e.g. `"admin:article_changelist"`)   |
| `getAppList()`                 | Get models grouped for the dashboard                      |

> **Low-level URL helpers:** `getAdminUrls(site, backend, settings)` and
> `new AdminRouter(site, backend, settings)` remain exported from
> `@alexi/core/admin` (and `@alexi/core/admin/urls`) for advanced custom setups
> or isolated unit testing without global settings/backend configuration.

## `ModelAdmin`

`ModelAdmin` controls how a model appears and behaves in the admin interface.

### Basic Configuration

```typescript
import { admin, ModelAdmin } from "@alexi/core/admin";
import { ArticleModel } from "./models.ts";

class ArticleAdmin extends ModelAdmin {
  // Columns in list view
  override listDisplay = ["id", "title", "status", "createdAt"];

  // Searchable fields
  override searchFields = ["title", "body"];

  // Filter sidebar
  override listFilter = ["status", "category"];

  // Default ordering
  override ordering = ["-createdAt"];

  // Items per page
  override listPerPage = 25;
}

admin.site.register(ArticleModel, ArticleAdmin);
```

### `ModelAdmin` Options

#### List View Options

| Option              | Type       | Default       | Description                                |
| ------------------- | ---------- | ------------- | ------------------------------------------ |
| `listDisplay`       | `string[]` | `[]`          | Columns to display (empty = all fields)    |
| `listDisplayLinks`  | `string[]` | `[]`          | Columns that link to the detail view       |
| `searchFields`      | `string[]` | `[]`          | Fields searchable via the search box       |
| `searchPlaceholder` | `string`   | `"Search..."` | Placeholder text for the search input      |
| `listFilter`        | `string[]` | `[]`          | Fields for the filter sidebar              |
| `ordering`          | `string[]` | `[]`          | Default ordering (`-field` for descending) |
| `listPerPage`       | `number`   | `100`         | Items per page                             |
| `listMaxShowAll`    | `number`   | `200`         | Max items when showing all                 |
| `dateHierarchy`     | `string`   | `""`          | Date field for date navigation             |
| `emptyValueDisplay` | `string`   | `"-"`         | Displayed for empty/null values            |

#### Form Options

| Option           | Type                      | Default | Description                                                 |
| ---------------- | ------------------------- | ------- | ----------------------------------------------------------- |
| `fields`         | `string[]`                | `[]`    | Fields in edit form (empty = all editable fields)           |
| `readonlyFields` | `string[]`                | `[]`    | Fields displayed but not editable                           |
| `fieldsets`      | `Fieldset[]`              | `[]`    | Group fields into sections                                  |
| `inlines`        | `InlineModelAdminClass[]` | `[]`    | Inline child model admins (`TabularInline`/`StackedInline`) |
| `saveAsNew`      | `boolean`                 | `false` | Show "save as new" button                                   |
| `saveContinue`   | `boolean`                 | `true`  | Show "save and continue editing" button                     |

#### Action Options

| Option    | Type       | Default               | Description            |
| --------- | ---------- | --------------------- | ---------------------- |
| `actions` | `string[]` | `["delete_selected"]` | Available bulk actions |

### List Display

Control which columns appear in the list view:

```typescript
class ArticleAdmin extends ModelAdmin {
  override listDisplay = ["id", "title", "author", "status", "createdAt"];
  override listDisplayLinks = ["title"]; // "title" column links to the edit page
}
```

### Search Fields

Enable search functionality:

```typescript
class ArticleAdmin extends ModelAdmin {
  override searchFields = ["title", "body"];
  override searchPlaceholder = "Search articles...";
}
```

Search uses `icontains` OR logic across all `searchFields`.

### List Filters

Add filter options in the sidebar:

```typescript
class ArticleAdmin extends ModelAdmin {
  override listFilter = ["status", "category", "isPublished"];
}
```

Supported filter types:

- `BooleanField` → coerced to `true`/`false`
- `DateTimeField` / `DateField` → `__gte` / `__lte` range lookups
- Other fields → exact match

### Ordering

Set default ordering:

```typescript
class ArticleAdmin extends ModelAdmin {
  override ordering = ["-createdAt", "title"];
}
```

Users can also click column headers to sort interactively.

### Fieldsets

Group fields into sections on the edit form:

```typescript
class ArticleAdmin extends ModelAdmin {
  override fieldsets = [
    {
      name: "Basic Information",
      fields: ["title", "slug", "category"],
    },
    {
      name: "Content",
      fields: ["body", "excerpt"],
      classes: ["wide"],
    },
    {
      name: "Publishing",
      fields: ["status", "publishedAt", "author"],
      collapsed: true, // Collapsed by default
    },
  ];
}
```

### Read-Only Fields

Display fields that cannot be edited:

```typescript
class ArticleAdmin extends ModelAdmin {
  override readonlyFields = ["id", "createdAt", "updatedAt"];
}
```

### Inline Model Editing (`TabularInline` & `StackedInline`)

Edit related child models (via `ForeignKey` or `OneToOneField`) directly inside
a parent model's add/change form. Parent and inline child records are validated
together and saved transactionally inside `atomic()`.

```typescript
import {
  admin,
  ModelAdmin,
  StackedInline,
  TabularInline,
} from "@alexi/core/admin";
import { ArticleModel, CommentModel, RevisionNoteModel } from "./models.ts";

class CommentInline extends TabularInline {
  override model = CommentModel;
  override fields = ["author", "body", "approved"];
  override readonlyFields = ["approved"];
  override extra = 1;
  override minNum = 0;
  override maxNum = 20;
  override canDelete = true;
}

class RevisionNoteInline extends StackedInline {
  override model = RevisionNoteModel;
  override fkName = "article";
  override exclude = ["internalCode"];
  override extra = 1;
  override verboseName = "Revision Note";
  override verboseNamePlural = "Revision Notes";
}

class ArticleAdmin extends ModelAdmin {
  override inlines = [CommentInline, RevisionNoteInline];
}

admin.site.register(ArticleModel, ArticleAdmin);
```

Supported `InlineModelAdmin` options: `model`, `fkName` (auto-detected when the
child has a single `ForeignKey` to the parent), `fields`, `exclude`,
`readonlyFields`, `extra`, `minNum`, `maxNum`, `canDelete`, `verboseName`,
`verboseNamePlural`, `ordering`, `classes`, and permission hooks
(`hasViewPermission`, `hasAddPermission`, `hasChangePermission`,
`hasDeletePermission`). Dynamic "+ Add another" rows are rendered server-side
via DTL templates (`admin/edit_inline/tabular.html` and
`admin/edit_inline/stacked.html`) and swapped in with locally vendored HTMX.

### Custom Actions

Add bulk actions for the list view:

```typescript
import type { DatabaseBackend } from "@alexi/core/db";
import { ModelAdmin } from "@alexi/core/admin";
import { ArticleModel } from "./models.ts";

class ArticleAdmin extends ModelAdmin {
  override actions = [
    "delete_selected",
    "publish_selected",
    "archive_selected",
  ];

  async publishSelected(
    ids: unknown[],
    backend: DatabaseBackend,
  ): Promise<number> {
    // Return the number of affected objects
    const qs = ArticleModel.objects.using(backend).filter({ id__in: ids });
    const articles = await qs.fetch();
    for (const a of articles.array() as ArticleModel[]) {
      a.status.set("published");
      await a.save();
    }
    return articles.array().length;
  }
}
```

The built-in `delete_selected` action is always available.

## Registration Methods

### Direct Registration (Recommended)

```typescript
import { admin } from "@alexi/core/admin";
import { ArticleModel } from "./models.ts";

admin.site.register(ArticleModel, ArticleAdmin);
```

### Decorator Registration

`@register(Model)` defaults to `admin.site` (mirroring Django's
`@admin.register(Model)`). Pass a second argument only when targeting a custom
`AdminSite`:

```typescript
import { ModelAdmin, register } from "@alexi/core/admin";
import { ArticleModel } from "./models.ts";

@register(ArticleModel)
export class ArticleAdmin extends ModelAdmin {
  override listDisplay = ["title", "status"];
}
```

### Simple Registration (Default `ModelAdmin`)

```typescript
admin.site.register(ArticleModel);
```

## `ModelAdmin` Methods & Lifecycle Hooks

These methods are called by the admin views and can be overridden for custom
behavior.

### Queryset Methods

```typescript
class ArticleAdmin extends ModelAdmin {
  // Override base queryset — only show non-deleted articles
  override getQueryset() {
    return ArticleModel.objects.filter({ isDeleted: false });
  }
}
```

| Method                             | Description                                                            |
| ---------------------------------- | ---------------------------------------------------------------------- |
| `getQueryset()`                    | Base queryset for the list view. Override to restrict visible objects. |
| `getSearchResults(qs, query)`      | Apply `icontains` OR search across `searchFields`.                     |
| `getFilteredQueryset(qs, params)`  | Apply sidebar filter params from URL search params.                    |
| `getOrderedQueryset(qs, ordering)` | Apply ordering (from URL param or `this.ordering`).                    |
| `paginate(qs, page, pageSize?)`    | Paginate queryset; returns `PaginationResult`.                         |

### `PaginationResult`

```typescript
interface PaginationResult<T extends Model> {
  objects: T[]; // Current page objects
  totalCount: number; // Total matching objects
  currentPage: number;
  totalPages: number;
  hasPrevious: boolean;
  hasNext: boolean;
}
```

### Form Validation

```typescript
class ArticleAdmin extends ModelAdmin {
  override validateForm(
    data: Record<string, unknown>,
  ): { valid: boolean; errors: Record<string, string[]> } {
    // Call base validation first (required fields, maxLength, type checks)
    const result = super.validateForm(data);

    // Add custom rules
    if (data.status === "published" && !data.publishedAt) {
      result.errors.publishedAt = [
        "Published articles must have a publish date.",
      ];
      result.valid = false;
    }

    return result;
  }
}
```

Built-in validation checks:

- Required fields (not blank, no default)
- `CharField`: `maxLength`
- `IntegerField`: must be a whole number
- `FloatField` / `DecimalField`: must be a number
- `DateField` / `DateTimeField`: must be a valid date

### Permission Methods

Override to restrict access per-model or per-object:

```typescript
class ArticleAdmin extends ModelAdmin {
  override hasViewPermission(_request?: unknown, _obj?: Model): boolean {
    return true; // Default: allow all authenticated admins
  }

  override hasAddPermission(_request?: unknown): boolean {
    return true;
  }

  override hasChangePermission(_request?: unknown, _obj?: Model): boolean {
    return true;
  }

  override hasDeletePermission(_request?: unknown, _obj?: Model): boolean {
    return true;
  }
}
```

> **Note:** All admin views require an authenticated admin user
> (`isAdmin: true`). The permission methods above provide additional model-level
> and object-level control on top of authentication.

## Authentication & CSRF Protection

`@alexi/core/admin` delegates authentication and CSRF handling to
`@alexi/core/auth` and `@alexi/core/middleware`:

1. User visits `/admin/login/` (which sets a CSRF cookie and renders
   `{% csrf_token %}` in the login form).
2. User submits credentials (`POST /admin/login/`). The server verifies the CSRF
   token and validates credentials against `AUTH_USER_MODEL` (an `AbstractUser`
   subclass from `@alexi/core/auth`).
3. On success, the server issues a signed HS256 JWT via `createTokenPair()` and
   sets it in an `HttpOnly` `adminToken` cookie, then safely redirects to the
   requested same-origin path (or `/admin/`).
4. On every admin request, the auth guard checks `getRequestUser(request)` from
   `@alexi/core/auth` (populated by `AuthenticationMiddleware` / session auth if
   configured) or verifies the `Authorization: Bearer <token>` header /
   `adminToken` `HttpOnly` cookie cryptographically with `verifyToken()` using
   `SECRET_KEY`. Unverified tokens are never accepted.
5. Every state-changing admin action — including `POST /admin/logout/`, object
   add/edit/delete, and bulk actions — requires a valid CSRF token.

## URL Reversal

Use `admin.site.reverse()` to generate admin URLs:

```typescript
import { admin } from "@alexi/core/admin";

// Dashboard
admin.site.reverse("admin:index");
// → "/admin/"

// Change list
admin.site.reverse("admin:article_changelist");
// → "/admin/article/"

// Add form
admin.site.reverse("admin:article_add");
// → "/admin/article/add/"

// Edit form
admin.site.reverse("admin:article_change", { id: "42" });
// → "/admin/article/42/"

// Delete confirmation
admin.site.reverse("admin:article_delete", { id: "42" });
// → "/admin/article/42/delete/"
```

URL name format: `"admin:<modelname>_<action>"` where `<modelname>` is the
lowercase model class name.

## Full Example

```typescript
// src/blog/admin.ts (auto-discovered by AdminConfig.ready())
import type { DatabaseBackend } from "@alexi/core/db";
import { admin, ModelAdmin, register, TabularInline } from "@alexi/core/admin";
import {
  ArticleModel,
  CategoryModel,
  CommentModel,
  UserModel,
} from "./models.ts";

// Simple registration
admin.site.register(CategoryModel);

// Inline child model
class CommentInline extends TabularInline {
  override model = CommentModel;
  override fields = ["author", "body", "approved"];
  override extra = 1;
}

// Detailed registration
class UserAdmin extends ModelAdmin {
  override listDisplay = [
    "id",
    "email",
    "firstName",
    "lastName",
    "isActive",
    "dateJoined",
  ];
  override searchFields = ["email", "firstName", "lastName"];
  override listFilter = ["isActive", "isStaff"];
  override ordering = ["-dateJoined"];
  override readonlyFields = ["id", "dateJoined", "lastLogin"];

  override fieldsets = [
    {
      name: "Account",
      fields: ["email", "isActive"],
    },
    {
      name: "Personal Info",
      fields: ["firstName", "lastName"],
    },
    {
      name: "Permissions",
      fields: ["isStaff", "isAdmin"],
      collapsed: true,
    },
  ];
}

admin.site.register(UserModel, UserAdmin);

@register(ArticleModel)
export class ArticleAdmin extends ModelAdmin {
  override listDisplay = [
    "id",
    "title",
    "author",
    "status",
    "publishedAt",
    "createdAt",
  ];
  override listDisplayLinks = ["title"];
  override searchFields = ["title", "body", "excerpt"];
  override listFilter = ["status", "category"];
  override ordering = ["-createdAt"];
  override listPerPage = 20;
  override inlines = [CommentInline];

  override fieldsets = [
    {
      name: null,
      fields: ["title", "slug"],
    },
    {
      name: "Content",
      fields: ["body", "excerpt"],
      classes: ["wide"],
    },
    {
      name: "Publishing",
      fields: ["status", "publishedAt", "author"],
    },
  ];

  override readonlyFields = ["slug", "createdAt", "updatedAt"];
  override actions = ["delete_selected", "publish_selected"];

  async publishSelected(
    ids: unknown[],
    backend: DatabaseBackend,
  ): Promise<number> {
    const articles = await ArticleModel.objects
      .using(backend)
      .filter({ id__in: ids })
      .fetch();
    for (const a of articles.array() as ArticleModel[]) {
      a.status.set("published");
      await a.save();
    }
    return articles.array().length;
  }
}
```

```typescript
// project/urls.ts
import { include, path } from "@alexi/core/urls";
import { admin } from "@alexi/core/admin";

export const urlpatterns = [
  path("admin/", include(admin.site.urls)),
];
```

## Best Practices

1. **Use `admin.site` and `admin.ts` autodiscovery** — Register models in each
   app's `admin.ts` and let `AdminConfig.ready()` discover them automatically.

2. **Use `listDisplay`** — Always specify columns explicitly; the default shows
   all fields which can be overwhelming for wide models.

3. **Add `searchFields`** — Enable search for models with many records.

4. **Set `ordering`** — Use sensible defaults (usually `["-createdAt"]`).

5. **Group with `fieldsets`** — Organize complex forms into logical sections.

6. **Keep `listPerPage` reasonable** — 20–50 is a good range for performance.

7. **Use `readonlyFields`** — Protect auto-generated values like `id`,
   `createdAt`, `updatedAt`.

8. **Override `validateForm`** — Call `super.validateForm(data)` first, then add
   your business rules.

9. **Set a strong `SECRET_KEY`** — Always configure `SECRET_KEY` in production
   so HS256 JWT tokens and CSRF protections are cryptographically verified.
