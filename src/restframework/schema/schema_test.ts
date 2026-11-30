/**
 * Comprehensive unit tests for OpenAPI 3.1 schema generation and interactive
 * documentation views (`@alexi/restframework/schema`).
 *
 * Validates:
 * - OpenAPI 3.1.0 document structure, refs, operationIds, and JSON Schema 2020-12 nullability
 * - Full CRUD ModelViewSet, ReadOnlyModelViewSet, GenericViewSet, and plain ViewSet
 * - Custom `@action` (detail & collection) and `@extendSchema` overrides / exclusions
 * - `SimpleRouter`, `DefaultRouter`, `URLPattern` trees (`include`, `rePath`, converters)
 * - Standalone `APIView`, `GenericAPIView`, and concrete generic views
 * - Serializer & ModelSerializer field types, constraints, choices, and nested serializers
 * - Filter backends (`QueryParamFilterBackend`, `SearchFilter`, `OrderingFilter`)
 * - Pagination (`PageNumberPagination`, `LimitOffsetPagination`, `CursorPagination`)
 * - Authentication & permission security schemes (`JWTAuthentication`, `SessionAuthentication`, custom)
 * - `OpenAPIView`, `SwaggerUIView`, and `ScalarDocsView`
 *
 * @module @alexi/restframework/schema/schema_test
 */

import {
  assertEquals,
  assertExists,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import {
  AutoField,
  BooleanField as ModelBooleanField,
  CharField as ModelCharField,
  DateTimeField as ModelDateTimeField,
  ForeignKey,
  IntegerField as ModelIntegerField,
  Manager,
  Model,
  OnDelete,
  TextField as ModelTextField,
  UUIDField as ModelUUIDField,
} from "@alexi/core/db";
import {
  include,
  path,
  rePath,
  resolve,
  type URLPattern,
} from "@alexi/core/urls";
import {
  type AuthenticatedUser,
  BaseAuthentication,
  JWTAuthentication,
  SessionAuthentication,
} from "../authentication/mod.ts";
import {
  OrderingFilter,
  QueryParamFilterBackend,
  SearchFilter,
} from "../filters/mod.ts";
import {
  CursorPagination,
  LimitOffsetPagination,
  PageNumberPagination,
} from "../pagination/mod.ts";
import {
  AllowAny,
  IsAdminUser,
  IsAuthenticated,
  IsAuthenticatedOrReadOnly,
} from "../permissions/mod.ts";
import {
  BrowsableAPIRenderer,
  CSVRenderer,
  JSONRenderer,
} from "../renderers/mod.ts";
import { DefaultRouter, SimpleRouter } from "../routers/mod.ts";
import {
  BooleanField,
  CharField,
  ChoiceField,
  DateField,
  DateTimeField,
  EmailField,
  FileField,
  FloatField,
  ImageField,
  IntegerField,
  JSONField,
  ListField,
  ModelSerializer,
  PrimaryKeyRelatedField,
  Serializer,
  SerializerMethodField,
  TextField,
  URLField,
  UUIDField,
} from "../serializers/mod.ts";
import { QueryParameterVersioning } from "../versioning/mod.ts";
import {
  APIView,
  type APIViewContext,
  ListCreateAPIView,
  RetrieveUpdateDestroyAPIView,
} from "../views/mod.ts";
import {
  action,
  ModelViewSet,
  ReadOnlyModelViewSet,
  type SerializerClass,
  ViewSet,
  type ViewSetContext,
} from "../viewsets/mod.ts";
import {
  extendSchema,
  type OpenAPIDocument,
  type OpenAPIParameter,
  type OpenAPISecurityScheme,
  OpenAPIView,
  ScalarDocsView,
  SchemaGenerator,
  SwaggerUIView,
} from "./mod.ts";

// ============================================================================
// Test Models
// ============================================================================

class AuthorModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new ModelCharField({ maxLength: 120 });
  email = new ModelCharField({ maxLength: 255 });

  static objects = new Manager(AuthorModel);
  static override meta = { dbTable: "schema_test_authors" };
}

class ArticleModel extends Model {
  id = new AutoField({ primaryKey: true });
  uuid = new ModelUUIDField();
  title = new ModelCharField({ maxLength: 200 });
  slug = new ModelCharField({ maxLength: 100 });
  body = new ModelTextField({ blank: true });
  published = new ModelBooleanField({ default: false });
  views = new ModelIntegerField({ default: 0 });
  author = new ForeignKey(AuthorModel, { onDelete: OnDelete.CASCADE });
  createdAt = new ModelDateTimeField({ autoNowAdd: true });

  static objects = new Manager(ArticleModel);
  static override meta = { dbTable: "schema_test_articles" };
}

// ============================================================================
// Test Serializers
// ============================================================================

class TagSerializer extends Serializer {
  id = new IntegerField({ readOnly: true });
  name = new CharField({ minLength: 1, maxLength: 50 });
}

class AuthorSerializer extends ModelSerializer {
  static override meta = {
    model: AuthorModel,
    fields: ["id", "name", "email"],
    readOnlyFields: ["id"],
  };
}

class ArticleSerializer extends ModelSerializer {
  authorDetails = new AuthorSerializer({ readOnly: true });
  reviewer = new AuthorSerializer({ required: false, allowNull: true });
  tags = new TagSerializer({ many: true, allowEmpty: false, required: false });
  readingTime = new SerializerMethodField({
    helpText: "Estimated reading time in minutes.",
  });

  static override meta = {
    model: ArticleModel,
    fields: [
      "id",
      "uuid",
      "title",
      "slug",
      "body",
      "published",
      "views",
      "author",
      "createdAt",
    ],
    readOnlyFields: ["id", "createdAt"],
  };
}

