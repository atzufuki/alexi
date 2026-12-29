/**
 * OpenAPI 3.1.0 Schema Generator for Alexi REST Framework.
 *
 * Introspects `SimpleRouter` / `DefaultRouter` registries, `@alexi/core/urls`
 * `URLPattern` trees (including `include()` and `lazyChildren`), `APIView`,
 * `GenericAPIView`, concrete generic views, `ViewSet` / `ModelViewSet` /
 * `ReadOnlyModelViewSet`, custom `@action` methods, `FilterBackend`s,
 * `BasePagination`, `BaseAuthentication`, `BasePermission`, `BaseVersioning`,
 * `BaseParser`, `BaseRenderer`, and `Serializer` / `ModelSerializer` classes.
 *
 * @module @alexi/restframework/schema/generator
 */

import { getUrlConf, type URLPattern } from "@alexi/core/urls";
import {
  type BaseAuthentication,
  JWTAuthentication,
  SessionAuthentication,
} from "../authentication/authentication.ts";
import {
  type FilterBackend,
  OrderingFilter,
  QueryParamFilterBackend,
  SearchFilter,
} from "../filters/filter_backend.ts";
import {
  type BasePagination,
  CursorPagination,
  LimitOffsetPagination,
  PageNumberPagination,
} from "../pagination/pagination.ts";
import {
  AllowAny,
  type BasePermission,
  IsAdminUser,
  IsAuthenticated,
  IsAuthenticatedOrReadOnly,
} from "../permissions/permission.ts";
import { BrowsableAPIRenderer } from "../renderers/browsable_api.ts";
import type { SimpleRouter } from "../routers/default_router.ts";
import type { ModelFieldLike } from "../serializers/model_serializer.ts";
import { QueryParameterVersioning } from "../versioning/versioning.ts";
import {
  type ActionType,
  type APIView,
  getViewMetadata,
  type HttpMethod,
} from "../views/api_view.ts";
import {
  GenericAPIView,
  type SerializerClass,
} from "../views/generic_api_view.ts";
import { getActions, type ViewSetClass } from "../viewsets/viewset.ts";
import {
  getClassSchemaMetadata,
  getOperationSchemaMetadata,
} from "./decorators.ts";
import {
  deriveSerializerComponentName,
  inspectModelFieldType,
  SerializerInspector,
} from "./serializer_inspector.ts";
import type {
  ExtendSchemaOptions,
  OpenAPIComponents,
  OpenAPIDocument,
  OpenAPIHttpMethod,
  OpenAPIInfo,
  OpenAPIMediaType,
  OpenAPIOperation,
  OpenAPIParameter,
  OpenAPIPathItem,
  OpenAPIRequestBody,
  OpenAPIResponse,
  OpenAPISchema,
  OpenAPISecurityRequirement,
  OpenAPISecurityScheme,
  SchemaGeneratorOptions,
  SchemaRequestSpec,
  SchemaResponseSpec,
} from "./types.ts";

// ============================================================================
// Internal Types
// ============================================================================

interface ExtractedPathParam {
  name: string;
  converter?: string;
}

interface DiscoveredEndpoint {
  path: string;
  method: HttpMethod;
  action: ActionType;
  viewClass: new () => APIView;
  basename?: string;
  tagHint?: string;
  pathParams: ExtractedPathParam[];
}

interface CustomFilterBackendHook extends FilterBackend {
  getSchemaOperationParameters?(view: APIView): OpenAPIParameter[];
}

interface CustomPaginationHook extends BasePagination {
  getSchemaOperationParameters?(view: APIView): OpenAPIParameter[];
  getPaginatedResponseSchema?(itemSchema: OpenAPISchema): OpenAPISchema;
}

interface CustomAuthHook extends BaseAuthentication {
  getSecurityScheme?(): { name: string; scheme: OpenAPISecurityScheme };
}

// ============================================================================
// Constants & Path Helpers
// ============================================================================

const SKIPPED_METHODS = new Set<HttpMethod>(["HEAD", "OPTIONS"]);
const BODY_METHODS = new Set<HttpMethod>(["POST", "PUT", "PATCH"]);
const SAFE_METHODS = new Set<HttpMethod>(["GET", "HEAD", "OPTIONS"]);

const STATUS_DESCRIPTIONS: Record<string, string> = {
  "200": "OK",
  "201": "Created",
  "202": "Accepted",
  "204": "No Content",
  "400": "Bad Request",
  "401": "Unauthorized",
  "403": "Forbidden",
  "404": "Not Found",
  "405": "Method Not Allowed",
  "409": "Conflict",
  "422": "Unprocessable Entity",
  "429": "Too Many Requests",
};

/**
 * Normalize and join URL segments into an OpenAPI 3.1 path template starting
 * with `"/"`, converting Django `<converter:name>`, legacy `:param`, and
 * regex named groups `(?P<name>...)` / `(?<name>...)` into `{name}`.
 */
function convertPatternToOpenAPIPath(
  rawPattern: string,
  isRegex = false,
): { path: string; params: ExtractedPathParam[] } {
  const params: ExtractedPathParam[] = [];
  let source = rawPattern;

  if (isRegex) {
    // Strip regex anchors and unescape forward slashes
    source = source.replace(/^\^/, "").replace(/\$$/, "").replace(/\\\//g, "/");
    // Convert Python-style (?P<name>...) and JS (?<name>...) named groups
    source = source.replace(
      /\(\?P?<([a-zA-Z_][a-zA-Z0-9_]*)>[^)]+\)/g,
      (_match, name: string) => {
        params.push({ name });
        return `{${name}}`;
      },
    );
  } else {
    // Convert Django <converter:name> and <name>
    source = source.replace(
      /<(?:([a-zA-Z_][a-zA-Z0-9_]*):)?([a-zA-Z_][a-zA-Z0-9_]*)>/g,
      (_match, converter: string | undefined, name: string) => {
        params.push({ name, converter });
        return `{${name}}`;
      },
    );

    // Convert legacy :param segments
    source = source.replace(
      /(^|\/):([a-zA-Z_][a-zA-Z0-9_]*)(?=\/|$)/g,
      (_match, leading: string, name: string) => {
        params.push({ name });
        return `${leading}{${name}}`;
      },
    );
  }

  // Collapse duplicate slashes and ensure leading slash
  const collapsed = source.replace(/\/{2,}/g, "/");
  const normalized = collapsed.startsWith("/") ? collapsed : `/${collapsed}`;

  return { path: normalized, params };
}

