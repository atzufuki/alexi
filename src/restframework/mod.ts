/**
 * Alexi's Django REST Framework-style toolkit for building APIs.
 *
 * `@alexi/restframework` layers `APIView`, `GenericAPIView`, composable model
 * mixins, `ViewSet`/`ModelViewSet`, serializers, parsers, exceptions, HTTP
 * status constants, routers, permissions, authentication, pagination,
 * throttling, versioning, and renderers on top of Alexi's URL system and ORM.
 *
 * @module @alexi/restframework
 */

// ============================================================================
// App Configuration
// ============================================================================

import type { AppConfig } from "@alexi/core/apps";

/**
 * App configuration for `@alexi/restframework`.
 */
export const RestFrameworkConfig: AppConfig = {
  name: "alexi_restframework",
  verboseName: "Alexi REST Framework",
  appPath: new URL("./", import.meta.url).href,
};

// ============================================================================
// HTTP Status Constants
// ============================================================================

export {
  HTTP_100_CONTINUE,
  HTTP_101_SWITCHING_PROTOCOLS,
  HTTP_102_PROCESSING,
  HTTP_103_EARLY_HINTS,
  HTTP_200_OK,
  HTTP_201_CREATED,
  HTTP_202_ACCEPTED,
  HTTP_203_NON_AUTHORITATIVE_INFORMATION,
  HTTP_204_NO_CONTENT,
  HTTP_205_RESET_CONTENT,
  HTTP_206_PARTIAL_CONTENT,
  HTTP_207_MULTI_STATUS,
  HTTP_208_ALREADY_REPORTED,
  HTTP_226_IM_USED,
  HTTP_300_MULTIPLE_CHOICES,
  HTTP_301_MOVED_PERMANENTLY,
  HTTP_302_FOUND,
  HTTP_303_SEE_OTHER,
  HTTP_304_NOT_MODIFIED,
  HTTP_305_USE_PROXY,
  HTTP_307_TEMPORARY_REDIRECT,
  HTTP_308_PERMANENT_REDIRECT,
  HTTP_400_BAD_REQUEST,
  HTTP_401_UNAUTHORIZED,
  HTTP_402_PAYMENT_REQUIRED,
  HTTP_403_FORBIDDEN,
  HTTP_404_NOT_FOUND,
  HTTP_405_METHOD_NOT_ALLOWED,
  HTTP_406_NOT_ACCEPTABLE,
  HTTP_407_PROXY_AUTHENTICATION_REQUIRED,
  HTTP_408_REQUEST_TIMEOUT,
  HTTP_409_CONFLICT,
  HTTP_410_GONE,
  HTTP_411_LENGTH_REQUIRED,
  HTTP_412_PRECONDITION_FAILED,
  HTTP_413_REQUEST_ENTITY_TOO_LARGE,
  HTTP_414_REQUEST_URI_TOO_LONG,
  HTTP_415_UNSUPPORTED_MEDIA_TYPE,
  HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE,
  HTTP_417_EXPECTATION_FAILED,
  HTTP_418_IM_A_TEAPOT,
  HTTP_422_UNPROCESSABLE_ENTITY,
  HTTP_423_LOCKED,
  HTTP_424_FAILED_DEPENDENCY,
  HTTP_426_UPGRADE_REQUIRED,
  HTTP_428_PRECONDITION_REQUIRED,
  HTTP_429_TOO_MANY_REQUESTS,
  HTTP_431_REQUEST_HEADER_FIELDS_TOO_LARGE,
  HTTP_451_UNAVAILABLE_FOR_LEGAL_REASONS,
  HTTP_500_INTERNAL_SERVER_ERROR,
  HTTP_501_NOT_IMPLEMENTED,
  HTTP_502_BAD_GATEWAY,
  HTTP_503_SERVICE_UNAVAILABLE,
  HTTP_504_GATEWAY_TIMEOUT,
  HTTP_505_HTTP_VERSION_NOT_SUPPORTED,
  HTTP_507_INSUFFICIENT_STORAGE,
  HTTP_508_LOOP_DETECTED,
  HTTP_510_NOT_EXTENDED,
  HTTP_511_NETWORK_AUTHENTICATION_REQUIRED,
  isClientError,
  isInformational,
  isRedirect,
  isServerError,
  isSuccess,
  status,
} from "./status.ts";

// ============================================================================
// Exceptions & Centralized Exception Handler
// ============================================================================

export {
  APIException,
  AuthenticationFailed,
  exceptionHandler,
  MethodNotAllowed,
  NotAcceptable,
  NotAuthenticated,
  NotFound,
  ParseError,
  PermissionDenied,
  Throttled,
  UnsupportedMediaType,
  ValidationError,
} from "./exceptions.ts";

export type {
  ErrorDetail,
  ExceptionHandler,
  ExceptionHandlerContext,
  ValidationErrorDetail,
  ValidationErrors,
} from "./exceptions.ts";

// ============================================================================
// Parsers
// ============================================================================

export {
  BaseParser,
  DEFAULT_PARSER_CLASSES,
  extractMediaType,
  FormParser,
  JSONParser,
  MultiPartParser,
  parseRequestWithParsers,
  selectParser,
} from "./parsers/mod.ts";

export type { ParserClass } from "./parsers/mod.ts";

// ============================================================================
// Class-Based API Views & Mixins
// ============================================================================

export {
  APIView,
  CreateAPIView,
  CreateModelMixin,
  DestroyAPIView,
  DestroyModelMixin,
  GenericAPIView,
  ListAPIView,
  ListCreateAPIView,
  ListModelMixin,
  RetrieveAPIView,
  RetrieveDestroyAPIView,
  RetrieveModelMixin,
  RetrieveUpdateAPIView,
  RetrieveUpdateDestroyAPIView,
  UpdateAPIView,
  UpdateModelMixin,
} from "./views/mod.ts";

