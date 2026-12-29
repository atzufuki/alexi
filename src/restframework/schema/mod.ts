/**
 * OpenAPI 3.1 schema generation and interactive API documentation views for
 * Alexi REST Framework (inspired by `drf-spectacular`).
 *
 * Automatically introspects `SimpleRouter`/`DefaultRouter`, `@alexi/core/urls`
 * `URLPattern`s, `APIView`/`GenericAPIView`/`ModelViewSet`, custom `@action`
 * methods, filter backends, pagination classes, authentication/permission
 * classes, and `Serializer`/`ModelSerializer` definitions.
 *
 * @module @alexi/restframework/schema
 */

export { SchemaGenerator } from "./generator.ts";

export {
  HTMLDocsRenderer,
  OpenAPIJSONRenderer,
  OpenAPIView,
  ScalarDocsView,
  SwaggerUIView,
} from "./views.ts";

export type {
  OpenAPIViewOptions,
  ScalarDocsViewOptions,
  SwaggerUIViewOptions,
} from "./views.ts";

export {
  extendSchema,
  getClassSchemaMetadata,
  getMethodSchemaMetadata,
  getOperationSchemaMetadata,
} from "./decorators.ts";

export {
  deriveSerializerComponentName,
  inspectModelFieldType,
  makeSchemaNullable,
  SerializerInspector,
} from "./serializer_inspector.ts";

export type {
  ExtendSchemaOptions,
  OpenAPIComponents,
  OpenAPIContact,
  OpenAPIDocument,
  OpenAPIExternalDocs,
  OpenAPIHeader,
  OpenAPIHttpMethod,
  OpenAPIInfo,
  OpenAPILicense,
  OpenAPIMediaType,
  OpenAPIOperation,
  OpenAPIParameter,
  OpenAPIParameterLocation,
  OpenAPIPathItem,
  OpenAPIRequestBody,
  OpenAPIResponse,
  OpenAPISchema,
  OpenAPISecurityRequirement,
  OpenAPISecurityScheme,
  OpenAPIServer,
  OpenAPIServerVariable,
  OpenAPITag,
  SchemaGeneratorOptions,
  SchemaRequestSpec,
  SchemaResponseSpec,
} from "./types.ts";