/**
 * Join a parent URL path prefix and child pattern string cleanly.
 */
function joinPatternStrings(parent: string, child: string): string {
  const cleanParent = parent.replace(/^\/+|\/+$/g, "");
  const cleanChild = child.replace(/^\/+/, "");

  if (!cleanParent && !cleanChild) {
    return "";
  }
  if (!cleanParent) {
    return cleanChild;
  }
  if (!cleanChild) {
    return parent.endsWith("/") ? `${cleanParent}/` : cleanParent;
  }
  return `${cleanParent}/${cleanChild}`;
}

/**
 * Join an optional URL prefix with a router path string.
 */
function joinRouterPath(prefix: string | undefined, routePath: string): string {
  const cleanPrefix = (prefix ?? "").replace(/^\/+|\/+$/g, "");
  const cleanRoute = routePath.replace(/^\/+/, "");
  const combined = cleanPrefix ? `${cleanPrefix}/${cleanRoute}` : cleanRoute;
  return `/${combined}`.replace(/\/{2,}/g, "/");
}

/**
 * Convert a camelCase or PascalCase identifier to snake_case for operationIds.
 */
function toSnakeCase(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

/**
 * Convert a slug or identifier into a readable phrase for default summaries.
 */
function humanize(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Check whether a value is a `Serializer` / `ModelSerializer` constructor.
 */
function isSerializerClass(value: unknown): value is SerializerClass {
  if (typeof value !== "function") {
    return false;
  }
  let proto = value.prototype;
  while (proto) {
    if (proto.constructor?.name === "Serializer") {
      return true;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

/**
 * Map a Django path converter name to an OpenAPI 3.1 schema.
 */
function schemaFromPathConverter(converter: string): OpenAPISchema {
  switch (converter) {
    case "int":
      return { type: "integer" };
    case "uuid":
      return { type: "string", format: "uuid" };
    case "slug":
    case "str":
    case "path":
    default:
      return { type: "string" };
  }
}

// ============================================================================
// SchemaGenerator Class
// ============================================================================

/**
 * Generates an OpenAPI 3.1.0 specification document by introspecting Alexi
 * REST Framework routers, URL patterns, views, viewsets, filters, pagination,
 * authentication, and serializers.
 *
 * @example Introspecting a router
 * ```ts
 * import { DefaultRouter } from "@alexi/restframework";
 * import { SchemaGenerator } from "@alexi/restframework/schema";
 *
 * const router = new DefaultRouter();
 * router.register("todos", TodoViewSet);
 *
 * const generator = new SchemaGenerator({
 *   title: "Todo API",
 *   version: "1.0.0",
 *   router,
 * });
 * const spec = generator.getSchema();
 * ```
 *
 * @example Introspecting URL patterns with `include()` and standalone `APIView`s
 * ```ts
 * const generator = new SchemaGenerator({
 *   title: "Blog API",
 *   version: "2.0.0",
 *   patterns: urlpatterns,
 * });
 * const spec = generator.getSchema();
 * ```
 */
export class SchemaGenerator {
  /** Base configuration options for this generator. */
  readonly options: SchemaGeneratorOptions;

  /**
   * Create a new OpenAPI 3.1 schema generator.
   *
   * @param options Schema metadata and route sources (`router`, `routers`, `patterns`).
   */
  constructor(options: SchemaGeneratorOptions = {}) {
    this.options = options;
  }

  /**
   * Generate a complete OpenAPI 3.1.0 document.
   *
   * Optional overrides can be passed per call (e.g. to inject request-specific
   * `servers` or override `patterns`).
   */
  getSchema(
    overrideOptions?: Partial<SchemaGeneratorOptions>,
  ): OpenAPIDocument {
    const opts: SchemaGeneratorOptions = overrideOptions
      ? { ...this.options, ...overrideOptions }
      : this.options;

    const inspector = new SerializerInspector();
    const securitySchemes: Record<string, OpenAPISecurityScheme> = {
      ...(opts.securitySchemes ?? {}),
    };
    const paths: Record<string, OpenAPIPathItem> = {};
    const usedOperationIds = new Set<string>();

    const endpoints = this.collectEndpoints(opts);

    for (const endpoint of endpoints) {
      const instance = new endpoint.viewClass();

      // Check class-level and method-level @extendSchema exclusions
      const classMeta = getClassSchemaMetadata(instance);
      if (classMeta?.exclude) {
        continue;
      }

      const methodKey = this.resolveMetadataMethodKey(
        instance,
        endpoint.action,
        endpoint.method,
      );
      const extendMeta = getOperationSchemaMetadata(instance, methodKey);
      if (extendMeta?.exclude) {
        continue;
      }

      const operation = this.buildOperation(
        endpoint,
        instance,
        inspector,
        securitySchemes,
        usedOperationIds,
        extendMeta,
      );

      if (!paths[endpoint.path]) {
        paths[endpoint.path] = {};
      }
      const lowerMethod = endpoint.method.toLowerCase() as OpenAPIHttpMethod;
      paths[endpoint.path][lowerMethod] = operation;
    }

    const info: OpenAPIInfo = {
      title: opts.title ?? "Alexi API",
      version: opts.version ?? "1.0.0",
    };
    if (opts.summary !== undefined) info.summary = opts.summary;
    if (opts.description !== undefined) info.description = opts.description;
    if (opts.termsOfService !== undefined) {
      info.termsOfService = opts.termsOfService;
    }
    if (opts.contact !== undefined) info.contact = opts.contact;
    if (opts.license !== undefined) info.license = opts.license;

    const doc: OpenAPIDocument = {
      openapi: "3.1.0",
      info,
      paths,
    };

    if (opts.servers && opts.servers.length > 0) {
      doc.servers = opts.servers;
    }

    const components: OpenAPIComponents = {};
    if (Object.keys(inspector.schemas).length > 0) {
      components.schemas = inspector.schemas;
    }
    if (Object.keys(securitySchemes).length > 0) {
      components.securitySchemes = securitySchemes;
    }
    if (components.schemas || components.securitySchemes) {
      doc.components = components;
    }

    if (opts.tags && opts.tags.length > 0) {
      doc.tags = opts.tags;
    }
    if (opts.externalDocs) {
      doc.externalDocs = opts.externalDocs;
    }

    return doc;
  }

  // ==========================================================================
  // Endpoint Discovery (Routers + URLPatterns)
  // ==========================================================================

  private collectEndpoints(opts: SchemaGeneratorOptions): DiscoveredEndpoint[] {
    const endpoints: DiscoveredEndpoint[] = [];
    const seen = new Set<string>();

    const addEndpoint = (ep: DiscoveredEndpoint): void => {
      const key = `${ep.method}:${ep.path}`;
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      endpoints.push(ep);
    };

    // 1. Collect from explicit router / routers
    const routers: SimpleRouter[] = [];
    if (opts.router) {
      routers.push(opts.router);
    }
    if (opts.routers) {
      routers.push(...opts.routers);
    }

    for (const router of routers) {
      for (const ep of this.collectFromRouter(router, opts.prefix)) {
        addEndpoint(ep);
      }
    }

    // 2. Collect from explicit patterns (static array or lazy provider)
    const explicitPatterns = typeof opts.patterns === "function"
      ? opts.patterns()
      : opts.patterns;

    if (explicitPatterns) {
      for (const ep of this.collectFromPatterns(explicitPatterns, "")) {
        addEndpoint(ep);
      }
    }

    // 3. Fallback to global URLConf if neither routers nor patterns were passed
    if (routers.length === 0 && explicitPatterns === undefined) {
      const globalPatterns = getUrlConf();
      if (globalPatterns && globalPatterns.length > 0) {
        for (const ep of this.collectFromPatterns(globalPatterns, "")) {
          addEndpoint(ep);
        }
      }
    }

    return endpoints;
  }

  private collectFromRouter(
    router: SimpleRouter,
    urlPrefix?: string,
  ): DiscoveredEndpoint[] {
    const endpoints: DiscoveredEndpoint[] = [];
    const slash = router.trailingSlash ? "/" : "";

    for (const { prefix, viewset, basename } of router.registry) {
      const instance = new viewset();
      const lookupKwarg = this.getLookupUrlKwarg(instance);
      const hasAction = (name: string): boolean =>
        typeof (instance as unknown as Record<string, unknown>)[name] ===
          "function";
      const tagHint = this.deriveTagFromPrefix(prefix, basename);

      // 1. List / Create route
      const listPath = joinRouterPath(urlPrefix, `${prefix}${slash}`);
      if (hasAction("list")) {
        endpoints.push({
          path: listPath,
          method: "GET",
          action: "list",
          viewClass: viewset,
          basename,
          tagHint,
          pathParams: [],
        });
      }
      if (hasAction("create")) {
        endpoints.push({
          path: listPath,
          method: "POST",
          action: "create",
          viewClass: viewset,
          basename,
          tagHint,
          pathParams: [],
        });
      }

      // 2. Custom list actions (detail: false)
      const customActions = getActions(instance);
      for (const [actionName, metadata] of customActions) {
        if (!metadata.detail) {
          const urlPath = metadata.urlPath ?? actionName;
          const actionRoute = joinRouterPath(
            urlPrefix,
            `${prefix}/${urlPath}${slash}`,
          );
          for (const method of metadata.methods ?? ["GET"]) {
            if (SKIPPED_METHODS.has(method)) continue;
            endpoints.push({
              path: actionRoute,
              method,
              action: actionName,
              viewClass: viewset,
              basename,
              tagHint,
              pathParams: [],
            });
          }
        }
      }

      // 3. Detail route
      const detailPath = joinRouterPath(
        urlPrefix,
        `${prefix}/{${lookupKwarg}}${slash}`,
      );
      const detailParams: ExtractedPathParam[] = [{ name: lookupKwarg }];

      if (hasAction("retrieve")) {
        endpoints.push({
          path: detailPath,
          method: "GET",
          action: "retrieve",
          viewClass: viewset,
          basename,
          tagHint,
          pathParams: detailParams,
        });
      }
      if (hasAction("update")) {
        endpoints.push({
          path: detailPath,
          method: "PUT",
          action: "update",
          viewClass: viewset,
          basename,
          tagHint,
          pathParams: detailParams,
        });
      }
      if (hasAction("partialUpdate")) {
        endpoints.push({
          path: detailPath,
          method: "PATCH",
          action: "partialUpdate",
          viewClass: viewset,
          basename,
          tagHint,
          pathParams: detailParams,
        });
      }
      if (hasAction("destroy")) {
        endpoints.push({
          path: detailPath,
          method: "DELETE",
          action: "destroy",
          viewClass: viewset,
          basename,
          tagHint,
          pathParams: detailParams,
        });
      }

      // 4. Custom detail actions (detail: true)
      for (const [actionName, metadata] of customActions) {
        if (metadata.detail) {
          const urlPath = metadata.urlPath ?? actionName;
          const actionRoute = joinRouterPath(
            urlPrefix,
            `${prefix}/{${lookupKwarg}}/${urlPath}${slash}`,
          );
          for (const method of metadata.methods ?? ["GET"]) {
            if (SKIPPED_METHODS.has(method)) continue;
            endpoints.push({
              path: actionRoute,
              method,
              action: actionName,
              viewClass: viewset,
              basename,
              tagHint,
              pathParams: detailParams,
            });
          }
        }
      }
    }

    return endpoints;
  }

  private collectFromPatterns(
    patterns: ReadonlyArray<URLPattern>,
    parentPattern: string,
  ): DiscoveredEndpoint[] {
    const endpoints: DiscoveredEndpoint[] = [];

    for (const pattern of patterns) {
      const combinedPattern = joinPatternStrings(
        parentPattern,
        pattern.pattern,
      );

      // Recurse into lazyChildren or static children
      const childPatterns = pattern.lazyChildren
        ? pattern.lazyChildren()
        : pattern.children;
      if (childPatterns) {
        endpoints.push(
          ...this.collectFromPatterns(childPatterns, combinedPattern),
        );
        continue;
      }

      if (!pattern.view) {
        continue;
      }

      const meta = getViewMetadata(pattern.view);
      if (
        !meta || meta.excludeFromSchema || meta.isApiRoot || !meta.viewClass
      ) {
        continue;
      }

      const { path: openApiPath, params: pathParams } =
        convertPatternToOpenAPIPath(combinedPattern, pattern.isRegex);

      const ViewCls = meta.viewClass as new () => APIView;

      // ViewSet route (created via ViewSetMixin.asView(actions))
      if (meta.actions) {
        const viewsetCls = ViewCls as unknown as ViewSetClass;
        const basename = typeof viewsetCls.getBasename === "function"
          ? viewsetCls.getBasename()
          : ViewCls.name.replace(/ViewSet$/i, "").toLowerCase();
        const tagHint = this.deriveTagFromPath(openApiPath, basename);

        for (const [rawMethod, actionName] of Object.entries(meta.actions)) {
          const method = rawMethod.toUpperCase() as HttpMethod;
          if (SKIPPED_METHODS.has(method) || !actionName) {
            continue;
          }
          endpoints.push({
            path: openApiPath,
            method,
            action: actionName,
            viewClass: ViewCls,
            basename,
            tagHint,
            pathParams,
          });
        }
        continue;
      }

      // Standalone APIView / GenericAPIView / Concrete Generic API View
      const instance = new ViewCls();
      const allowedMethods = instance.getAllowedMethods();
      const basename = pattern.name ??
        toSnakeCase(ViewCls.name.replace(/(APIView|View)$/i, ""));
      const tagHint = this.deriveTagFromPath(openApiPath, basename);

      for (const method of allowedMethods) {
        if (SKIPPED_METHODS.has(method)) {
          continue;
        }
        const inferredAction = this.inferActionForApiView(
          instance,
          method,
          pathParams,
        );
        endpoints.push({
          path: openApiPath,
          method,
          action: inferredAction,
          viewClass: ViewCls,
          basename,
          tagHint,
          pathParams,
        });
      }
    }

    return endpoints;
  }

  /**
   * Infer DRF action semantics for standalone `APIView` / `GenericAPIView`
   * subclasses (including `ListAPIView`, `ListCreateAPIView`,
   * `RetrieveUpdateDestroyAPIView`, etc.).
   */
  private inferActionForApiView(
    instance: APIView,
    method: HttpMethod,
    pathParams: ExtractedPathParam[],
  ): ActionType {
    if (instance instanceof GenericAPIView) {
      const rec = instance as unknown as Record<string, unknown>;
      const hasList = typeof rec["list"] === "function";
      const hasRetrieve = typeof rec["retrieve"] === "function";
      const hasCreate = typeof rec["create"] === "function";
      const hasUpdate = typeof rec["update"] === "function";
      const hasPartialUpdate = typeof rec["partialUpdate"] === "function";
      const hasDestroy = typeof rec["destroy"] === "function";
      const lookupKwarg = instance.getLookupUrlKwarg();
      const hasLookupParam = pathParams.some((p) => p.name === lookupKwarg);

      if (method === "GET") {
        if (hasRetrieve && !hasList) return "retrieve";
        if (hasList && !hasRetrieve) return "list";
        if (hasLookupParam) return "retrieve";
        if (hasList) return "list";
      }
      if (method === "POST" && hasCreate) return "create";
      if (method === "PUT" && hasUpdate) return "update";
      if (method === "PATCH" && hasPartialUpdate) return "partialUpdate";
      if (method === "DELETE" && hasDestroy) return "destroy";
    }

    return method.toLowerCase();
  }

  private resolveMetadataMethodKey(
    instance: APIView,
    action: ActionType,
    method: HttpMethod,
  ): string {
    const rec = instance as unknown as Record<string, unknown>;
    if (typeof rec[action] === "function") {
      return action;
    }
    return method.toLowerCase();
  }

  // ==========================================================================
  // Operation Builder
  // ==========================================================================

  private buildOperation(
    endpoint: DiscoveredEndpoint,
    instance: APIView,
    inspector: SerializerInspector,
    securitySchemes: Record<string, OpenAPISecurityScheme>,
    usedOperationIds: Set<string>,
    extendMeta?: ExtendSchemaOptions,
  ): OpenAPIOperation {
    // Set current action on instance so dynamic `getSerializerClass()` works
    instance.action = endpoint.action;

    const serializerClass = this.tryGetSerializerClass(instance);

    const tags = extendMeta?.tags ??
      (endpoint.tagHint ? [endpoint.tagHint] : undefined);
    const operationId = this.allocateOperationId(
      extendMeta?.operationId ??
        this.deriveOperationId(endpoint),
      usedOperationIds,
    );
    const summary = extendMeta?.summary ??
      this.deriveSummary(endpoint);

    const parameters = this.buildParameters(
      endpoint,
      instance,
      serializerClass,
      inspector,
      extendMeta,
    );

    const requestBody = this.buildRequestBody(
      endpoint,
      instance,
      serializerClass,
      inspector,
      extendMeta,
    );

    const security = this.buildSecurity(
      endpoint,
      instance,
      securitySchemes,
      extendMeta,
    );

    const responses = this.buildResponses(
      endpoint,
      instance,
      serializerClass,
      inspector,
      security,
      extendMeta,
    );

    const operation: OpenAPIOperation = {
      operationId,
      summary,
      responses,
    };

    if (extendMeta?.description) {
      operation.description = extendMeta.description;
    }
    if (tags && tags.length > 0) {
      operation.tags = tags;
    }
    if (parameters.length > 0) {
      operation.parameters = parameters;
    }
    if (requestBody) {
      operation.requestBody = requestBody;
    }
    if (security && security.length > 0) {
      operation.security = security;
    }
    if (extendMeta?.deprecated) {
      operation.deprecated = true;
    }

    return operation;
  }

  // ==========================================================================
  // Parameters (Path + Filters + Pagination + Versioning + Custom)
  // ==========================================================================

  private buildParameters(
    endpoint: DiscoveredEndpoint,
    instance: APIView,
    serializerClass: SerializerClass | null,
    inspector: SerializerInspector,
    extendMeta?: ExtendSchemaOptions,
  ): OpenAPIParameter[] {
    const params: OpenAPIParameter[] = [];
    const seen = new Set<string>();

    const addParam = (param: OpenAPIParameter): void => {
      const key = `${param.in}:${param.name}`;
      if (seen.has(key)) return;
      seen.add(key);
      params.push(param);
    };

    // 1. Path parameters
    const lookupKwarg = this.getLookupUrlKwarg(instance);
    for (const pathParam of endpoint.pathParams) {
      const schema = this.inferPathParamSchema(
        pathParam,
        lookupKwarg,
        instance,
        serializerClass,
        inspector,
      );
      addParam({
        name: pathParam.name,
        in: "path",
        required: true,
        description: `A unique value identifying this ${
          humanize(endpoint.basename ?? "resource")
        }.`,
        schema,
      });
    }

    // 2. Query parameters for list operations (filters & pagination)
    if (endpoint.action === "list" && instance instanceof GenericAPIView) {
      for (
        const p of this.buildFilterParameters(
          instance,
          serializerClass,
          inspector,
        )
      ) {
        addParam(p);
      }
      for (const p of this.buildPaginationParameters(instance)) {
        addParam(p);
      }
    }

    // 3. Versioning query parameter (QueryParameterVersioning)
    const versioning = instance.getVersioning();
    if (versioning instanceof QueryParameterVersioning) {
      const versionSchema: OpenAPISchema = { type: "string" };
      if (versioning.allowedVersions && versioning.allowedVersions.length > 0) {
        versionSchema.enum = [...versioning.allowedVersions];
      }
      if (versioning.defaultVersion) {
        versionSchema.default = versioning.defaultVersion;
      }
      addParam({
        name: versioning.versionParam,
        in: "query",
        required: false,
        description: "API version identifier.",
        schema: versionSchema,
      });
    }

    // 4. Extra parameters from @extendSchema
    if (extendMeta?.parameters) {
      for (const param of extendMeta.parameters) {
        // Override any existing parameter with the same location & name
        const idx = params.findIndex(
          (p) => p.in === param.in && p.name === param.name,
        );
        if (idx >= 0) {
          params[idx] = param;
        } else {
          addParam(param);
        }
      }
    }

    return params;
  }

  private inferPathParamSchema(
    pathParam: ExtractedPathParam,
    lookupKwarg: string,
    instance: APIView,
    serializerClass: SerializerClass | null,
    inspector: SerializerInspector,
  ): OpenAPISchema {
    if (pathParam.converter) {
      return schemaFromPathConverter(pathParam.converter);
    }

    if (instance instanceof GenericAPIView && pathParam.name === lookupKwarg) {
      const lookupField = instance.lookupField;

      // Try ORM model field first
      const modelField = this.getModelField(instance, lookupField);
      if (modelField) {
        return inspectModelFieldType(modelField);
      }

      // Fallback to serializer field if available
      if (serializerClass) {
        try {
          const serializer = new serializerClass();
          const field = serializer.fields[lookupField];
          if (field) {
            const inspected = inspector.inspectField(field);
            const result: OpenAPISchema = {};
            if (inspected.type) {
              result.type = Array.isArray(inspected.type)
                ? inspected.type.filter((t) => t !== "null")[0] ?? "string"
                : inspected.type;
            } else {
              result.type = "string";
            }
            if (inspected.format) {
              result.format = inspected.format;
            }
            return result;
          }
        } catch {
          // Ignore serializer instantiation failure
        }
      }
    }

    return { type: "string" };
  }

  private buildFilterParameters(
    view: GenericAPIView,
    serializerClass: SerializerClass | null,
    inspector: SerializerInspector,
  ): OpenAPIParameter[] {
    const params: OpenAPIParameter[] = [];
    const backends = view.filterBackends;
    if (!backends || backends.length === 0) {
      return params;
    }

    let serializerFields: Record<string, unknown> | undefined;
    if (serializerClass) {
      try {
        serializerFields = new serializerClass().fields;
      } catch {
        // Ignore
      }
    }

    for (const backend of backends) {
      const hook = backend as CustomFilterBackendHook;
      if (typeof hook.getSchemaOperationParameters === "function") {
        params.push(...hook.getSchemaOperationParameters(view));
        continue;
      }

      if (backend instanceof QueryParamFilterBackend) {
        const fields = view.filtersetFields ?? [];
        for (const fieldName of fields) {
          let fieldSchema: OpenAPISchema = { type: "string" };
          const serField = serializerFields?.[fieldName];
          if (serField) {
            const inspected = inspector.inspectField(serField as never);
            fieldSchema = this.simplifyQueryParamSchema(inspected);
          } else {
            const modelField = this.getModelField(view, fieldName);
            if (modelField) {
              fieldSchema = inspectModelFieldType(modelField);
            }
          }
          params.push({
            name: fieldName,
            in: "query",
            required: false,
            description: `Filter results by ${fieldName}.`,
            schema: fieldSchema,
          });
        }
      } else if (backend instanceof SearchFilter) {
        const searchFields = view.searchFields;
        if (searchFields && searchFields.length > 0) {
          params.push({
            name: backend.searchParam || "search",
            in: "query",
            required: false,
            description: `Search term matched against: ${
              searchFields.join(", ")
            }.`,
            schema: { type: "string" },
          });
        }
      } else if (backend instanceof OrderingFilter) {
        const orderingFields = view.orderingFields;
        const desc = orderingFields && orderingFields.length > 0
          ? `Which field to use when ordering the results (prefix with "-" for descending). Allowed fields: ${
            orderingFields.join(", ")
          }.`
          : `Which field to use when ordering the results (prefix with "-" for descending).`;
        params.push({
          name: "ordering",
          in: "query",
          required: false,
          description: desc,
          schema: { type: "string" },
        });
      }
    }

    return params;
  }

  private simplifyQueryParamSchema(schema: OpenAPISchema): OpenAPISchema {
    const out: OpenAPISchema = {};
    if (typeof schema.type === "string") {
      out.type = schema.type;
    } else if (Array.isArray(schema.type)) {
      const nonNull = schema.type.filter((t) => t !== "null");
      out.type = nonNull.length === 1 ? nonNull[0] : "string";
    } else {
      out.type = "string";
    }
    if (schema.format) out.format = schema.format;
    if (schema.enum) {
      out.enum = schema.enum.filter((v) => v !== null);
    }
    return out;
  }

  private buildPaginationParameters(view: GenericAPIView): OpenAPIParameter[] {
    const paginator = view.getPaginator();
    if (!paginator) {
      return [];
    }

    const hook = paginator as CustomPaginationHook;
    if (typeof hook.getSchemaOperationParameters === "function") {
      return hook.getSchemaOperationParameters(view);
    }

    const params: OpenAPIParameter[] = [];

    if (paginator instanceof PageNumberPagination) {
      params.push({
        name: paginator.pageQueryParam,
        in: "query",
        required: false,
        description: "A page number within the paginated result set.",
        schema: { type: "integer", minimum: 1 },
      });
      if (paginator.pageSizeQueryParam) {
        params.push({
          name: paginator.pageSizeQueryParam,
          in: "query",
          required: false,
          description: "Number of results to return per page.",
          schema: {
            type: "integer",
            minimum: 1,
            maximum: paginator.maxPageSize,
            default: paginator.pageSize,
          },
        });
      }
    } else if (paginator instanceof LimitOffsetPagination) {
      params.push({
        name: paginator.limitQueryParam,
        in: "query",
        required: false,
        description: "Number of results to return per page.",
        schema: {
          type: "integer",
          minimum: 1,
          maximum: paginator.maxLimit,
          default: paginator.defaultLimit,
        },
      });
      params.push({
        name: paginator.offsetQueryParam,
        in: "query",
        required: false,
        description: "The initial index from which to return the results.",
        schema: { type: "integer", minimum: 0 },
      });
    } else if (paginator instanceof CursorPagination) {
      params.push({
        name: paginator.cursorQueryParam,
        in: "query",
        required: false,
        description: "The pagination cursor value.",
        schema: { type: "string" },
      });
      if (paginator.pageSizeQueryParam) {
        params.push({
          name: paginator.pageSizeQueryParam,
          in: "query",
          required: false,
          description: "Number of results to return per page.",
          schema: {
            type: "integer",
            minimum: 1,
            maximum: paginator.maxPageSize,
            default: paginator.pageSize,
          },
        });
      }
    }

    return params;
  }

  // ==========================================================================
  // Request Body
  // ==========================================================================

  private buildRequestBody(
    endpoint: DiscoveredEndpoint,
    instance: APIView,
    serializerClass: SerializerClass | null,
    inspector: SerializerInspector,
    extendMeta?: ExtendSchemaOptions,
  ): OpenAPIRequestBody | undefined {
    // Explicit `@extendSchema({ request: ... })` override
    if (extendMeta && "request" in extendMeta) {
      if (extendMeta.request === null) {
        return undefined;
      }
      if (extendMeta.request !== undefined) {
        return this.buildRequestBodyFromSpec(
          extendMeta.request,
          instance,
          inspector,
          endpoint.action === "partialUpdate",
        );
      }
    }

    if (!BODY_METHODS.has(endpoint.method)) {
      return undefined;
    }

    if (!serializerClass) {
      return undefined;
    }

    const isPartial = endpoint.action === "partialUpdate" ||
      endpoint.method === "PATCH";
    const schema = inspector.getSerializerRef(serializerClass, {
      partial: isPartial,
    });

    const mediaTypes = this.getRequestMediaTypes(
      instance,
      inspector.hasFileField(serializerClass),
    );
    const content: Record<string, OpenAPIMediaType> = {};
    for (const mediaType of mediaTypes) {
      content[mediaType] = { schema };
    }

    return {
      required: !isPartial,
      content,
    };
  }

  private buildRequestBodyFromSpec(
    spec: Exclude<SchemaRequestSpec, null>,
    instance: APIView,
    inspector: SerializerInspector,
    isPartial: boolean,
  ): OpenAPIRequestBody {
    let schema: OpenAPISchema;
    let required = !isPartial;
    let description: string | undefined;
    let hasFiles = false;

    if (isSerializerClass(spec)) {
      schema = inspector.getSerializerRef(spec, { partial: isPartial });
      hasFiles = inspector.hasFileField(spec);
    } else if (
      "serializer" in spec || "schema" in spec || "many" in spec ||
      "required" in spec
    ) {
      const desc = spec as {
        serializer?: SerializerClass;
        schema?: OpenAPISchema;
        many?: boolean;
        required?: boolean;
        description?: string;
      };
      if (desc.serializer) {
        schema = inspector.getSerializerRef(desc.serializer, {
          partial: isPartial,
          many: desc.many,
        });
        hasFiles = inspector.hasFileField(desc.serializer);
      } else {
        schema = desc.schema ?? { type: "object" };
      }
      if (desc.required !== undefined) required = desc.required;
      description = desc.description;
    } else {
      schema = spec as OpenAPISchema;
    }

    const mediaTypes = this.getRequestMediaTypes(instance, hasFiles);
    const content: Record<string, OpenAPIMediaType> = {};
    for (const mediaType of mediaTypes) {
      content[mediaType] = { schema };
    }

    return {
      ...(description ? { description } : {}),
      required,
      content,
    };
  }

  private getRequestMediaTypes(
    instance: APIView,
    preferMultipart: boolean,
  ): string[] {
    const parsers = instance.getParsers();
    const types = parsers.map((p) => p.mediaType).filter((m) => m !== "*/*");
    const unique = Array.from(new Set(types));
    if (unique.length === 0) {
      return ["application/json"];
    }
    if (preferMultipart && unique.includes("multipart/form-data")) {
      return [
        "multipart/form-data",
        ...unique.filter((t) => t !== "multipart/form-data"),
      ];
    }
    return unique;
  }

  // ==========================================================================
  // Security Schemes & Requirements
  // ==========================================================================

  private buildSecurity(
    endpoint: DiscoveredEndpoint,
    instance: APIView,
    securitySchemes: Record<string, OpenAPISecurityScheme>,
    extendMeta?: ExtendSchemaOptions,
  ): OpenAPISecurityRequirement[] | undefined {
    if (extendMeta?.security !== undefined) {
      return extendMeta.security;
    }

    const authenticators = instance.getAuthenticators();
    if (authenticators.length === 0) {
      return undefined;
    }

    const requirements: OpenAPISecurityRequirement[] = [];
    for (const auth of authenticators) {
      const { name, scheme } = this.inspectAuthenticator(auth);
      if (!(name in securitySchemes)) {
        securitySchemes[name] = scheme;
      }
      requirements.push({ [name]: [] });
    }

    // Check permissions to determine whether anonymous access is allowed
    const permissions = instance.getPermissions();
    if (this.allowsAnonymousAccess(permissions, endpoint.method)) {
      requirements.push({});
    }

    return requirements;
  }

  private inspectAuthenticator(
    auth: BaseAuthentication,
  ): { name: string; scheme: OpenAPISecurityScheme } {
    const hook = auth as CustomAuthHook;
    if (typeof hook.getSecurityScheme === "function") {
      return hook.getSecurityScheme();
    }

    if (auth instanceof JWTAuthentication) {
      return {
        name: "jwtAuth",
        scheme: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "JWT",
          description: "JWT Bearer token in the Authorization header.",
        },
      };
    }

    if (auth instanceof SessionAuthentication) {
      return {
        name: "cookieAuth",
        scheme: {
          type: "apiKey",
          in: "cookie",
          name: "sessionid",
          description: "Session cookie authentication.",
        },
      };
    }

    const rawName = auth.constructor.name || "customAuth";
    const schemeName = rawName.charAt(0).toLowerCase() + rawName.slice(1);
    return {
      name: schemeName,
      scheme: {
        type: "http",
        scheme: "bearer",
        description: `Authentication via ${rawName}.`,
      },
    };
  }

  private allowsAnonymousAccess(
    permissions: BasePermission[],
    method: HttpMethod,
  ): boolean {
    if (permissions.length === 0) {
      return true;
    }

    // If any permission strictly requires auth, anonymous access is not allowed
    for (const perm of permissions) {
      if (perm instanceof IsAuthenticated || perm instanceof IsAdminUser) {
        return false;
      }
      if (perm instanceof IsAuthenticatedOrReadOnly) {
        if (!SAFE_METHODS.has(method)) {
          return false;
        }
      }
    }

    return permissions.every(
      (perm) =>
        perm instanceof AllowAny ||
        (perm instanceof IsAuthenticatedOrReadOnly && SAFE_METHODS.has(method)),
    );
  }

  // ==========================================================================
  // Responses
  // ==========================================================================

  private buildResponses(
    endpoint: DiscoveredEndpoint,
    instance: APIView,
    serializerClass: SerializerClass | null,
    inspector: SerializerInspector,
    security: OpenAPISecurityRequirement[] | undefined,
    extendMeta?: ExtendSchemaOptions,
  ): Record<string, OpenAPIResponse> {
    const responseMediaTypes = this.getResponseMediaTypes(instance);

    // If `@extendSchema({ responses })` is explicitly provided, build from it
    if (extendMeta?.responses && Object.keys(extendMeta.responses).length > 0) {
      const responses: Record<string, OpenAPIResponse> = {};
      for (
        const [statusCode, spec] of Object.entries(extendMeta.responses)
      ) {
        responses[String(statusCode)] = this.buildResponseFromSpec(
          String(statusCode),
          spec,
          responseMediaTypes,
          inspector,
        );
      }
      return responses;
    }

    const responses: Record<string, OpenAPIResponse> = {};

    const makeContent = (
      schema: OpenAPISchema,
    ): Record<string, OpenAPIMediaType> => {
      const content: Record<string, OpenAPIMediaType> = {};
      for (const mediaType of responseMediaTypes) {
        content[mediaType] = { schema };
      }
      return content;
    };

    switch (endpoint.action) {
      case "list": {
        const itemSchema: OpenAPISchema = serializerClass
          ? inspector.getSerializerRef(serializerClass)
          : { type: "object" };
        const paginator = instance instanceof GenericAPIView
          ? instance.getPaginator()
          : null;

        let responseSchema: OpenAPISchema;
        if (paginator) {
          responseSchema = this.buildPaginatedResponseSchema(
            paginator,
            itemSchema,
            serializerClass,
            endpoint.basename,
            inspector,
          );
        } else {
          responseSchema = { type: "array", items: itemSchema };
        }

        responses["200"] = {
          description: "OK",
          content: makeContent(responseSchema),
        };
        break;
      }

      case "create": {
        const itemSchema: OpenAPISchema = serializerClass
          ? inspector.getSerializerRef(serializerClass)
          : { type: "object" };
        responses["201"] = {
          description: "Created",
          content: makeContent(itemSchema),
        };
        responses["400"] = { description: "Bad Request" };
        break;
      }

      case "retrieve": {
        const itemSchema: OpenAPISchema = serializerClass
          ? inspector.getSerializerRef(serializerClass)
          : { type: "object" };
        responses["200"] = {
          description: "OK",
          content: makeContent(itemSchema),
        };
        responses["404"] = { description: "Not Found" };
        break;
      }

      case "update":
      case "partialUpdate": {
        const itemSchema: OpenAPISchema = serializerClass
          ? inspector.getSerializerRef(serializerClass)
          : { type: "object" };
        responses["200"] = {
          description: "OK",
          content: makeContent(itemSchema),
        };
        responses["400"] = { description: "Bad Request" };
        responses["404"] = { description: "Not Found" };
        break;
      }

      case "destroy": {
        responses["204"] = { description: "No Content" };
        responses["404"] = { description: "Not Found" };
        break;
      }

      default: {
        // Custom @action or standalone APIView HTTP method
        if (endpoint.method === "DELETE") {
          responses["204"] = { description: "No Content" };
        } else if (serializerClass) {
          const itemSchema = inspector.getSerializerRef(serializerClass);
          const isCollectionGet = endpoint.method === "GET" &&
            endpoint.pathParams.length === 0 &&
            instance instanceof GenericAPIView;
          const schema = isCollectionGet
            ? { type: "array", items: itemSchema }
            : itemSchema;
          responses["200"] = {
            description: "OK",
            content: makeContent(schema),
          };
        } else {
          responses["200"] = {
            description: "OK",
            content: makeContent({ type: "object" }),
          };
        }
        break;
      }
    }

    // Document 401/403 when auth is required on this operation
    if (security && security.length > 0) {
      const isOptional = security.some((req) => Object.keys(req).length === 0);
      if (!isOptional) {
        responses["401"] = { description: "Unauthorized" };
        const perms = instance.getPermissions();
        if (perms.some((p) => p instanceof IsAdminUser)) {
          responses["403"] = { description: "Forbidden" };
        }
      }
    }

    return responses;
  }

  private buildPaginatedResponseSchema(
    paginator: BasePagination,
    itemSchema: OpenAPISchema,
    serializerClass: SerializerClass | null,
    basename: string | undefined,
    inspector: SerializerInspector,
  ): OpenAPISchema {
    const hook = paginator as CustomPaginationHook;
    if (typeof hook.getPaginatedResponseSchema === "function") {
      return hook.getPaginatedResponseSchema(itemSchema);
    }

    const baseName = serializerClass
      ? deriveSerializerComponentName(serializerClass)
      : (basename
        ? basename.charAt(0).toUpperCase() + basename.slice(1)
        : "Item");

    const envelope: OpenAPISchema = {
      type: "object",
      required: ["count", "next", "previous", "results"],
      properties: {
        count: { type: "integer" },
        next: { type: ["string", "null"], format: "uri" },
        previous: { type: ["string", "null"], format: "uri" },
        results: {
          type: "array",
          items: itemSchema,
        },
      },
    };

    const componentName = inspector.registerNamedSchema(
      `Paginated${baseName}List`,
      envelope,
    );
    return { $ref: `#/components/schemas/${componentName}` };
  }

  private buildResponseFromSpec(
    statusCode: string,
    spec: SchemaResponseSpec,
    mediaTypes: string[],
    inspector: SerializerInspector,
  ): OpenAPIResponse {
    const defaultDescription = STATUS_DESCRIPTIONS[statusCode] ?? "Response";

    if (spec === null) {
      return { description: defaultDescription };
    }

    let schema: OpenAPISchema;
    let description = defaultDescription;

    if (isSerializerClass(spec)) {
      schema = inspector.getSerializerRef(spec);
    } else if (
      "serializer" in spec || "schema" in spec || "many" in spec ||
      ("description" in spec && !("type" in spec) && !("$ref" in spec) &&
        !("properties" in spec) && !("anyOf" in spec) && !("oneOf" in spec) &&
        !("allOf" in spec))
    ) {
      const desc = spec as {
        serializer?: SerializerClass;
        schema?: OpenAPISchema;
        many?: boolean;
        description?: string;
      };
      if (desc.description) description = desc.description;
      if (desc.serializer) {
        schema = inspector.getSerializerRef(desc.serializer, {
          many: desc.many,
        });
      } else if (desc.schema) {
        schema = desc.many
          ? { type: "array", items: desc.schema }
          : desc.schema;
      } else {
        return { description };
      }
    } else {
      schema = spec as OpenAPISchema;
    }

    const content: Record<string, OpenAPIMediaType> = {};
    for (const mediaType of mediaTypes) {
      content[mediaType] = { schema };
    }

    return { description, content };
  }

  private getResponseMediaTypes(instance: APIView): string[] {
    const renderers = instance.getRenderers();
    const apiRenderers = renderers.filter(
      (r) => !(r instanceof BrowsableAPIRenderer),
    );
    const selected = apiRenderers.length > 0 ? apiRenderers : renderers;
    const unique = Array.from(new Set(selected.map((r) => r.mediaType)));
    return unique.length > 0 ? unique : ["application/json"];
  }

  // ==========================================================================
  // Misc Introspection Helpers
  // ==========================================================================

  private getLookupUrlKwarg(instance: unknown): string {
    const viewset = instance as {
      getLookupUrlKwarg?: () => string;
      lookupUrlKwarg?: string;
      lookupField?: string;
    };
    if (typeof viewset.getLookupUrlKwarg === "function") {
      return viewset.getLookupUrlKwarg();
    }
    return viewset.lookupUrlKwarg ?? viewset.lookupField ?? "id";
  }

  private tryGetSerializerClass(instance: APIView): SerializerClass | null {
    if (instance instanceof GenericAPIView) {
      try {
        return instance.getSerializerClass();
      } catch {
        return instance.serializerClass ?? null;
      }
    }
    const maybe = (instance as { serializerClass?: SerializerClass })
      .serializerClass;
    return maybe ?? null;
  }

  private getModelField(
    view: GenericAPIView,
    fieldName: string,
  ): ModelFieldLike | undefined {
    if (!view.model) {
      return undefined;
    }
    try {
      const modelInstance = new view.model() as unknown as {
        getFields?: () => Record<string, ModelFieldLike>;
      };
      if (typeof modelInstance.getFields === "function") {
        return modelInstance.getFields()[fieldName];
      }
    } catch {
      // Ignore model instantiation errors
    }
    return undefined;
  }

  private deriveTagFromPrefix(prefix: string, basename: string): string {
    const segments = prefix.split("/").filter((s) =>
      s.length > 0 && !s.startsWith("{") && !s.startsWith(":")
    );
    return segments[segments.length - 1] ?? basename;
  }

  private deriveTagFromPath(openApiPath: string, fallback: string): string {
    const segments = openApiPath.split("/").filter((s) =>
      s.length > 0 && !s.startsWith("{")
    );
    // Skip common leading version/api prefixes like "api", "v1" when a more
    // specific resource segment follows.
    for (const seg of segments) {
      if (seg === "api" || /^v\d+$/.test(seg)) {
        continue;
      }
      return seg;
    }
    return segments[0] ?? fallback;
  }

  private deriveOperationId(endpoint: DiscoveredEndpoint): string {
    const base = toSnakeCase(endpoint.basename || endpoint.tagHint || "api");
    const actionSlug = toSnakeCase(endpoint.action);
    return `${base}_${actionSlug}`;
  }

  private allocateOperationId(
    preferred: string,
    used: Set<string>,
  ): string {
    if (!used.has(preferred)) {
      used.add(preferred);
      return preferred;
    }
    let counter = 2;
    while (used.has(`${preferred}_${counter}`)) {
      counter++;
    }
    const unique = `${preferred}_${counter}`;
    used.add(unique);
    return unique;
  }

  private deriveSummary(endpoint: DiscoveredEndpoint): string {
    const resource = humanize(endpoint.basename || endpoint.tagHint || "item");
    switch (endpoint.action) {
      case "list":
        return `List ${resource}`;
      case "create":
        return `Create ${resource}`;
      case "retrieve":
        return `Retrieve ${resource}`;
      case "update":
        return `Update ${resource}`;
      case "partialUpdate":
        return `Partially update ${resource}`;
      case "destroy":
        return `Delete ${resource}`;
      default: {
        const actionLabel = humanize(endpoint.action);
        return `${actionLabel.charAt(0).toUpperCase()}${
          actionLabel.slice(1)
        } ${resource}`;
      }
    }
  }
}