class ComprehensiveFieldSerializer extends Serializer {
  id = new IntegerField({ readOnly: true, label: "Identifier" });
  username = new CharField({
    minLength: 3,
    maxLength: 32,
    helpText: "Unique handle",
  });
  bio = new TextField({ required: false, allowNull: true });
  email = new EmailField();
  website = new URLField({ required: false });
  externalId = new UUIDField({ required: false });
  age = new IntegerField({ minValue: 0, maxValue: 150, required: false });
  score = new FloatField({ minValue: 0.0, maxValue: 100.0, default: 50.0 });
  active = new BooleanField({ default: true });
  password = new CharField({ writeOnly: true, minLength: 8 });
  birthDate = new DateField({ required: false, allowNull: true });
  lastLogin = new DateTimeField({ readOnly: true });
  role = new ChoiceField({ choices: ["admin", "editor", "viewer"] });
  priority = new ChoiceField({
    choices: [1, 2, 3],
    allowNull: true,
    required: false,
  });
  labels = new ListField({
    child: new CharField({ maxLength: 20 }),
    minLength: 1,
    maxLength: 5,
    required: false,
  });
  category = new PrimaryKeyRelatedField({ required: false });
  collaborators = new PrimaryKeyRelatedField({ many: true, required: false });
  metadata = new JSONField({ required: false });
  avatar = new ImageField({ required: false });
  attachment = new FileField({ required: false });
  displayName = new SerializerMethodField();
}

class PublishInputSerializer extends Serializer {
  notifySubscribers = new BooleanField({ default: true });
  scheduledAt = new DateTimeField({ required: false, allowNull: true });
}

class PublishOutputSerializer extends Serializer {
  published = new BooleanField();
  publishedAt = new DateTimeField();
}

// ============================================================================
// Validation Helper for OpenAPI 3.1 Invariants
// ============================================================================

function assertValidOpenAPI31Document(doc: OpenAPIDocument): void {
  assertEquals(doc.openapi, "3.1.0");
  assertExists(doc.info.title);
  assertExists(doc.info.version);
  assertExists(doc.paths);

  const seenOperationIds = new Set<string>();
  const methods = [
    "get",
    "put",
    "post",
    "delete",
    "options",
    "head",
    "patch",
    "trace",
  ] as const;

  for (const [pathKey, pathItem] of Object.entries(doc.paths)) {
    assertEquals(
      pathKey.startsWith("/"),
      true,
      `Path "${pathKey}" must start with "/"`,
    );

    const templateParams = Array.from(pathKey.matchAll(/\{([^}]+)\}/g)).map(
      (m) => m[1],
    );

    for (const method of methods) {
      const op = pathItem[method];
      if (!op) continue;

      // Unique operationId
      if (op.operationId) {
        assertEquals(
          seenOperationIds.has(op.operationId),
          false,
          `Duplicate operationId "${op.operationId}"`,
        );
        seenOperationIds.add(op.operationId);
      }

      // Every path template parameter must be declared with required: true
      for (const paramName of templateParams) {
        const matchedParam: OpenAPIParameter | undefined = op.parameters?.find(
          (p: OpenAPIParameter) => p.in === "path" && p.name === paramName,
        );
        assertExists(
          matchedParam,
          `Missing path parameter "{${paramName}}" on ${method.toUpperCase()} ${pathKey}`,
        );
        assertEquals(matchedParam.required, true);
        assertExists(matchedParam.schema);
      }

      // Responses must be non-empty with string descriptions
      const responseEntries = Object.entries(op.responses);
      assertEquals(responseEntries.length > 0, true);
      for (const [_code, resp] of responseEntries) {
        assertEquals(typeof resp.description, "string");
      }

      // Security requirements must reference declared securitySchemes
      if (op.security) {
        for (const req of op.security) {
          for (const schemeName of Object.keys(req)) {
            assertExists(
              doc.components?.securitySchemes?.[schemeName],
              `Security requirement "${schemeName}" missing from components.securitySchemes`,
            );
          }
        }
      }
    }
  }

  // Verify every $ref points to an existing component schema & no OpenAPI 3.0 `nullable` key
  const serialized = JSON.stringify(doc);
  assertEquals(
    serialized.includes('"nullable":'),
    false,
    "OpenAPI 3.1 documents must use JSON Schema 2020-12 type arrays/anyOf instead of OpenAPI 3.0 `nullable`",
  );

  for (
    const match of serialized.matchAll(/"#\/components\/schemas\/([^"]+)"/g)
  ) {
    const refName = match[1];
    assertExists(
      doc.components?.schemas?.[refName],
      `Unresolved $ref "#/components/schemas/${refName}"`,
    );
  }
}

// ============================================================================
// Tests: CRUD ModelViewSet & ReadOnlyModelViewSet
// ============================================================================

Deno.test("SchemaGenerator: full CRUD ModelViewSet via DefaultRouter", () => {
  class ArticleViewSet extends ModelViewSet {
    override model = ArticleModel;
    override serializerClass = ArticleSerializer;
  }

  const router = new DefaultRouter();
  router.register("articles", ArticleViewSet);

  const generator = new SchemaGenerator({
    title: "Blog API",
    version: "2.1.0",
    description: "Article management API",
    servers: [{ url: "https://api.example.com", description: "Production" }],
    router,
    prefix: "/api",
  });

  const doc = generator.getSchema();
  assertValidOpenAPI31Document(doc);

  assertEquals(doc.info.title, "Blog API");
  assertEquals(doc.info.version, "2.1.0");
  assertEquals(doc.info.description, "Article management API");
  assertEquals(doc.servers?.[0].url, "https://api.example.com");

  // List / Create route
  const listPath = doc.paths["/api/articles/"];
  assertExists(listPath);
  assertExists(listPath.get);
  assertExists(listPath.post);
  assertEquals(listPath.put, undefined);
  assertEquals(listPath.delete, undefined);

  assertEquals(listPath.get.operationId, "article_list");
  assertEquals(listPath.get.tags, ["articles"]);
  assertEquals(
    listPath.get.responses["200"].content?.["application/json"].schema,
    { type: "array", items: { $ref: "#/components/schemas/Article" } },
  );

  assertEquals(listPath.post.operationId, "article_create");
  assertEquals(listPath.post.requestBody?.required, true);
  assertEquals(
    listPath.post.requestBody?.content["application/json"].schema,
    { $ref: "#/components/schemas/Article" },
  );
  assertEquals(
    listPath.post.responses["201"].content?.["application/json"].schema,
    { $ref: "#/components/schemas/Article" },
  );

  // Detail route (GET / PUT / PATCH / DELETE)
  const detailPath = doc.paths["/api/articles/{id}/"];
  assertExists(detailPath);
  assertExists(detailPath.get);
  assertExists(detailPath.put);
  assertExists(detailPath.patch);
  assertExists(detailPath.delete);

  assertEquals(detailPath.get.operationId, "article_retrieve");
  assertEquals(detailPath.get.parameters?.[0].name, "id");
  assertEquals(detailPath.get.parameters?.[0].in, "path");
  assertEquals(detailPath.get.parameters?.[0].required, true);
  assertEquals(detailPath.get.parameters?.[0].schema, { type: "integer" });

  // PUT uses full schema; PATCH uses PatchedArticle with no required fields
  assertEquals(
    detailPath.put.requestBody?.content["application/json"].schema,
    { $ref: "#/components/schemas/Article" },
  );
  assertEquals(detailPath.put.requestBody?.required, true);

  assertEquals(
    detailPath.patch.requestBody?.content["application/json"].schema,
    { $ref: "#/components/schemas/PatchedArticle" },
  );
  assertEquals(detailPath.patch.requestBody?.required, false);
  assertEquals(doc.components?.schemas?.PatchedArticle?.required, undefined);

  // DELETE returns 204
  assertEquals(detailPath.delete.operationId, "article_destroy");
  assertExists(detailPath.delete.responses["204"]);
  assertEquals(detailPath.delete.requestBody, undefined);

  // Nested serializers registered in components.schemas
  const articleSchema = doc.components?.schemas?.Article;
  assertExists(articleSchema);
  assertExists(doc.components?.schemas?.Author);
  assertExists(doc.components?.schemas?.Tag);

  assertEquals(articleSchema.properties?.authorDetails, {
    $ref: "#/components/schemas/Author",
    readOnly: true,
  });
  assertEquals(articleSchema.properties?.reviewer, {
    anyOf: [{ $ref: "#/components/schemas/Author" }, { type: "null" }],
  });
  assertEquals(articleSchema.properties?.tags, {
    type: "array",
    items: { $ref: "#/components/schemas/Tag" },
    minItems: 1,
  });
  assertEquals(articleSchema.properties?.uuid?.format, "uuid");
  assertEquals(articleSchema.properties?.createdAt?.readOnly, true);
  assertEquals(articleSchema.properties?.id?.readOnly, true);
  assertEquals(articleSchema.properties?.readingTime, {
    readOnly: true,
    description: "Estimated reading time in minutes.",
  });
});

