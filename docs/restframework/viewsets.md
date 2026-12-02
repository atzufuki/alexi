# Views & ViewSets

Alexi REST Framework mirrors Django REST Framework's full class-based view and
ViewSet hierarchy, giving you everything from low-level `APIView` handlers to
full CRUD `ModelViewSet`s with minimal boilerplate.

## Class Hierarchy

```
APIView
├── ViewSet                           (ViewSetMixin + APIView)
└── GenericAPIView                    (ORM queryset, lookup, filter, pagination)
    ├── ListAPIView / CreateAPIView / RetrieveAPIView / UpdateAPIView / DestroyAPIView
    ├── ListCreateAPIView / RetrieveUpdateAPIView / RetrieveDestroyAPIView / RetrieveUpdateDestroyAPIView
    └── GenericViewSet                (ViewSetMixin + GenericAPIView — no default CRUD)
        ├── ReadOnlyModelViewSet      (ListModelMixin + RetrieveModelMixin)
        └── ModelViewSet              (List + Create + Retrieve + Update + Destroy mixins)
```

- **`APIView`** — Base class handling authentication, permissions, throttling,
  content negotiation, parsers, versioning, and centralized `APIException`
  handling. Mount directly in `urls.ts` with `MyView.asView()`.
- **`GenericAPIView`** — Adds ORM `model`, `serializerClass`, `getQueryset()`,
  `getObject()`, `filterBackends`, and `paginationClass`. Compose with
  `ListModelMixin`, `CreateModelMixin`, `RetrieveModelMixin`,
  `UpdateModelMixin`, and `DestroyModelMixin`, or subclass concrete generic
  views like `ListCreateAPIView` and `RetrieveUpdateDestroyAPIView`.
- **`GenericViewSet`** — Combines `ViewSetMixin` with `GenericAPIView` without
  exposing any default CRUD actions until you compose mixins.
- **`ReadOnlyModelViewSet`** — Composes only `ListModelMixin` and
  `RetrieveModelMixin` onto `GenericViewSet` directly, so write methods
  (`create`, `update`, `partialUpdate`, `destroy`) are never inherited or
  routed.
- **`ModelViewSet`** — Full CRUD (`list`, `create`, `retrieve`, `update`,
  `partialUpdate`, `destroy`).

### Request Lifecycle Order

Every `APIView` and `ViewSet` runs initial checks in DRF's strict order:

1. `performAuthentication(context)` — runs `authenticationClasses`
2. `checkPermissions(context)` — runs `permissionClasses`
3. `checkThrottles(context)` — runs `throttleClasses`

## `APIView` & Concrete Generic Views

For custom endpoints that do not map to a full resource ViewSet, subclass
`APIView` (or concrete generic views like `ListCreateAPIView`) and mount with
`.asView()`:

```typescript
import {
  APIView,
  IsAuthenticated,
  JWTAuthentication,
  ListCreateAPIView,
  NotFound,
  status,
} from "@alexi/restframework";
import type { APIViewContext } from "@alexi/restframework";
import { path } from "@alexi/core/urls";
import { ArticleModel } from "./models.ts";
import { ArticleSerializer } from "./serializers.ts";

export class HealthView extends APIView {
  override async get(_context: APIViewContext): Promise<Response> {
    return Response.json({ status: "ok" }, { status: status.HTTP_200_OK });
  }
}

export class ArticleListCreateView extends ListCreateAPIView {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;
  override authenticationClasses = [JWTAuthentication];
  override permissionClasses = [IsAuthenticated];
}

export const urlpatterns = [
  path("api/health/", HealthView.asView(), { name: "api-health" }),
  path("api/articles/", ArticleListCreateView.asView(), {
    name: "article-list-create",
  }),
];
```

## `ModelViewSet`

`ModelViewSet` combines all standard CRUD operations into a single class:

```typescript
import { ModelViewSet } from "@alexi/restframework";
import { TodoModel } from "./models.ts";
import { TodoSerializer } from "./serializers.ts";

export class TodoViewSet extends ModelViewSet {
  override model = TodoModel;
  override serializerClass = TodoSerializer;
}
```

This single class provides:

| Method | Endpoint          | Action          | Description             |
| ------ | ----------------- | --------------- | ----------------------- |
| GET    | `/api/todos/`     | `list`          | List all todos          |
| POST   | `/api/todos/`     | `create`        | Create a new todo       |
| GET    | `/api/todos/:id/` | `retrieve`      | Get a single todo       |
| PUT    | `/api/todos/:id/` | `update`        | Replace a todo          |
| PATCH  | `/api/todos/:id/` | `partialUpdate` | Partially update a todo |
| DELETE | `/api/todos/:id/` | `destroy`       | Delete a todo           |

