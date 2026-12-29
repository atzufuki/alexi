/**
 * OpenAPI 3.1.0 TypeScript type definitions for Alexi REST Framework.
 *
 * Models the OpenAPI Specification 3.1.0 (aligned with JSON Schema Draft
 * 2020-12), plus schema generator configuration and view-level metadata
 * customization types.
 *
 * @module @alexi/restframework/schema/types
 */

import type { URLPattern } from "@alexi/core/urls";
import type { SimpleRouter } from "../routers/default_router.ts";
import type { SerializerClass } from "../views/generic_api_view.ts";

// ============================================================================
// OpenAPI 3.1.0 Document Structure
// ============================================================================

/**
 * Contact information for the exposed API.
 */
export interface OpenAPIContact {
  /** Identifying name of the contact person/organization. */
  name?: string;
  /** URL pointing to the contact information. */
  url?: string;
  /** Email address of the contact person/organization. */
  email?: string;
}

/**
 * License information for the exposed API.
 */
export interface OpenAPILicense {
  /** License name used for the API. */
  name: string;
  /** SPDX license expression for the API (OpenAPI 3.1). */
  identifier?: string;
  /** URL to the license used for the API. */
  url?: string;
}

/**
 * Metadata about the API.
 */
export interface OpenAPIInfo {
  /** Title of the API. */
  title: string;
  /** Version of the OpenAPI document. */
  version: string;
  /** Short summary of the API (OpenAPI 3.1). */
  summary?: string;
  /** Description of the API (CommonMark syntax allowed). */
  description?: string;
  /** URL to the Terms of Service for the API. */
  termsOfService?: string;
  /** Contact information for the exposed API. */
  contact?: OpenAPIContact;
  /** License information for the exposed API. */
  license?: OpenAPILicense;
}

/**
 * Server variable for server URL template substitution.
 */
export interface OpenAPIServerVariable {
  /** Enumeration of string values to be used if the substitution options are from a limited set. */
  enum?: string[];
  /** Default value to use for substitution. */
  default: string;
  /** Optional description for the server variable. */
  description?: string;
}

/**
 * An object representing a Server.
 */
export interface OpenAPIServer {
  /** URL to the target host (may contain `{variable}` substitutions). */
  url: string;
  /** Optional description of the host designated by the URL. */
  description?: string;
  /** Map between a variable name and its value used for substitution in the URL template. */
  variables?: Record<string, OpenAPIServerVariable>;
}

/**
 * External documentation link.
 */
export interface OpenAPIExternalDocs {
  /** Short description of the target documentation. */
  description?: string;
  /** URL for the target documentation. */
  url: string;
}

/**
 * Metadata for a single tag used by the OpenAPI document.
 */
export interface OpenAPITag {
  /** Name of the tag. */
  name: string;
  /** Description for the tag (CommonMark syntax allowed). */
  description?: string;
  /** Additional external documentation for this tag. */
  externalDocs?: OpenAPIExternalDocs;
}

// ============================================================================
// JSON Schema 2020-12 / OpenAPI 3.1 Schema Object
// ============================================================================

/**
 * OpenAPI 3.1 / JSON Schema 2020-12 Schema Object.
 *
 * Nullable types in OpenAPI 3.1 use type arrays (e.g. `["string", "null"]`)
 * or `anyOf: [{ $ref: "..." }, { type: "null" }]` rather than OpenAPI 3.0's
 * `nullable` keyword.
 */