Deno.test("SchemaGenerator: ReadOnlyModelViewSet exposes only GET operations", () => {
  class PublicArticleViewSet extends ReadOnlyModelViewSet {
    override model = ArticleModel;
    override serializerClass = ArticleSerializer;
  }

  const router = new SimpleRouter({ trailingSlash: false });
  router.register("articles", PublicArticleViewSet);

  const doc = new SchemaGenerator({ router }).getSchema();
  assertValidOpenAPI31Document(doc);

  const listPath = doc.paths["/articles"];
  assertExists(listPath?.get);
  assertEquals(listPath?.post, undefined);

  const detailPath = doc.paths["/articles/{id}"];
  assertExists(detailPath?.get);
  assertEquals(detailPath?.put, undefined);
  assertEquals(detailPath?.patch, undefined);
  assertEquals(detailPath?.delete, undefined);
});

Deno.test("SchemaGenerator: respects lookupUrlKwarg and lookupField types", () => {
  class SlugArticleViewSet extends ReadOnlyModelViewSet {
    override model = ArticleModel;
    override serializerClass = ArticleSerializer;
    override lookupField = "slug";
    override lookupUrlKwarg = "article_slug";
  }

  class UUIDArticleViewSet extends ReadOnlyModelViewSet {
    override model = ArticleModel;
    override serializerClass = ArticleSerializer;
    override lookupField = "uuid";
  }

  const router = new SimpleRouter();
  router.register("by-slug", SlugArticleViewSet);
  router.register("by-uuid", UUIDArticleViewSet);

  const doc = new SchemaGenerator({ router }).getSchema();
  assertValidOpenAPI31Document(doc);

  const slugParam = doc.paths["/by-slug/{article_slug}/"]?.get?.parameters?.[0];
  assertExists(slugParam);
  assertEquals(slugParam.name, "article_slug");
  assertEquals(slugParam.in, "path");
  assertEquals(slugParam.required, true);
  assertEquals(slugParam.schema, { type: "string" });

  const uuidParam = doc.paths["/by-uuid/{uuid}/"]?.get?.parameters?.[0];
  assertExists(uuidParam);
  assertEquals(uuidParam.name, "uuid");
  assertEquals(uuidParam.schema, { type: "string", format: "uuid" });
});

// ============================================================================
// Tests: Custom @action and @extendSchema
// ============================================================================

Deno.test("SchemaGenerator: custom @action (list & detail) and @extendSchema overrides", () => {
  @extendSchema({ tags: ["Editorial"] })
  class EditorialArticleViewSet extends ModelViewSet {
    override model = ArticleModel;
    override serializerClass = ArticleSerializer;

    @action({ detail: false, methods: ["GET"] })
    async published(_context: ViewSetContext): Promise<Response> {
      return Response.json([]);
    }

    @action({
      detail: true,
      methods: ["POST"],
      urlPath: "publish-now",
      urlName: "publish",
    })
    @extendSchema({
      summary: "Publish an article immediately",
      description:
        "Marks the article published and optionally notifies subscribers.",
      request: PublishInputSerializer,
      responses: { 200: PublishOutputSerializer },
      deprecated: true,
    })
    async publish(_context: ViewSetContext): Promise<Response> {
      return Response.json({ published: true });
    }

    @action({ detail: true, methods: ["POST"] })
    @extendSchema({ exclude: true })
    async internalReindex(_context: ViewSetContext): Promise<Response> {
      return Response.json({ ok: true });
    }
  }

  const router = new DefaultRouter();
  router.register("articles", EditorialArticleViewSet);

  const doc = new SchemaGenerator({ router }).getSchema();
  assertValidOpenAPI31Document(doc);

  // Class-level tag applied
  assertEquals(doc.paths["/articles/"]?.get?.tags, ["Editorial"]);

  // Collection custom action
  const publishedOp = doc.paths["/articles/published/"]?.get;
  assertExists(publishedOp);
  assertEquals(publishedOp.tags, ["Editorial"]);
  assertEquals(
    publishedOp.responses["200"].content?.["application/json"].schema,
    { type: "array", items: { $ref: "#/components/schemas/Article" } },
  );

  // Detail custom action with @extendSchema overrides
  const publishOp = doc.paths["/articles/{id}/publish-now/"]?.post;
  assertExists(publishOp);
  assertEquals(publishOp.summary, "Publish an article immediately");
  assertEquals(
    publishOp.description,
    "Marks the article published and optionally notifies subscribers.",
  );
  assertEquals(publishOp.deprecated, true);
  assertEquals(publishOp.parameters?.[0].name, "id");
  assertEquals(publishOp.parameters?.[0].in, "path");
  assertEquals(
    publishOp.requestBody?.content["application/json"].schema,
    { $ref: "#/components/schemas/PublishInput" },
  );
  assertEquals(
    publishOp.responses["200"].content?.["application/json"].schema,
    { $ref: "#/components/schemas/PublishOutput" },
  );

  // Excluded action must not appear in paths
  assertEquals(doc.paths["/articles/{id}/internalReindex/"], undefined);
});