### Required Properties

| Property          | Type               | Description          |
| ----------------- | ------------------ | -------------------- |
| `model`           | `ModelWithManager` | The ORM model class  |
| `serializerClass` | `SerializerClass`  | The serializer class |

### Optional Properties (`camelCase`)

| Property                | Type                     | Default             | Description                           |
| ----------------------- | ------------------------ | ------------------- | ------------------------------------- |
| `backend`               | `DatabaseBackend`        | —                   | Explicit database backend to use      |
| `lookupField`           | `string`                 | `"id"`              | Model field used for object lookup    |
| `lookupUrlKwarg`        | `string`                 | `"id"`              | URL parameter name for object lookup  |
| `authenticationClasses` | `AuthenticationClass[]`  | `[]`                | Authentication classes                |
| `permissionClasses`     | `PermissionClass[]`      | `[]`                | Permission classes                    |
| `throttleClasses`       | `ThrottleClass[]`        | `[]`                | Rate-limiting throttle classes        |
| `throttleRates`         | `Record<string, string>` | —                   | Throttle rate map (e.g. `"100/hour"`) |
| `paginationClass`       | `PaginationClass`        | —                   | Pagination class                      |
| `rendererClasses`       | `RendererClass[]`        | `[JSONRenderer]`    | Response renderer classes             |
| `parserClasses`         | `ParserClass[]`          | JSON/Form/MultiPart | Request body parser classes           |
| `versioningClass`       | `VersioningClass`        | —                   | API versioning strategy               |
| `versioningConfig`      | `VersioningConfig`       | —                   | Versioning options                    |
| `filterBackends`        | `FilterBackend[]`        | `[]`                | Filter backends to apply              |
| `filtersetFields`       | `string[]`               | —                   | Fields allowed for filtering          |
| `orderingFields`        | `string[]`               | —                   | Fields allowed for ordering           |
| `searchFields`          | `string[]`               | —                   | Fields for text search                |
| `ordering`              | `string[]`               | —                   | Default ordering                      |

## Registering ViewSets with a Router

Use `DefaultRouter` (or `SimpleRouter`) to automatically generate URL patterns
and mount them with `include()` from `@alexi/core/urls`:

```typescript
import { DefaultRouter } from "@alexi/restframework";
import { include, path } from "@alexi/core/urls";
import { ArticleViewSet, TodoViewSet } from "./viewsets.ts";

const router = new DefaultRouter();
router.register("todos", TodoViewSet);
router.register("articles", ArticleViewSet);

export const urlpatterns = [
  path("api/", include(router.urls)),
];
```

You can also bind specific actions manually with `ViewSet.asView()`:

```typescript
export const urlpatterns = [
  path(
    "api/todos/",
    TodoViewSet.asView({ GET: "list", POST: "create" }),
    { name: "todo-list" },
  ),
];
```

## `ReadOnlyModelViewSet` & Composable `GenericViewSet`

For read-only endpoints, subclass `ReadOnlyModelViewSet`:

```typescript
import { ReadOnlyModelViewSet } from "@alexi/restframework";
import { ArticleModel } from "./models.ts";
import { ArticleSerializer } from "./serializers.ts";

export class PublicArticleViewSet extends ReadOnlyModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;
}
```

This only exposes:

| Method | Endpoint             | Action     |
| ------ | -------------------- | ---------- |
| GET    | `/api/articles/`     | `list`     |
| GET    | `/api/articles/:id/` | `retrieve` |

To expose a custom subset of actions (for example, list + create only), compose
mixins onto `GenericViewSet`:

```typescript
import {
  CreateModelMixin,
  GenericViewSet,
  ListModelMixin,
} from "@alexi/restframework";
import { NoteModel } from "./models.ts";
import { NoteSerializer } from "./serializers.ts";

export class CreateListNoteViewSet
  extends CreateModelMixin(ListModelMixin(GenericViewSet)) {
  override model = NoteModel;
  override serializerClass = NoteSerializer;
}
```

## Exceptions (`APIException`) & `status` Constants

Throw structured `APIException` subclasses anywhere inside a view, ViewSet,
permission, or serializer — `APIView` catches them and formats a consistent JSON
error response with the right HTTP status code:

| Exception              | HTTP Status | Typical Use                               |
| ---------------------- | ----------- | ----------------------------------------- |
| `APIException`         | `500`       | Base class for custom API exceptions      |
| `ValidationError`      | `400`       | Invalid input payload or field errors     |
| `ParseError`           | `400`       | Malformed request body                    |
| `AuthenticationFailed` | `401`       | Invalid credentials or expired token      |
| `NotAuthenticated`     | `401`       | Missing authentication credentials        |
| `PermissionDenied`     | `403`       | Authenticated user lacks permission       |
| `NotFound`             | `404`       | Requested resource does not exist         |
| `MethodNotAllowed`     | `405`       | HTTP method not permitted on endpoint     |
| `NotAcceptable`        | `406`       | Requested `Accept` media type unavailable |
| `UnsupportedMediaType` | `415`       | Unsupported request `Content-Type`        |
| `Throttled`            | `429`       | Rate limit exceeded (sets `Retry-After`)  |

Use `status.HTTP_*` constants (also exported individually as `HTTP_200_OK`,
`HTTP_201_CREATED`, etc.) instead of magic numbers:

```typescript
import {
  ModelViewSet,
  NotFound,
  PermissionDenied,
  status,
  ValidationError,
} from "@alexi/restframework";
import type { ViewSetContext } from "@alexi/restframework";

export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;

  override async retrieve(context: ViewSetContext): Promise<Response> {
    const article = await this.getObject(context);
    if (!article) {
      throw new NotFound("Article not found.");
    }
    if (
      article.isPrivate.get() && article.authorId.get() !== context.user?.id
    ) {
      throw new PermissionDenied("You do not have access to this article.");
    }
    const serializer = this.getSerializer({ instance: article });
    return Response.json(await serializer.data, { status: status.HTTP_200_OK });
  }
}
```

## Custom Actions

Add custom endpoints to your ViewSet using the `@action` decorator:

```typescript
import { action, ModelViewSet, status } from "@alexi/restframework";
import type { ViewSetContext } from "@alexi/restframework";

export class TodoViewSet extends ModelViewSet {
  override model = TodoModel;
  override serializerClass = TodoSerializer;

  @action({ detail: true, methods: ["POST"] })
  async toggle(context: ViewSetContext): Promise<Response> {
    const todo = await this.getObject(context);
    todo.completed.set(!todo.completed.get());
    await todo.save();

    const serializer = this.getSerializer({ instance: todo });
    const data = await serializer.toRepresentation(todo);
    return Response.json(data, { status: status.HTTP_200_OK });
  }

  @action({ detail: false, methods: ["POST"] })
  async markAllComplete(context: ViewSetContext): Promise<Response> {
    const queryset = await this.getQueryset(context);
    await queryset.update({ completed: true });
    return Response.json({ success: true });
  }
}
```

### Action Options

| Option                  | Type                    | Description                                                                                                      |
| ----------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `detail`                | `boolean`               | `true` for instance actions (`/todos/:id/toggle/`), `false` for collection actions (`/todos/mark_all_complete/`) |
| `methods`               | `HttpMethod[]`          | Allowed HTTP methods (`"GET"`, `"POST"`, `"PUT"`, `"PATCH"`, `"DELETE"`)                                         |
| `permissionClasses`     | `PermissionClass[]`     | Optional per-action permission override                                                                          |
| `authenticationClasses` | `AuthenticationClass[]` | Optional per-action authentication override                                                                      |

### Generated URLs

- `detail: true` → `/api/todos/:id/toggle/`
- `detail: false` → `/api/todos/mark_all_complete/`

## Customizing Queryset

Override `getQueryset()` to customize which objects are returned:

```typescript
import type { QuerySet } from "@alexi/core/db";
import { ModelViewSet } from "@alexi/restframework";
import type { ViewSetContext } from "@alexi/restframework";

export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;

  override async getQueryset(
    context: ViewSetContext,
  ): Promise<QuerySet<ArticleModel>> {
    const qs = await super.getQueryset(context);

    const url = new URL(context.request.url);
    const categoryId = url.searchParams.get("category_id");

    if (categoryId) {
      return qs.filter({ categoryId: parseInt(categoryId, 10) });
    }

    return qs;
  }
}
```

### User-Based Filtering

Use `getRequestUser()` from `@alexi/core/auth` (or `context.user` populated by
`authenticationClasses`):