export type {
  APIViewContext,
  CreateMixin,
  DestroyMixin,
  GenericViewConstructor,
  ListMixin,
  MixinConstructor,
  RetrieveMixin,
  UpdateMixin,
} from "./views/mod.ts";

// ============================================================================
// Serializers
// ============================================================================

// Field types
export {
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
  PrimaryKeyRelatedField,
  SerializerField,
  SerializerMethodField,
  TextField,
  URLField,
  UUIDField,
} from "./serializers/mod.ts";

// Serializer classes
export {
  createModelSerializer,
  FieldValidationError,
  ModelSerializer,
  Serializer,
  SerializerValidationError,
} from "./serializers/mod.ts";

// Serializer types
export type {
  BaseFieldOptions,
  CharFieldOptions,
  ChoiceFieldOptions,
  FieldValidationResult,
  FileFieldOptions,
  FloatFieldOptions,
  IntegerFieldOptions,
  ListFieldOptions,
  ModelClass,
  ModelSerializerMeta,
  PrimaryKeyRelatedFieldOptions,
  SerializerFieldOptions,
  SerializerFieldOrNested,
  SerializerMethodFieldOptions,
  SerializerOptions,
} from "./serializers/mod.ts";

// ============================================================================
// ViewSets
// ============================================================================

export {
  action,
  GenericViewSet,
  getActions,
  ModelViewSet,
  NotFoundError,
  parseRequestData,
  ReadOnlyModelViewSet,
  ViewSet,
  ViewSetMixin,
} from "./viewsets/mod.ts";

// ViewSet types
export type {
  ActionMetadata,
  ActionOptions,
  ActionType,
  APIViewConstructor,
  HttpMethod,
  ModelWithManager,
  SerializerClass,
  ViewSetClass,
  ViewSetContext,
  ViewSetMixinConstructor,
  ViewSetMixinStatic,
} from "./viewsets/mod.ts";

// ============================================================================
// Routers
// ============================================================================

export { DefaultRouter, SimpleRouter } from "./routers/mod.ts";

export type {
  DefaultRouterOptions,
  RegisteredViewSet,
  RegisterOptions,
  SimpleRouterOptions,
} from "./routers/mod.ts";

// ============================================================================
// Filters
// ============================================================================

export {
  OrderingFilter,
  QueryParamFilterBackend,
  SearchFilter,
} from "./filters/mod.ts";

export type { FilterableViewSet, FilterBackend } from "./filters/mod.ts";

// ============================================================================
// Permissions
// ============================================================================

export {
  AllowAny,
  And,
  BasePermission,
  DenyAll,
  IsAdminUser,
  IsAuthenticated,
  IsAuthenticatedOrReadOnly,
  Not,
  Or,
} from "./permissions/mod.ts";

export type { PermissionClass } from "./permissions/mod.ts";

// ============================================================================
// Pagination
// ============================================================================

export {
  BasePagination,
  CursorPagination,
  LimitOffsetPagination,
  PageNumberPagination,
} from "./pagination/mod.ts";

export type {
  PaginatedResponse,
  PaginationClass,
  PaginationContext,
} from "./pagination/mod.ts";

// ============================================================================
// Renderers / Content Negotiation
// ============================================================================

export {
  BaseRenderer,
  BrowsableAPIRenderer,
  CSVRenderer,
  JSONRenderer,
  parseAcceptHeader,
  selectRenderer,
  XMLRenderer,
} from "./renderers/mod.ts";

export type {
  AcceptEntry,
  BrowsableAPIRendererOptions,
  ContentNegotiationOptions,
  NegotiationResult,
  RenderContext,
  RendererClass,
} from "./renderers/mod.ts";

// ============================================================================
// Throttling
// ============================================================================

export {
  AnonRateThrottle,
  BaseThrottle,
  clearThrottleCache,
  getThrottleCache,
  parseRate,
  ScopedRateThrottle,
  setThrottleCache,
  UserRateThrottle,
} from "./throttling/mod.ts";

export type { ParsedRate, ThrottleClass } from "./throttling/mod.ts";

// ============================================================================
// Versioning
// ============================================================================

export {
  AcceptHeaderVersioning,
  BaseVersioning,
  QueryParameterVersioning,
  URLPathVersioning,
  VersionNotAllowedError,
} from "./versioning/mod.ts";

export type { VersioningClass, VersioningConfig } from "./versioning/mod.ts";

// ============================================================================
// Authentication
// ============================================================================

export {
  BaseAuthentication,
  JWTAuthentication,
  SessionAuthentication,
} from "./authentication/mod.ts";

export type {
  AuthenticatedUser,
  AuthenticationClass,
} from "./authentication/mod.ts";

// ============================================================================
// OpenAPI 3.1 Schema Generation & Interactive Docs Views
// ============================================================================

export {
  deriveSerializerComponentName,
  extendSchema,
  getClassSchemaMetadata,
  getMethodSchemaMetadata,
  getOperationSchemaMetadata,
  HTMLDocsRenderer,
  inspectModelFieldType,
  makeSchemaNullable,
  OpenAPIJSONRenderer,
  OpenAPIView,
  ScalarDocsView,
  SchemaGenerator,
  SerializerInspector,
  SwaggerUIView,
} from "./schema/mod.ts";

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
  OpenAPIViewOptions,
  ScalarDocsViewOptions,
  SchemaGeneratorOptions,
  SchemaRequestSpec,
  SchemaResponseSpec,
  SwaggerUIViewOptions,
} from "./schema/mod.ts";