Deno.test("SchemaGenerator: dynamic getSerializerClass() per action", () => {
  class ArticleCreateSerializer extends Serializer {
    title = new CharField({ maxLength: 200 });
  }

  class DynamicArticleViewSet extends ModelViewSet {
    override model = ArticleModel;
    override serializerClass = ArticleSerializer;

    override getSerializerClass() {
      if (this.action === "create") {
        return ArticleCreateSerializer;
      }
      return ArticleSerializer;
    }
  }

  const router = new SimpleRouter();
  router.register("articles", DynamicArticleViewSet);

  const doc = new SchemaGenerator({ router }).getSchema();
  assertValidOpenAPI31Document(doc);

  assertEquals(
    doc.paths["/articles/"]?.post?.requestBody?.content["application/json"]
      .schema,
    { $ref: "#/components/schemas/ArticleCreate" },
  );
  assertEquals(
    doc.paths["/articles/"]?.get?.responses["200"].content?.["application/json"]
      .schema,
    { type: "array", items: { $ref: "#/components/schemas/Article" } },
  );
});

// ============================================================================
// Tests: Serializer Field Types & Constraints
// ============================================================================

Deno.test("SchemaGenerator: serializer field types, constraints, choices, readOnly/writeOnly, nullability", () => {
  class ProfileViewSet extends ViewSet {
    serializerClass = ComprehensiveFieldSerializer;

    override async list(_context: ViewSetContext): Promise<Response> {
      return Response.json([]);
    }

    override async create(_context: ViewSetContext): Promise<Response> {
      return Response.json({}, { status: 201 });
    }
  }

  const router = new SimpleRouter();
  router.register("profiles", ProfileViewSet);

  const doc = new SchemaGenerator({ router }).getSchema();
  assertValidOpenAPI31Document(doc);

  const schema = doc.components?.schemas?.ComprehensiveField;
  assertExists(schema);
  const props = schema.properties!;

  // Read-only & label
  assertEquals(props.id, {
    type: "integer",
    title: "Identifier",
    readOnly: true,
  });

  // String length constraints & description
  assertEquals(props.username, {
    type: "string",
    minLength: 3,
    maxLength: 32,
    description: "Unique handle",
  });

  // Nullable text
  assertEquals(props.bio, { type: ["string", "null"] });

  // String formats
  assertEquals(props.email, { type: "string", format: "email" });
  assertEquals(props.website, { type: "string", format: "uri" });
  assertEquals(props.externalId, { type: "string", format: "uuid" });

  // Numeric min/max & default
  assertEquals(props.age, { type: "integer", minimum: 0, maximum: 150 });
  assertEquals(props.score, {
    type: "number",
    minimum: 0,
    maximum: 100,
    default: 50,
  });

  // Boolean & writeOnly
  assertEquals(props.active, { type: "boolean", default: true });
  assertEquals(props.password, {
    type: "string",
    minLength: 8,
    writeOnly: true,
  });

  // Date & DateTime
  assertEquals(props.birthDate, {
    type: ["string", "null"],
    format: "date",
  });
  assertEquals(props.lastLogin, {
    type: "string",
    format: "date-time",
    readOnly: true,
  });

  // Choices (string & nullable integer)
  assertEquals(props.role, {
    type: "string",
    enum: ["admin", "editor", "viewer"],
  });
  assertEquals(props.priority, {
    type: ["integer", "null"],
    enum: [1, 2, 3, null],
  });

  // ListField with item schema & min/max items
  assertEquals(props.labels, {
    type: "array",
    items: { type: "string", maxLength: 20 },
    minItems: 1,
    maxItems: 5,
  });

  // PrimaryKeyRelatedField (single & many)
  assertEquals(props.category, { type: ["integer", "string"] });
  assertEquals(props.collaborators, {
    type: "array",
    items: { type: ["integer", "string"] },
  });

  // JSONField, FileField, ImageField, SerializerMethodField
  assertEquals(props.metadata, {});
  assertEquals(props.avatar, { type: "string", format: "uri" });
  assertEquals(props.attachment, { type: "string", format: "uri" });
  assertEquals(props.displayName, { readOnly: true });

  // Required list includes only required, non-readOnly, non-default fields
  assertEquals(schema.required, ["username", "email", "password", "role"]);

  // Because serializer has FileField/ImageField, multipart/form-data is listed first
  const contentKeys = Object.keys(
    doc.paths["/profiles/"]?.post?.requestBody?.content ?? {},
  );
  assertEquals(contentKeys[0], "multipart/form-data");
});

// ============================================================================
// Tests: Filters, Pagination & Versioning Query Params
// ============================================================================

