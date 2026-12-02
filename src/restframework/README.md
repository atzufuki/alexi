# @alexi/restframework

Django REST Framework-aligned toolkit for **Alexi** (`@alexi/core`), written in
pure TypeScript.

Provides `APIView`, `GenericAPIView`, composable model mixins, `ViewSet` /
`ModelViewSet` / `ReadOnlyModelViewSet`, `Serializer` / `ModelSerializer`,
`SimpleRouter` / `DefaultRouter`, authentication, permissions, throttling,
pagination, filtering, versioning, parsers, content negotiation renderers, and
built-in **OpenAPI 3.1** schema generation with **Swagger UI** and **Scalar**
docs views.

## Installation

```bash
deno add jsr:@alexi/core jsr:@alexi/restframework
```

## Exported Subpaths

All symbols are re-exported from the root `@alexi/restframework` entrypoint, or
can be imported from focused subpaths:

| Subpath                               | Contents                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `@alexi/restframework`                | Full re-export (`RestFrameworkConfig`, views, viewsets, serializers, routers, filters, permissions, ...) |
| `@alexi/restframework/views`          | `APIView`, `GenericAPIView`, model mixins, concrete generic views (`ListCreateAPIView`, etc.)            |
| `@alexi/restframework/viewsets`       | `ViewSet`, `GenericViewSet`, `ModelViewSet`, `ReadOnlyModelViewSet`, `@action`, `ViewSetMixin`           |
| `@alexi/restframework/serializers`    | `Serializer`, `ModelSerializer`, serializer fields (`CharField`, `PrimaryKeyRelatedField`, etc.)         |
| `@alexi/restframework/routers`        | `SimpleRouter` and `DefaultRouter` automatic ViewSet URL generation                                      |
| `@alexi/restframework/authentication` | `BaseAuthentication`, `JWTAuthentication`, `SessionAuthentication`                                       |
| `@alexi/restframework/parsers`        | `BaseParser`, `JSONParser`, `FormParser`, `MultiPartParser`                                              |
| `@alexi/restframework/exceptions`     | `APIException`, `ValidationError`, `NotFound`, `PermissionDenied`, `Throttled`, `exceptionHandler`       |
| `@alexi/restframework/status`         | HTTP status constants (`HTTP_200_OK`, `HTTP_201_CREATED`, `HTTP_404_NOT_FOUND`, ...) and range helpers   |
| `@alexi/restframework/schema`         | OpenAPI 3.1 `SchemaGenerator`, `@extendSchema`, `OpenAPIView`, `SwaggerUIView`, `ScalarDocsView`         |

## Quick Example

All public APIs follow consistent `camelCase` naming (`serializerClass`,
`authenticationClasses`, `permissionClasses`, `filterBackends`, `lookupField`,
`asView()`):

```ts
import { include, path } from "@alexi/core/urls";
import {
  action,
  APIView,
  DefaultRouter,
  IsAuthenticated,
  JWTAuthentication,
  ModelSerializer,
  ModelViewSet,
  OrderingFilter,
  PageNumberPagination,
  QueryParamFilterBackend,
  SearchFilter,
  type ViewSetContext,
} from "@alexi/restframework";
import { TodoModel } from "./models.ts";

export class TodoSerializer extends ModelSerializer {
  static override meta = {
    model: TodoModel,
    fields: ["id", "title", "completed"],
    readOnlyFields: ["id"],
  };
}

export class TodoViewSet extends ModelViewSet {
  override model = TodoModel;
  override serializerClass = TodoSerializer;
  override authenticationClasses = [JWTAuthentication];
  override permissionClasses = [IsAuthenticated];
  override paginationClass = PageNumberPagination;

  override filterBackends = [
    new QueryParamFilterBackend(),
    new OrderingFilter(),
    new SearchFilter(),
  ];
  override filtersetFields = ["id", "completed"];
  override orderingFields = ["id", "title"];
  override searchFields = ["title"];

  @action({ detail: true, methods: ["POST"] })
  async complete(context: ViewSetContext): Promise<Response> {
    const todo = await this.getObject(context);
    todo.completed.set(true);
    await todo.save({ updateFields: ["completed"] });
    return Response.json(await new TodoSerializer({ instance: todo }).data);
  }
}

export class HealthView extends APIView {
  override async get(): Promise<Response> {
    return Response.json({ status: "ok" });
  }
}

const router = new DefaultRouter();
router.register("todos", TodoViewSet);

export const urlpatterns = [
  path("api/health/", HealthView.asView(), { name: "api-health" }),
  path("api/", include(router.urls)),
];
```

## OpenAPI 3.1 Schema & Interactive Docs

Mount `OpenAPIView` alongside `SwaggerUIView` and/or `ScalarDocsView` from
`@alexi/restframework/schema`:

```ts
import { include, path } from "@alexi/core/urls";
import { DefaultRouter } from "@alexi/restframework";
import {
  OpenAPIView,
  ScalarDocsView,
  SwaggerUIView,
} from "@alexi/restframework/schema";
import { TodoViewSet } from "./viewsets.ts";

const router = new DefaultRouter();
router.register("todos", TodoViewSet);

export const urlpatterns = [
  path("api/", include([...router.urls])),
  path(
    "api/schema/",
    OpenAPIView.asView({
      title: "Todo API",
      version: "1.0.0",
      description: "REST API for managing todos.",
      router,
      prefix: "/api",
    }),
  ),
  path(
    "api/docs/",
    SwaggerUIView.asView({
      schemaUrl: "/api/schema/",
      title: "Todo API — Swagger UI",
    }),
  ),
  path(
    "api/scalar/",
    ScalarDocsView.asView({
      schemaUrl: "/api/schema/",
      title: "Todo API — Scalar",
    }),
  ),
];
```

You can also generate an OpenAPI 3.1.0 document programmatically with
`SchemaGenerator` for CI or build scripts:

```ts
import { SchemaGenerator } from "@alexi/restframework/schema";

const spec = new SchemaGenerator({
  title: "Todo API",
  version: "1.0.0",
  router,
  prefix: "/api",
}).getSchema();
```

## Documentation

- [REST Framework ViewSets](https://github.com/atzufuki/alexi/blob/main/docs/restframework/viewsets.md)
- [REST Framework Serializers](https://github.com/atzufuki/alexi/blob/main/docs/restframework/serializers.md)
- [REST Framework Filtering](https://github.com/atzufuki/alexi/blob/main/docs/restframework/filtering.md)
- [OpenAPI 3.1 Schema & Interactive Docs](https://github.com/atzufuki/alexi/blob/main/docs/restframework/schema.md)
- [Authentication](https://github.com/atzufuki/alexi/blob/main/docs/auth/authentication.md)
- [Upgrading from 0.53.x to 0.60.0](https://github.com/atzufuki/alexi/blob/main/docs/upgrading-to-0.60.md)

## License

MIT — see [LICENSE](https://github.com/atzufuki/alexi/blob/main/LICENSE) on
[GitHub](https://github.com/atzufuki/alexi).