```typescript
import type { QuerySet } from "@alexi/core/db";
import { getRequestUser } from "@alexi/core/auth";
import {
  IsAuthenticated,
  JWTAuthentication,
  ModelViewSet,
} from "@alexi/restframework";
import type { ViewSetContext } from "@alexi/restframework";

export class TaskViewSet extends ModelViewSet {
  override model = TaskModel;
  override serializerClass = TaskSerializer;
  override authenticationClasses = [JWTAuthentication];
  override permissionClasses = [IsAuthenticated];

  override async getQueryset(
    context: ViewSetContext,
  ): Promise<QuerySet<TaskModel>> {
    const user = context.user ?? getRequestUser(context.request);
    if (!user) {
      return TaskModel.objects.none();
    }
    return TaskModel.objects.filter({ ownerId: user.id });
  }
}
```

## Customizing Object Retrieval

Override `getObject()` or change `lookupField` / `lookupUrlKwarg`:

```typescript
export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;

  // Use slug instead of id
  override lookupField = "slug";
  override lookupUrlKwarg = "slug";

  override async getObject(context: ViewSetContext): Promise<ArticleModel> {
    const article = await super.getObject(context);

    // Increment view count
    article.viewCount.set(article.viewCount.get() + 1);
    await article.save();

    return article;
  }
}
```

## Customizing Create, Update, Partial Update & Delete

### Custom Create Logic

```typescript
import { getRequestUser } from "@alexi/core/auth";
import type { Serializer } from "@alexi/restframework";

export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;

  override async performCreate(serializer: Serializer): Promise<ArticleModel> {
    const user = getRequestUser(this.request!);
    const data = {
      ...serializer.validatedData,
      authorId: user?.id,
    };

    return await ArticleModel.objects.create(data);
  }
}
```

### Custom Update & Partial Update Logic

```typescript
export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;

  override async partialUpdate(context: ViewSetContext): Promise<Response> {
    return await super.partialUpdate(context);
  }

  override async performUpdate(
    serializer: Serializer,
    instance: ArticleModel,
  ): Promise<ArticleModel> {
    const updated = await serializer.update(instance, serializer.validatedData);
    console.log(`Article ${instance.id.get()} updated`);
    await updated.save();
    return updated;
  }
}
```

### Custom Delete Logic

```typescript
export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;

  override async performDestroy(instance: ArticleModel): Promise<void> {
    // Soft delete instead of hard delete
    instance.deletedAt.set(new Date());
    await instance.save();

    // Or call super for hard delete:
    // await super.performDestroy(instance);
  }
}
```

## Different Serializers per Action

```typescript
import type { SerializerClass } from "@alexi/restframework";

export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;

  override getSerializerClass(): SerializerClass {
    switch (this.action) {
      case "list":
        return ArticleListSerializer;
      case "retrieve":
        return ArticleDetailSerializer;
      case "create":
      case "update":
      case "partialUpdate":
        return ArticleWriteSerializer;
      default:
        return this.serializerClass!;
    }
  }
}
```

## `ViewSetContext`

Every action method receives a `ViewSetContext`:

```typescript
interface ViewSetContext {
  request: Request; // The HTTP request
  params: Record<string, string>; // URL parameters
  action: ActionType; // Current action name (e.g. "list", "partialUpdate")
  user?: {
    id: number | string;
    email?: string;
    isAdmin?: boolean;
    [key: string]: unknown;
  };
  version?: string | null; // API version (if versioningClass is configured)
  allowedMethods?: string[];
}
```

## Full Example