Deno.test("SchemaGenerator: filterBackends and PageNumberPagination", () => {
  class StandardPagination extends PageNumberPagination {
    override pageSize = 20;
    override pageSizeQueryParam = "page_size";
    override maxPageSize = 100;
  }

  class FilteredArticleViewSet extends ModelViewSet {
    override model = ArticleModel;
    override serializerClass = ArticleSerializer;
    override paginationClass = StandardPagination;
    override filterBackends = [
      new QueryParamFilterBackend(),
      new SearchFilter(),
      new OrderingFilter(),
    ];
    override filtersetFields = ["published", "views", "author"];
    override searchFields = ["title", "body"];
    override orderingFields = ["createdAt", "views"];
    override versioningClass = QueryParameterVersioning;
    override versioningConfig = {
      defaultVersion: "v1",
      allowedVersions: ["v1", "v2"],
    };
  }

  const router = new SimpleRouter();
  router.register("articles", FilteredArticleViewSet);

  const doc = new SchemaGenerator({ router }).getSchema();
  assertValidOpenAPI31Document(doc);

  const listOp = doc.paths["/articles/"]?.get;
  assertExists(listOp);

  const queryParams = (listOp.parameters ?? []).filter((p) => p.in === "query");
  const byName = new Map(queryParams.map((p) => [p.name, p]));

  // Filter params with inferred types
  assertEquals(byName.get("published")?.schema?.type, "boolean");
  assertEquals(byName.get("views")?.schema?.type, "integer");
  assertEquals(byName.get("author")?.schema?.type, "integer");
  assertEquals(byName.get("search")?.schema?.type, "string");
  assertStringIncludes(byName.get("search")?.description ?? "", "title, body");
  assertEquals(byName.get("ordering")?.schema?.type, "string");
  assertStringIncludes(
    byName.get("ordering")?.description ?? "",
    "createdAt, views",
  );

  // PageNumberPagination params
  assertEquals(byName.get("page")?.schema, { type: "integer", minimum: 1 });
  assertEquals(byName.get("page_size")?.schema, {
    type: "integer",
    minimum: 1,
    maximum: 100,
    default: 20,
  });

  // Versioning param
  assertEquals(byName.get("version")?.schema, {
    type: "string",
    enum: ["v1", "v2"],
    default: "v1",
  });

  // Paginated list response envelope
  assertEquals(
    listOp.responses["200"].content?.["application/json"].schema,
    { $ref: "#/components/schemas/PaginatedArticleList" },
  );

  const paginatedSchema = doc.components?.schemas?.PaginatedArticleList;
  assertExists(paginatedSchema);
  assertEquals(paginatedSchema.required, [
    "count",
    "next",
    "previous",
    "results",
  ]);
  assertEquals(paginatedSchema.properties?.count, { type: "integer" });
  assertEquals(paginatedSchema.properties?.next, {
    type: ["string", "null"],
    format: "uri",
  });
  assertEquals(paginatedSchema.properties?.previous, {
    type: ["string", "null"],
    format: "uri",
  });
  assertEquals(paginatedSchema.properties?.results, {
    type: "array",
    items: { $ref: "#/components/schemas/Article" },
  });
});

Deno.test("SchemaGenerator: LimitOffsetPagination and CursorPagination", () => {
  class FlexPagination extends LimitOffsetPagination {
    override defaultLimit = 25;
    override maxLimit = 200;
  }

  class FeedPagination extends CursorPagination {
    override ordering = "-createdAt";
    override pageSize = 15;
    override pageSizeQueryParam = "size";
  }

  class LimitOffsetViewSet extends ReadOnlyModelViewSet {
    override model = ArticleModel;
    override serializerClass = ArticleSerializer;
    override paginationClass = FlexPagination;
  }

  class CursorViewSet extends ReadOnlyModelViewSet {
    override model = ArticleModel;
    override serializerClass = ArticleSerializer;
    override paginationClass = FeedPagination;
  }

  const router = new SimpleRouter();
  router.register("offset-articles", LimitOffsetViewSet);
  router.register("cursor-articles", CursorViewSet);

  const doc = new SchemaGenerator({ router }).getSchema();
  assertValidOpenAPI31Document(doc);

  const offsetParams = new Map(
    (doc.paths["/offset-articles/"]?.get?.parameters ?? []).map((p) => [
      p.name,
      p,
    ]),
  );
  assertEquals(offsetParams.get("limit")?.schema, {
    type: "integer",
    minimum: 1,
    maximum: 200,
    default: 25,
  });
  assertEquals(offsetParams.get("offset")?.schema, {
    type: "integer",
    minimum: 0,
  });

  const cursorParams = new Map(
    (doc.paths["/cursor-articles/"]?.get?.parameters ?? []).map((p) => [
      p.name,
      p,
    ]),
  );
  assertEquals(cursorParams.get("cursor")?.schema, { type: "string" });
  assertEquals(cursorParams.get("size")?.schema, {
    type: "integer",
    minimum: 1,
    maximum: 100,
    default: 15,
  });
});

// ============================================================================
// Tests: Authentication & Security Schemes
// ============================================================================

Deno.test("SchemaGenerator: authenticationClasses and permissionClasses map to securitySchemes", () => {
  class ApiKeyAuth extends BaseAuthentication {
    override authenticate(
      _context: ViewSetContext,
    ): AuthenticatedUser | null {
      return null;
    }

    getSecurityScheme(): { name: string; scheme: OpenAPISecurityScheme } {
      return {
        name: "apiKeyAuth",
        scheme: {
          type: "apiKey",
          in: "header",
          name: "X-API-Key",
        },
      };
    }
  }

  class ProtectedViewSet extends ModelViewSet {
    override model = ArticleModel;
    override serializerClass = ArticleSerializer;
    override authenticationClasses = [
      JWTAuthentication,
      SessionAuthentication,
      ApiKeyAuth,
    ];
    override permissionClasses = [IsAuthenticatedOrReadOnly];
  }

  class AdminViewSet extends ReadOnlyModelViewSet {
    override model = AuthorModel;
    override serializerClass = AuthorSerializer;
    override authenticationClasses = [JWTAuthentication];
    override permissionClasses = [IsAdminUser];
  }

  class PublicViewSet extends ReadOnlyModelViewSet {
    override model = AuthorModel;
    override serializerClass = AuthorSerializer;
    override authenticationClasses = [JWTAuthentication];
    override permissionClasses = [AllowAny];
  }

  const router = new SimpleRouter();
  router.register("protected", ProtectedViewSet);
  router.register("admin-authors", AdminViewSet);
  router.register("public-authors", PublicViewSet);

  const doc = new SchemaGenerator({ router }).getSchema();
  assertValidOpenAPI31Document(doc);

  // Security schemes registered
  const schemes = doc.components?.securitySchemes;
  assertExists(schemes);
  assertEquals(schemes.jwtAuth?.type, "http");
  assertEquals(schemes.jwtAuth?.scheme, "bearer");
  assertEquals(schemes.jwtAuth?.bearerFormat, "JWT");
  assertEquals(schemes.cookieAuth?.type, "apiKey");
  assertEquals(schemes.cookieAuth?.in, "cookie");
  assertEquals(schemes.apiKeyAuth, {
    type: "apiKey",
    in: "header",
    name: "X-API-Key",
  });

  // IsAuthenticatedOrReadOnly: GET allows anonymous ({}), POST requires auth
  const protectedGet = doc.paths["/protected/"]?.get;
  assertEquals(protectedGet?.security, [
    { jwtAuth: [] },
    { cookieAuth: [] },
    { apiKeyAuth: [] },
    {},
  ]);
  assertEquals(protectedGet?.responses["401"], undefined);

  const protectedPost = doc.paths["/protected/"]?.post;
  assertEquals(protectedPost?.security, [
    { jwtAuth: [] },
    { cookieAuth: [] },
    { apiKeyAuth: [] },
  ]);
  assertExists(protectedPost?.responses["401"]);

  // IsAdminUser: requires auth + documents 401 and 403
  const adminGet = doc.paths["/admin-authors/"]?.get;
  assertEquals(adminGet?.security, [{ jwtAuth: [] }]);
  assertExists(adminGet?.responses["401"]);
  assertExists(adminGet?.responses["403"]);

  // AllowAny: includes optional {}
  const publicGet = doc.paths["/public-authors/"]?.get;
  assertEquals(publicGet?.security, [{ jwtAuth: [] }, {}]);
});