export interface OpenAPISchema {
  /** JSON Schema reference URI (e.g. `"#/components/schemas/Todo"`). */
  $ref?: string;
  /** JSON Schema type or union of types (e.g. `"string"` or `["string", "null"]`). */
  type?: string | string[];
  /** Semantic format modifier (e.g. `"email"`, `"uri"`, `"uuid"`, `"date-time"`, `"date"`, `"binary"`). */
  format?: string;
  /** Human-readable title for the schema. */
  title?: string;
  /** Human-readable description for the schema. */
  description?: string;
  /** Default value for the schema. */
  default?: unknown;
  /** Allowed literal values. */
  enum?: unknown[];
  /** Constant literal value. */
  const?: unknown;
  /** Object property schemas. */
  properties?: Record<string, OpenAPISchema>;
  /** Required property names on an object schema. */
  required?: string[];
  /** Schema or boolean controlling additional properties on an object schema. */
  additionalProperties?: boolean | OpenAPISchema;
  /** Item schema for array types. */
  items?: OpenAPISchema;
  /** Minimum string length. */
  minLength?: number;
  /** Maximum string length. */
  maxLength?: number;
  /** Regular expression pattern for string validation. */
  pattern?: string;
  /** Minimum inclusive numeric value. */
  minimum?: number;
  /** Maximum inclusive numeric value. */
  maximum?: number;
  /** Exclusive minimum numeric value. */
  exclusiveMinimum?: number;
  /** Exclusive maximum numeric value. */
  exclusiveMaximum?: number;
  /** Minimum number of array items. */
  minItems?: number;
  /** Maximum number of array items. */
  maxItems?: number;
  /** Whether the field is read-only (present in responses, omitted from writes). */
  readOnly?: boolean;
  /** Whether the field is write-only (accepted in writes, omitted from responses). */
  writeOnly?: boolean;
  /** Whether the field or schema is deprecated. */
  deprecated?: boolean;
  /** Content media type for string-encoded content (OpenAPI 3.1). */
  contentMediaType?: string;
  /** Content encoding (e.g. `"base64"`) for string-encoded content (OpenAPI 3.1). */
  contentEncoding?: string;
  /** Composition: instance must validate against all subschemas. */
  allOf?: OpenAPISchema[];
  /** Composition: instance must validate against at least one subschema. */
  anyOf?: OpenAPISchema[];
  /** Composition: instance must validate against exactly one subschema. */
  oneOf?: OpenAPISchema[];
  /** Example value (single). */
  example?: unknown;
  /** Example values array (JSON Schema 2020-12 / OpenAPI 3.1). */
  examples?: unknown[];
}

// ============================================================================
// Parameters, Request Bodies, Responses, and Operations
// ============================================================================

/**
 * Allowed locations for an OpenAPI parameter.
 */
export type OpenAPIParameterLocation = "query" | "header" | "path" | "cookie";

/**
 * Single operation parameter description.
 */
export interface OpenAPIParameter {
  /** Name of the parameter (case-sensitive). */
  name: string;
  /** Location of the parameter. */
  in: OpenAPIParameterLocation;
  /** Brief description of the parameter. */
  description?: string;
  /** Whether this parameter is mandatory (MUST be `true` when `in` is `"path"`). */
  required?: boolean;
  /** Whether the parameter is deprecated. */
  deprecated?: boolean;
  /** Schema defining the type used for the parameter. */
  schema?: OpenAPISchema;
  /** Example of the parameter's potential value. */
  example?: unknown;
}

/**
 * Media type object providing schema and examples for a content type.
 */
export interface OpenAPIMediaType {
  /** Schema defining the content of the request, response, or parameter. */
  schema?: OpenAPISchema;
  /** Example of the media type. */
  example?: unknown;
  /** Map of named examples. */
  examples?: Record<string, { summary?: string; value: unknown }>;
}

/**
 * Single request body description.
 */
export interface OpenAPIRequestBody {
  /** Brief description of the request body. */
  description?: string;
  /** Content of the request body keyed by media type (e.g. `"application/json"`). */
  content: Record<string, OpenAPIMediaType>;
  /** Whether the request body is required in the request. */
  required?: boolean;
}

/**
 * Response header description.
 */
export interface OpenAPIHeader {
  /** Description of the header. */
  description?: string;
  /** Whether the header is required. */
  required?: boolean;
  /** Schema for the header value. */
  schema?: OpenAPISchema;
}

/**
 * Single response from an API operation.
 */
export interface OpenAPIResponse {
  /** Description of the response (required by OpenAPI 3.1). */
  description: string;
  /** Maps header names to their definitions. */
  headers?: Record<string, OpenAPIHeader>;
  /** Maps media types to their content definitions. */
  content?: Record<string, OpenAPIMediaType>;
}

/**
 * Security requirement object mapping security scheme names to required scopes.
 * An empty object `{}` indicates optional authentication.
 */
export type OpenAPISecurityRequirement = Record<string, string[]>;

/**
 * Single API operation on a path.
 */
