# OpenAPI 3.1 Schema Generation & Interactive Docs

`@alexi/restframework/schema` provides built-in OpenAPI 3.1.0 schema
introspection and interactive API documentation views inspired by
`drf-spectacular`.

## Quick Start

Mount `OpenAPIView` alongside `SwaggerUIView` and/or `ScalarDocsView` in your
`urls.ts`:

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

You can also introspect a full `urlpatterns` array (including `include()`,
`router.urls`, and standalone `APIView` / `GenericAPIView` routes) using a lazy
provider function:

```ts
export const urlpatterns = [
  path("api/", include([...router.urls])),
  path("api/health/", HealthView.asView(), { name: "health" }),
  path(
    "api/schema/",
    OpenAPIView.asView({
      title: "My API",
      version: "1.0.0",
      patterns: () => urlpatterns,
    }),
  ),
];
```

## Programmatic Schema Generation

Use `SchemaGenerator` directly to generate an OpenAPI 3.1.0 document object (for
example, to export `openapi.json` during CI or build steps):

```ts
import { SchemaGenerator } from "@alexi/restframework/schema";

const generator = new SchemaGenerator({
  title: "My API",
  version: "1.0.0",
  router,
  prefix: "/api",
});

const spec = generator.getSchema();
console.log(JSON.stringify(spec, null, 2));
```

## What Is Automatically Introspected

- **Routers & URL Patterns:** `SimpleRouter`, `DefaultRouter`, `path()`
  converters (`<int:id>`, `<uuid:pk>`, `<slug:slug>`), legacy `:param`,
  `rePath()` named groups, `include()`, and `lazyChildren`.
- **Views & ViewSets:** `ModelViewSet`, `ReadOnlyModelViewSet`,
  `GenericViewSet`, `ViewSet`, `APIView`, `GenericAPIView`, concrete generic
  views (`ListCreateAPIView`, `RetrieveUpdateDestroyAPIView`, etc.), and custom
  `@action` methods (`detail: true` and `detail: false`).
- **Path Parameters:** Automatically respects `lookupUrlKwarg` / `lookupField`
  and infers parameter types from model/serializer fields or URL converters.
- **Query Parameters:** Automatically extracts filter parameters from
  `QueryParamFilterBackend` (`filtersetFields`), `SearchFilter`
  (`searchFields`), `OrderingFilter` (`orderingFields`), pagination parameters
  from `PageNumberPagination`, `LimitOffsetPagination`, and `CursorPagination`,
  and versioning parameters from `QueryParameterVersioning`.
- **Paginated Responses:** Wraps list responses in a reusable
  `Paginated<Name>List` schema (`count`, `next`, `previous`, `results`) whenever
  `paginationClass` is configured.
- **Authentication & Permissions:** Maps `JWTAuthentication` (`jwtAuth` HTTP
  bearer), `SessionAuthentication` (`cookieAuth` cookie API key), and custom
  authenticators to `components.securitySchemes` and per-operation `security`
  requirements (respecting `AllowAny`, `IsAuthenticated`, `IsAdminUser`, and
  `IsAuthenticatedOrReadOnly`).
- **Serializers & Fields:** Inspects `Serializer`, `ModelSerializer`, nested
  serializers (single & `many: true`), `Patched<Name>` partial-update schemas
  for `PATCH`, `required`, `readOnly`, `writeOnly`, `allowNull` (OpenAPI 3.1
  type arrays / `anyOf`), `minLength`/`maxLength`, `minValue`/`maxValue`,
  `choices` (`enum`), `ListField`, `PrimaryKeyRelatedField`, `FileField`,
  `ImageField`, `JSONField`, and `SerializerMethodField`.

## Customizing Operations with `@extendSchema`

Decorate a View/ViewSet class or individual action/handler method with
`@extendSchema(...)` to customize metadata, request/response schemas,
parameters, security, or exclusion:

```ts
import { action, ModelViewSet } from "@alexi/restframework";
import { extendSchema } from "@alexi/restframework/schema";

@extendSchema({ tags: ["Articles"] })
class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;

  @action({ detail: true, methods: ["POST"] })
  @extendSchema({
    summary: "Publish an article",
    description: "Transitions a draft article to published status.",
    request: PublishInputSerializer,
    responses: { 200: ArticleSerializer },
  })
  async publish(context: ViewSetContext): Promise<Response> {
    // ...
  }
}
```