// ============================================================================
// Tests: URLPattern Trees, Standalone APIView & Concrete Generic Views
// ============================================================================

Deno.test("SchemaGenerator: introspects URLPattern trees, include(), converters, APIView, and concrete generic views", () => {
  class HealthSerializer extends Serializer {
    status = new CharField();
  }

  class HealthView extends APIView {
    override rendererClasses = [
      JSONRenderer,
      CSVRenderer,
      BrowsableAPIRenderer,
    ];

    @extendSchema({
      summary: "Health check",
      responses: { 200: HealthSerializer },
    })
    override async get(_context: APIViewContext): Promise<Response> {
      return Response.json({ status: "ok" });
    }
  }

  class ArticleListCreateView extends ListCreateAPIView {
    override model = ArticleModel;
    override serializerClass = ArticleSerializer;
  }

  class ArticleDetailView extends RetrieveUpdateDestroyAPIView {
    override model = ArticleModel;
    override serializerClass = ArticleSerializer;
  }

  class ArchiveView extends APIView {
    override async get(_context: APIViewContext): Promise<Response> {
      return Response.json({ archived: [] });
    }
  }

  const router = new DefaultRouter();
  router.register(
    "authors",
    class AuthorViewSet extends ModelViewSet {
      override model = AuthorModel;
      override serializerClass = AuthorSerializer;
    },
  );

  const urlpatterns: URLPattern[] = [
    path("api/v1/", include([...router.urls])),
    path("api/v1/health/", HealthView.asView(), { name: "health" }),
    path("api/v1/articles/", ArticleListCreateView.asView(), {
      name: "article-list",
    }),
    path("api/v1/articles/<int:id>/", ArticleDetailView.asView(), {
      name: "article-detail",
    }),
    rePath("^api/v1/archive/(?P<year>\\d{4})/$", ArchiveView.asView(), {
      name: "archive",
    }),
    // Docs views mounted in same urlpatterns must be excluded automatically
    path(
      "api/schema/",
      OpenAPIView.asView({
        title: "Full App API",
        version: "1.0.0",
        patterns: () => urlpatterns,
      }),
    ),
    path("api/docs/", SwaggerUIView.asView({ schemaUrl: "/api/schema/" })),
    path("api/scalar/", ScalarDocsView.asView({ schemaUrl: "/api/schema/" })),
  ];

  const doc = new SchemaGenerator({
    title: "Full App API",
    version: "1.0.0",
    patterns: () => urlpatterns,
  }).getSchema();

  assertValidOpenAPI31Document(doc);

  // Router routes included under /api/v1/
  assertExists(doc.paths["/api/v1/authors/"]?.get);
  assertExists(doc.paths["/api/v1/authors/{id}/"]?.delete);

  // DefaultRouter API root and docs views excluded
  assertEquals(doc.paths["/api/v1/"], undefined);
  assertEquals(doc.paths["/api/schema/"], undefined);
  assertEquals(doc.paths["/api/docs/"], undefined);
  assertEquals(doc.paths["/api/scalar/"], undefined);

  // Standalone APIView with multiple renderers (BrowsableAPIRenderer excluded from API schema)
  const healthOp = doc.paths["/api/v1/health/"]?.get;
  assertExists(healthOp);
  assertEquals(healthOp.summary, "Health check");
  assertExists(healthOp.responses["200"].content?.["application/json"]);
  assertExists(healthOp.responses["200"].content?.["text/csv"]);
  assertEquals(healthOp.responses["200"].content?.["text/html"], undefined);

  // Concrete generic views (ListCreateAPIView & RetrieveUpdateDestroyAPIView)
  assertEquals(
    doc.paths["/api/v1/articles/"]?.get?.responses["200"]
      .content?.["application/json"].schema,
    { type: "array", items: { $ref: "#/components/schemas/Article" } },
  );
  assertExists(doc.paths["/api/v1/articles/"]?.post?.responses["201"]);

  const detailPath = doc.paths["/api/v1/articles/{id}/"];
  assertExists(detailPath?.get);
  assertExists(detailPath?.put);
  assertExists(detailPath?.patch);
  assertExists(detailPath?.delete);
  assertEquals(detailPath.get.parameters?.[0].schema, { type: "integer" });

  // rePath named group converted to {year}
  const archiveOp = doc.paths["/api/v1/archive/{year}/"]?.get;
  assertExists(archiveOp);
  assertEquals(archiveOp.parameters?.[0].name, "year");
  assertEquals(archiveOp.parameters?.[0].in, "path");
  assertEquals(archiveOp.parameters?.[0].required, true);
});

// ============================================================================
// Tests: OpenAPIView, SwaggerUIView & ScalarDocsView
// ============================================================================