export interface OpenAPIOperation {
  /** List of tags for API documentation grouping. */
  tags?: string[];
  /** Short summary of what the operation does. */
  summary?: string;
  /** Verbose explanation of the operation behavior. */
  description?: string;
  /** Additional external documentation for this operation. */
  externalDocs?: OpenAPIExternalDocs;
  /** Unique string used to identify the operation across the document. */
  operationId?: string;
  /** Parameters applicable for this operation. */
  parameters?: OpenAPIParameter[];
  /** Request body applicable for this operation. */
  requestBody?: OpenAPIRequestBody;
  /** Expected responses keyed by HTTP status code string (e.g. `"200"`, `"201"`, `"400"`). */
  responses: Record<string, OpenAPIResponse>;
  /** Whether this operation is deprecated. */
  deprecated?: boolean;
  /** Security mechanisms applicable to this operation. */
  security?: OpenAPISecurityRequirement[];
}

/**
 * Lowercase HTTP method names supported in OpenAPI Path Item Objects.
 */
export type OpenAPIHttpMethod =
  | "get"
  | "put"
  | "post"
  | "delete"
  | "options"
  | "head"
  | "patch"
  | "trace";

/**
 * Operations available on a single path.
 */
export interface OpenAPIPathItem {
  /** Optional summary applying to all operations in this path. */
  summary?: string;
  /** Optional description applying to all operations in this path. */
  description?: string;
  /** GET operation. */
  get?: OpenAPIOperation;
  /** PUT operation. */
  put?: OpenAPIOperation;
  /** POST operation. */
  post?: OpenAPIOperation;
  /** DELETE operation. */
  delete?: OpenAPIOperation;
  /** OPTIONS operation. */
  options?: OpenAPIOperation;
  /** HEAD operation. */
  head?: OpenAPIOperation;
  /** PATCH operation. */
  patch?: OpenAPIOperation;
  /** TRACE operation. */
  trace?: OpenAPIOperation;
  /** Parameters applicable to all operations under this path. */
  parameters?: OpenAPIParameter[];
}

// ============================================================================
// Security Schemes & Components
// ============================================================================

/**
 * Security scheme definition in `components.securitySchemes`.
 */
export interface OpenAPISecurityScheme {
  /** Type of security scheme. */
  type: "apiKey" | "http" | "mutualTLS" | "oauth2" | "openIdConnect";
  /** Description for the security scheme. */
  description?: string;
  /** Name of the header, query, or cookie parameter (`apiKey` only). */
  name?: string;
  /** Location of the API key (`apiKey` only). */
  in?: "query" | "header" | "cookie";
  /** HTTP Authorization scheme name, e.g. `"bearer"`, `"basic"` (`http` only). */
  scheme?: string;
  /** Hint to the client on bearer token format, e.g. `"JWT"` (`http` bearer only). */
  bearerFormat?: string;
  /** OpenID Connect discovery URL (`openIdConnect` only). */
  openIdConnectUrl?: string;
  /** OAuth2 flow configuration (`oauth2` only). */
  flows?: Record<string, unknown>;
}

/**
 * Reusable objects for different aspects of the OpenAPI specification.
 */
export interface OpenAPIComponents {
  /** Reusable Schema Objects keyed by component name. */
  schemas?: Record<string, OpenAPISchema>;
  /** Reusable Security Scheme Objects keyed by scheme name. */
  securitySchemes?: Record<string, OpenAPISecurityScheme>;
  /** Reusable Parameter Objects. */
  parameters?: Record<string, OpenAPIParameter>;
  /** Reusable Response Objects. */
  responses?: Record<string, OpenAPIResponse>;
  /** Reusable Header Objects. */
  headers?: Record<string, OpenAPIHeader>;
}

/**
 * Root OpenAPI 3.1.0 Document Object.
 */
export interface OpenAPIDocument {
  /** OpenAPI Specification version string (`"3.1.0"`). */
  openapi: "3.1.0";
  /** Metadata about the API. */
  info: OpenAPIInfo;
  /** Optional JSON Schema dialect identifier. */
  jsonSchemaDialect?: string;
  /** Connectivity information for target servers. */
  servers?: OpenAPIServer[];
  /** Available paths and operations for the API. */
  paths: Record<string, OpenAPIPathItem>;
  /** Reusable schemas, security schemes, and other components. */
  components?: OpenAPIComponents;
  /** Global security requirements for the API. */
  security?: OpenAPISecurityRequirement[];
  /** List of tags used by the document with additional metadata. */
  tags?: OpenAPITag[];
  /** Additional external documentation. */
  externalDocs?: OpenAPIExternalDocs;
}