```typescript
import {
  action,
  DefaultRouter,
  IsAuthenticated,
  JWTAuthentication,
  ModelSerializer,
  ModelViewSet,
  OrderingFilter,
  PageNumberPagination,
  QueryParamFilterBackend,
  SearchFilter,
  status,
} from "@alexi/restframework";
import type { ViewSetContext } from "@alexi/restframework";
import {
  AutoField,
  BooleanField,
  CharField,
  DateTimeField,
  Manager,
  Model,
  TextField,
} from "@alexi/core/db";

// Model
export class ProjectModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  description = new TextField({ blank: true });
  isActive = new BooleanField({ default: true });
  createdAt = new DateTimeField({ autoNowAdd: true });
  updatedAt = new DateTimeField({ autoNow: true });

  static objects = new Manager(ProjectModel);
  static override meta = {
    dbTable: "projects",
    ordering: ["-createdAt"],
  };
}

// Serializer
export class ProjectSerializer extends ModelSerializer {
  static override Meta = {
    model: ProjectModel,
    fields: ["id", "name", "description", "isActive", "createdAt", "updatedAt"],
    readOnlyFields: ["id", "createdAt", "updatedAt"],
  };
}

// ViewSet
export class ProjectViewSet extends ModelViewSet {
  override model = ProjectModel;
  override serializerClass = ProjectSerializer;

  // Authentication, permissions & pagination
  override authenticationClasses = [JWTAuthentication];
  override permissionClasses = [IsAuthenticated];
  override paginationClass = PageNumberPagination;

  // Filtering
  override filterBackends = [
    new QueryParamFilterBackend(),
    new OrderingFilter(),
    new SearchFilter(),
  ];
  override filtersetFields = ["id", "isActive"];
  override orderingFields = ["name", "createdAt"];
  override searchFields = ["name", "description"];
  override ordering = ["-createdAt"];

  // Custom action: Archive a project
  @action({ detail: true, methods: ["POST"] })
  async archive(context: ViewSetContext): Promise<Response> {
    const project = await this.getObject(context);
    project.isActive.set(false);
    await project.save();

    return Response.json(
      {
        success: true,
        message: `Project "${project.name.get()}" archived`,
      },
      { status: status.HTTP_200_OK },
    );
  }

  // Custom action: Bulk activate
  @action({ detail: false, methods: ["POST"] })
  async activateAll(context: ViewSetContext): Promise<Response> {
    const queryset = await this.getQueryset(context);
    await queryset.update({ isActive: true });

    return Response.json({ success: true });
  }
}

// Router
const router = new DefaultRouter();
router.register("projects", ProjectViewSet);

export const urlpatterns = router.urls;
```

## File Uploads

ViewSets handle `multipart/form-data` file uploads using the storage backend
configured in `STORAGES` (`@alexi/core/storage`).

### Model with `ImageField`

```typescript
// models.ts
import {
  AutoField,
  CharField,
  ImageField,
  Manager,
  Model,
} from "@alexi/core/db";

export class PostModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  cover = new ImageField({ uploadTo: "covers/", null: true, blank: true });

  static objects = new Manager(PostModel);
  static override meta = { dbTable: "posts" };
}
```

### Serializer

```typescript
// serializers.ts
import { ModelSerializer } from "@alexi/restframework";
import { PostModel } from "./models.ts";

export class PostSerializer extends ModelSerializer {
  static override Meta = {
    model: PostModel,
    fields: ["id", "title", "cover"],
    readOnlyFields: ["id"],
  };
}
```

### ViewSet with File Upload Handling

```typescript
// viewsets.ts
import { getStorage } from "@alexi/core/storage";
import { ModelViewSet, status } from "@alexi/restframework";
import type { ViewSetContext } from "@alexi/restframework";
import { PostModel } from "./models.ts";
import { PostSerializer } from "./serializers.ts";

export class PostViewSet extends ModelViewSet {
  override model = PostModel;
  override serializerClass = PostSerializer;

  override async create(context: ViewSetContext): Promise<Response> {
    const formData = await context.request.formData();

    const data: Record<string, unknown> = {
      title: formData.get("title"),
    };

    const coverFile = formData.get("cover") as File | null;
    if (coverFile && coverFile.size > 0) {
      const storage = getStorage();
      const instance = new PostModel();
      const uploadPath = instance.cover.getUploadPath(coverFile.name);
      data.cover = await storage.save(uploadPath, coverFile);
    }

    const serializer = new PostSerializer({ data });
    if (!serializer.isValid()) {
      return Response.json(
        { errors: serializer.errors },
        { status: status.HTTP_400_BAD_REQUEST },
      );
    }

    const post = await serializer.save();
    return Response.json(
      await new PostSerializer({ instance: post }).toRepresentation(post),
      { status: status.HTTP_201_CREATED },
    );
  }
}
```

> **Tip:** `FileField` and `ImageField` also support passing a `File` or `Blob`
> directly to `instance.cover.set(file)` and calling `await instance.save()` to
> auto-upload through `STORAGES.default`. See
> [File Storage](../storage/storage.md) and [Models](../db/models.md).

### HTML Form

```html
<form method="POST" action="/api/posts/" enctype="multipart/form-data">
  {% csrf_token %}
  <input type="text" name="title" required />
  <input type="file" name="cover" accept="image/*" />
  <button type="submit">Create Post</button>
</form>
```

### Serving Uploaded Files

Use `mediaFilesMiddleware` from `@alexi/core/staticfiles` or stream from
`getStorage()` in a custom view. See [File Storage](../storage/storage.md) for a
complete example.