Deno.test("OpenAPIView: serves valid OpenAPI 3.1 JSON and supports content negotiation & permissions", async () => {
  class TodoSerializer extends Serializer {
    id = new IntegerField({ readOnly: true });
    title = new CharField({ maxLength: 100 });
  }

  class TodoViewSet extends ViewSet {
    serializerClass = TodoSerializer;

    override async list(_context: ViewSetContext): Promise<Response> {
      return Response.json([]);
    }
  }

  const router = new DefaultRouter();
  router.register("todos", TodoViewSet);

  const schemaView = OpenAPIView.asView({
    title: "Todo API",
    version: "1.2.3",
    router,
    prefix: "/api",
  });

  // Default GET -> application/json
  const res = await schemaView(new Request("http://localhost/api/schema/"), {});
  assertEquals(res.status, 200);
  assertStringIncludes(
    res.headers.get("Content-Type") ?? "",
    "application/json",
  );
  const body = (await res.json()) as OpenAPIDocument;
  assertValidOpenAPI31Document(body);
  assertEquals(body.info.title, "Todo API");
  assertEquals(body.info.version, "1.2.3");
  assertExists(body.paths["/api/todos/"]?.get);

  // Explicit OpenAPI media type Accept header
  const oaiRes = await schemaView(
    new Request("http://localhost/api/schema/", {
      headers: { Accept: "application/vnd.oai.openapi+json" },
    }),
    {},
  );
  assertEquals(oaiRes.status, 200);
  assertStringIncludes(
    oaiRes.headers.get("Content-Type") ?? "",
    "application/vnd.oai.openapi+json",
  );
  const oaiBody = (await oaiRes.json()) as OpenAPIDocument;
  assertEquals(oaiBody.openapi, "3.1.0");

  // HEAD returns 200 with empty body
  const headRes = await schemaView(
    new Request("http://localhost/api/schema/", { method: "HEAD" }),
    {},
  );
  assertEquals(headRes.status, 200);
  assertEquals(await headRes.text(), "");

  // POST returns 405 Method Not Allowed
  const postRes = await schemaView(
    new Request("http://localhost/api/schema/", { method: "POST" }),
    {},
  );
  assertEquals(postRes.status, 405);

  // Protected OpenAPIView enforces permissionClasses
  const protectedView = OpenAPIView.asView({
    title: "Private API",
    router,
    permissionClasses: [IsAuthenticated],
  });
  const unauthRes = await protectedView(
    new Request("http://localhost/api/schema/"),
    {},
  );
  assertEquals(unauthRes.status, 401);
});

Deno.test("SwaggerUIView: serves interactive Swagger UI HTML pointing to schemaUrl with XSS escaping", async () => {
  const view = SwaggerUIView.asView({
    schemaUrl: "/api/v1/openapi.json",
    title: 'My <script>"API"</script>',
    swaggerUiSettings: { persistAuthorization: true },
  });

  const res = await view(
    new Request("http://localhost/api/docs/", {
      headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
    }),
    {},
  );

  assertEquals(res.status, 200);
  assertStringIncludes(res.headers.get("Content-Type") ?? "", "text/html");

  const html = await res.text();
  assertStringIncludes(html, "<!DOCTYPE html>");
  assertStringIncludes(html, '<div id="swagger-ui"></div>');
  assertStringIncludes(html, "SwaggerUIBundle");
  assertStringIncludes(html, "/api/v1/openapi.json");
  assertStringIncludes(html, '"persistAuthorization":true');

  // Escaped title — raw <script> must not appear inside <title>
  assertStringIncludes(
    html,
    "<title>My &lt;script&gt;&quot;API&quot;&lt;/script&gt;</title>",
  );
});

Deno.test("ScalarDocsView: serves interactive Scalar HTML pointing to schemaUrl with config & escaping", async () => {
  const view = ScalarDocsView.asView({
    schemaUrl: "/api/v1/openapi.json",
    title: "Todo & Notes <Docs>",
    scalarConfiguration: { theme: "purple", darkMode: true },
  });

  const res = await view(
    new Request("http://localhost/api/scalar/", {
      headers: { Accept: "text/html" },
    }),
    {},
  );

  assertEquals(res.status, 200);
  assertStringIncludes(res.headers.get("Content-Type") ?? "", "text/html");

  const html = await res.text();
  assertStringIncludes(html, "<!DOCTYPE html>");
  assertStringIncludes(html, 'data-url="/api/v1/openapi.json"');
  assertStringIncludes(html, "@scalar/api-reference");
  assertStringIncludes(html, "data-configuration=");
  assertStringIncludes(
    html,
    "<title>Todo &amp; Notes &lt;Docs&gt;</title>",
  );
});

Deno.test("End-to-end URL resolution: router + OpenAPIView + SwaggerUIView + ScalarDocsView", async () => {
  class ItemViewSet extends ReadOnlyModelViewSet {
    override model = AuthorModel;
    override serializerClass = AuthorSerializer;
  }

  const router = new DefaultRouter();
  router.register("authors", ItemViewSet);

  const urlpatterns: URLPattern[] = [
    path("api/", include([...router.urls])),
    path(
      "api/schema/",
      OpenAPIView.asView({
        title: "End-to-End API",
        version: "1.0.0",
        patterns: () => urlpatterns,
      }),
    ),
    path("api/docs/", SwaggerUIView.asView({ schemaUrl: "/api/schema/" })),
    path("api/scalar/", ScalarDocsView.asView({ schemaUrl: "/api/schema/" })),
  ];

  // Resolve and hit /api/schema/
  const schemaMatch = resolve("/api/schema/", urlpatterns);
  assertExists(schemaMatch);
  const schemaRes = await schemaMatch.view(
    new Request("http://localhost/api/schema/"),
    schemaMatch.params,
  );
  assertEquals(schemaRes.status, 200);
  const spec = (await schemaRes.json()) as OpenAPIDocument;
  assertValidOpenAPI31Document(spec);
  assertExists(spec.paths["/api/authors/"]?.get);
  assertExists(spec.paths["/api/authors/{id}/"]?.get);
  assertEquals(spec.paths["/api/schema/"], undefined);
  assertEquals(spec.paths["/api/docs/"], undefined);
  assertEquals(spec.paths["/api/scalar/"], undefined);

  // Resolve and hit /api/docs/ (Swagger UI)
  const docsMatch = resolve("/api/docs/", urlpatterns);
  assertExists(docsMatch);
  const docsRes = await docsMatch.view(
    new Request("http://localhost/api/docs/", {
      headers: { Accept: "text/html" },
    }),
    docsMatch.params,
  );
  assertEquals(docsRes.status, 200);
  assertStringIncludes(await docsRes.text(), "/api/schema/");

  // Resolve and hit /api/scalar/ (Scalar)
  const scalarMatch = resolve("/api/scalar/", urlpatterns);
  assertExists(scalarMatch);
  const scalarRes = await scalarMatch.view(
    new Request("http://localhost/api/scalar/", {
      headers: { Accept: "text/html" },
    }),
    scalarMatch.params,
  );
  assertEquals(scalarRes.status, 200);
  assertStringIncludes(await scalarRes.text(), "/api/schema/");
});