// ============================================================================
// Schema Customization & Generator Options
// ============================================================================

/**
 * Response specification accepted by `@extendSchema({ responses })`.
 *
 * Accepts a serializer class, a raw {@link OpenAPISchema}, a descriptor with
 * `{ serializer, many?, description? }`, or `null` (empty response body).
 */
export type SchemaResponseSpec =
  | SerializerClass
  | OpenAPISchema
  | {
    /** Serializer class describing the response payload. */
    serializer?: SerializerClass;
    /** Raw OpenAPI schema describing the response payload. */
    schema?: OpenAPISchema;
    /** Whether the response payload is an array of serializer items. */
    many?: boolean;
    /** Response description. */
    description?: string;
  }
  | null;

/**
 * Request body specification accepted by `@extendSchema({ request })`.
 */
export type SchemaRequestSpec =
  | SerializerClass
  | OpenAPISchema
  | {
    /** Serializer class describing the request body. */
    serializer?: SerializerClass;
    /** Raw OpenAPI schema describing the request body. */
    schema?: OpenAPISchema;
    /** Whether the request body is an array of serializer items. */
    many?: boolean;
    /** Whether the request body is required. */
    required?: boolean;
    /** Request body description. */
    description?: string;
  }
  | null;

/**
 * Metadata overrides attached to a View, ViewSet, or action method via
 * `@extendSchema(...)`.
 */
export interface ExtendSchemaOptions {
  /** Short operation summary. */
  summary?: string;
  /** Detailed operation description. */
  description?: string;
  /** Tags to group this operation under. */
  tags?: string[];
  /** Explicit unique `operationId`. */
  operationId?: string;
  /** Mark this operation (or all operations on a view) as deprecated. */
  deprecated?: boolean;
  /** Override request body schema or serializer (`null` suppresses requestBody). */
  request?: SchemaRequestSpec;
  /** Override or add responses keyed by HTTP status code (e.g. `200`, `"201"`). */
  responses?: Record<number | string, SchemaResponseSpec>;
  /** Additional parameters to merge onto the operation. */
  parameters?: OpenAPIParameter[];
  /** Override security requirements for this operation. */
  security?: OpenAPISecurityRequirement[];
  /** Exclude this view or action from the generated OpenAPI document. */
  exclude?: boolean;
}

/**
 * Options for configuring {@link SchemaGenerator}.
 */
export interface SchemaGeneratorOptions {
  /** API title (`info.title`, default: `"Alexi API"`). */
  title?: string;
  /** API version (`info.version`, default: `"1.0.0"`). */
  version?: string;
  /** Short API summary (`info.summary`). */
  summary?: string;
  /** Detailed API description (`info.description`). */
  description?: string;
  /** Terms of service URL (`info.termsOfService`). */
  termsOfService?: string;
  /** Contact information (`info.contact`). */
  contact?: OpenAPIContact;
  /** License information (`info.license`). */
  license?: OpenAPILicense;
  /** Target server entries (`servers`). */
  servers?: OpenAPIServer[];
  /** Tag metadata definitions (`tags`). */
  tags?: OpenAPITag[];
  /** External documentation link (`externalDocs`). */
  externalDocs?: OpenAPIExternalDocs;
  /** Single router to introspect (convenience shorthand for `routers: [router]`). */
  router?: SimpleRouter;
  /** Routers to introspect. */
  routers?: SimpleRouter[];
  /**
   * URL patterns (or a lazy provider function returning URL patterns) to
   * introspect, supporting `path()`, `rePath()`, `include()`, `router.urls`,
   * and standalone `APIView.asView()` / `GenericAPIView.asView()` routes.
   */
  patterns?: ReadonlyArray<URLPattern> | (() => ReadonlyArray<URLPattern>);
  /**
   * Optional URL path prefix prepended to router-derived routes
   * (e.g. `"/api"` or `"/api/v1"`).
   */
  prefix?: string;
  /**
   * Additional custom security schemes to include in `components.securitySchemes`.
   */
  securitySchemes?: Record<string, OpenAPISecurityScheme>;
}