// ============================================================================
// Tests: Edge Cases (Cycles, Collisions, Inheritance, Subclassing, Lazy URLs)
// ============================================================================

Deno.test("SchemaGenerator: handles mutually recursive nested serializers without infinite recursion", () => {
  class CategorySerializer extends Serializer {
    id = new IntegerField({ readOnly: true });
    name = new CharField();

    protected override getFieldDefinitions() {
      return {
        featuredProduct: new ProductSerializer({ required: false }),
      };
    }
  }

  class ProductSerializer extends Serializer {
    id = new IntegerField({ readOnly: true });
    title = new CharField();

    protected override getFieldDefinitions() {
      return {
        category: new CategorySerializer({ required: false }),
      };
    }
  }

  class CategoryViewSet extends ViewSet {
    serializerClass = CategorySerializer;

    override async retrieve(_context: ViewSetContext): Promise<Response> {
      return Response.json({});
    }
  }

  const router = new SimpleRouter();
  router.register("categories", CategoryViewSet);

  const doc = new SchemaGenerator({ router }).getSchema();
  assertValidOpenAPI31Document(doc);

  assertEquals(
    doc.components?.schemas?.Category?.properties?.featuredProduct,
    { $ref: "#/components/schemas/Product" },
  );
  assertEquals(
    doc.components?.schemas?.Product?.properties?.category,
    { $ref: "#/components/schemas/Category" },
  );
});

Deno.test("SchemaGenerator: disambiguates colliding serializer component names & isolates @extendSchema inheritance", () => {
  function makeSerializerA() {
    return class ItemSerializer extends Serializer {
      a = new CharField();
    };
  }
  function makeSerializerB() {
    return class ItemSerializer extends Serializer {
      b = new IntegerField();
    };
  }

  const ItemA = makeSerializerA();
  const ItemB = makeSerializerB();

  @extendSchema({ tags: ["BaseTag"] })
  class BaseItemViewSet extends ViewSet {
    serializerClass: SerializerClass = ItemA;

    @action({ detail: false, methods: ["POST"] })
    @extendSchema({ summary: "Base action", request: null })
    async ping(_context: ViewSetContext): Promise<Response> {
      return Response.json({ pong: true });
    }
  }

  @extendSchema({ tags: ["ChildTag"] })
  class ChildItemViewSet extends BaseItemViewSet {
    override serializerClass: SerializerClass = ItemB;

    @action({ detail: false, methods: ["POST"] })
    @extendSchema({ summary: "Child action" })
    override async ping(_context: ViewSetContext): Promise<Response> {
      return Response.json({ pong: "child" });
    }
  }

  const routerA = new SimpleRouter();
  routerA.register("base-items", BaseItemViewSet);
  const routerB = new SimpleRouter();
  routerB.register("child-items", ChildItemViewSet);

  const doc = new SchemaGenerator({ routers: [routerA, routerB] }).getSchema();
  assertValidOpenAPI31Document(doc);

  // Both colliding ItemSerializer classes registered cleanly as Item & Item2
  assertExists(doc.components?.schemas?.Item?.properties?.a);
  assertExists(doc.components?.schemas?.Item2?.properties?.b);

  // Parent @extendSchema metadata was NOT mutated by child decorator
  const basePing = doc.paths["/base-items/ping/"]?.post;
  const childPing = doc.paths["/child-items/ping/"]?.post;
  assertEquals(basePing?.tags, ["BaseTag"]);
  assertEquals(basePing?.summary, "Base action");
  assertEquals(basePing?.requestBody, undefined);
  assertEquals(childPing?.tags, ["ChildTag"]);
  assertEquals(childPing?.summary, "Child action");
});

Deno.test("OpenAPIView / SwaggerUIView / ScalarDocsView: support class subclassing without options", async () => {
  const router = new SimpleRouter();
  router.register(
    "tags",
    class TagViewSet extends ViewSet {
      serializerClass = TagSerializer;

      override async list(_context: ViewSetContext): Promise<Response> {
        return Response.json([]);
      }
    },
  );

  class ProjectSchemaView extends OpenAPIView {
    override title = "Subclassed API";
    override version = "3.0.0";
    override router = router;
  }

  class ProjectSwaggerView extends SwaggerUIView {
    override schemaUrl = "/custom/schema.json";
    override title = "Subclassed Swagger";
  }

  class ProjectScalarView extends ScalarDocsView {
    override schemaUrl = "/custom/schema.json";
    override title = "Subclassed Scalar";
  }

  const schemaRes = await ProjectSchemaView.asView()(
    new Request("http://localhost/custom/schema.json"),
    {},
  );
  assertEquals(schemaRes.status, 200);
  const spec = (await schemaRes.json()) as OpenAPIDocument;
  assertValidOpenAPI31Document(spec);
  assertEquals(spec.info.title, "Subclassed API");
  assertEquals(spec.info.version, "3.0.0");
  assertExists(spec.paths["/tags/"]?.get);

  const swaggerRes = await ProjectSwaggerView.asView()(
    new Request("http://localhost/docs/", { headers: { Accept: "text/html" } }),
    {},
  );
  assertEquals(swaggerRes.status, 200);
  const swaggerHtml = await swaggerRes.text();
  assertStringIncludes(swaggerHtml, "<title>Subclassed Swagger</title>");
  assertStringIncludes(swaggerHtml, "/custom/schema.json");

  const scalarRes = await ProjectScalarView.asView()(
    new Request("http://localhost/scalar/", {
      headers: { Accept: "text/html" },
    }),
    {},
  );
  assertEquals(scalarRes.status, 200);
  const scalarHtml = await scalarRes.text();
  assertStringIncludes(scalarHtml, "<title>Subclassed Scalar</title>");
  assertStringIncludes(scalarHtml, 'data-url="/custom/schema.json"');
});

Deno.test("SchemaGenerator: supports lazyChildren URLPatterns", () => {
  const router = new SimpleRouter();
  router.register(
    "tags",
    class LazyTagViewSet extends ViewSet {
      serializerClass = TagSerializer;

      override async list(_context: ViewSetContext): Promise<Response> {
        return Response.json([]);
      }
    },
  );

  const patterns: URLPattern[] = [
    {
      pattern: "lazy-api/",
      lazyChildren: () => [...router.urls],
    },
  ];

  const doc = new SchemaGenerator({ patterns }).getSchema();
  assertValidOpenAPI31Document(doc);
  assertExists(doc.paths["/lazy-api/tags/"]?.get);
});
