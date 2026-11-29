/**
 * GenericViewSet, ReadOnlyModelViewSet, and ModelViewSet for Alexi REST Framework.
 *
 * Follows DRF's exact class hierarchy:
 * `APIView` → `GenericAPIView` → `GenericViewSet` → `ReadOnlyModelViewSet` / `ModelViewSet`.
 *
 * @module @alexi/restframework/viewsets/model_viewset
 */

import { NotFound } from "../exceptions.ts";
import {
  type BaseParser,
  DEFAULT_PARSER_CLASSES,
  extractMediaType,
  JSONParser,
  selectParser,
} from "../parsers/mod.ts";
import { UnsupportedMediaType } from "../exceptions.ts";
import type { ViewSetContext } from "../views/api_view.ts";
import { GenericAPIView } from "../views/generic_api_view.ts";
import {
  type CreateMixin,
  CreateModelMixin,
  type DestroyMixin,
  DestroyModelMixin,
  type ListMixin,
  ListModelMixin,
  type MixinConstructor,
  type RetrieveMixin,
  RetrieveModelMixin,
  type UpdateMixin,
  UpdateModelMixin,
} from "../views/mixins.ts";
import { ViewSetMixin, type ViewSetMixinConstructor } from "./viewset.ts";

export type { DatabaseBackend, Model, QuerySet } from "@alexi/core/db";
export type {
  ModelWithManager,
  SerializerClass,
} from "../views/generic_api_view.ts";
export {
  CreateModelMixin,
  DestroyModelMixin,
  ListModelMixin,
  RetrieveModelMixin,
  UpdateModelMixin,
} from "../views/mixins.ts";
export type {
  CreateMixin,
  DestroyMixin,
  ListMixin,
  RetrieveMixin,
  UpdateMixin,
} from "../views/mixins.ts";

// ============================================================================
// GenericViewSet Class
// ============================================================================

const GenericViewSetBase: ViewSetMixinConstructor<typeof GenericAPIView> =
  ViewSetMixin(GenericAPIView);

/**
 * Base viewset for ORM-backed endpoints without any default CRUD actions.
 *
 * Combines {@link ViewSetMixin} with {@link GenericAPIView}, inheriting
 * queryset lookup, filtering, pagination, and serialization helpers while
 * exposing zero action methods (`list`, `create`, `retrieve`, `update`,
 * `partialUpdate`, `destroy`) until composed with mixins or overridden.
 *
 * @example Composing custom viewsets with mixins
 * ```ts
 * class CreateListViewSet extends CreateModelMixin(ListModelMixin(GenericViewSet)) {
 *   override model = NoteModel;
 *   override serializerClass = NoteSerializer;
 * }
 * ```
 *
 * @category ViewSets
 */
export class GenericViewSet extends GenericViewSetBase {
  /** List all objects (GET /). */
  async list?(context: ViewSetContext): Promise<Response>;

  /** Create a new object (POST /). */
  async create?(context: ViewSetContext): Promise<Response>;

  /** Retrieve a single object (GET /:id/). */
  async retrieve?(context: ViewSetContext): Promise<Response>;

  /** Replace an object completely (PUT /:id/). */
  async update?(context: ViewSetContext): Promise<Response>;

  /** Partially update an object (PATCH /:id/). */
  async partialUpdate?(context: ViewSetContext): Promise<Response>;

  /** Delete an object (DELETE /:id/). */
  async destroy?(context: ViewSetContext): Promise<Response>;
}

// ============================================================================
// ReadOnlyModelViewSet Class
// ============================================================================

const ReadOnlyModelViewSetBase: MixinConstructor<
  typeof GenericViewSet,
  ListMixin & RetrieveMixin
> = RetrieveModelMixin(ListModelMixin(GenericViewSet));

/**
 * Read-only model viewset exposing only `list` and `retrieve`.
 *
 * Composes {@link RetrieveModelMixin} and {@link ListModelMixin} onto
 * {@link GenericViewSet} directly so write methods (`create`, `update`,
 * `partialUpdate`, `destroy`) are never inherited or exposed by routers.
 *
 * @category ViewSets
 */
export abstract class ReadOnlyModelViewSet extends ReadOnlyModelViewSetBase {}

// ============================================================================
// ModelViewSet Class
// ============================================================================

const ModelViewSetBase: MixinConstructor<
  typeof GenericViewSet,
  ListMixin & CreateMixin & RetrieveMixin & UpdateMixin & DestroyMixin
> = DestroyModelMixin(
  UpdateModelMixin(
    RetrieveModelMixin(
      CreateModelMixin(ListModelMixin(GenericViewSet)),
    ),
  ),
);

/**
 * Full CRUD viewset backed by an Alexi ORM model.
 *
 * Composes {@link ListModelMixin}, {@link CreateModelMixin},
 * {@link RetrieveModelMixin}, {@link UpdateModelMixin}, and
 * {@link DestroyModelMixin} onto {@link GenericViewSet}.
 *
 * @example
 * ```ts
 * import { AssetModel } from "@myapp/models";
 * import { AssetSerializer } from "./serializers.ts";
 *
 * class AssetViewSet extends ModelViewSet {
 *   override model = AssetModel;
 *   override serializerClass = AssetSerializer;
 * }
 * ```
 *
 * @category ViewSets
 */
export abstract class ModelViewSet extends ModelViewSetBase {}

// ============================================================================
// Request Parsing Utility & Backwards-Compatible Errors
// ============================================================================

/**
 * Parse a request body as JSON, `application/x-www-form-urlencoded`, or
 * `multipart/form-data`.
 *
 * - `application/json` (and empty/default content-type) is parsed with
 *   {@link JSONParser}.
 * - `application/x-www-form-urlencoded` is parsed with {@link FormParser}.
 * - `multipart/form-data` is parsed with {@link MultiPartParser}, keeping
 *   {@link File} objects intact for serializer {@link FileField}/{@link ImageField}.
 *
 * When custom `parsers` are provided, selection is strict and throws
 * {@link UnsupportedMediaType} (`415`) if no parser matches the request's
 * `Content-Type`.
 *
 * @param request The incoming HTTP request.
 * @param parsers Optional custom parser instances.
 * @returns Parsed request payload object.
 * @category ViewSets
 */
export async function parseRequestData(
  request: Request,
  parsers?: BaseParser[],
): Promise<Record<string, unknown>> {
  const activeParsers = parsers ??
    DEFAULT_PARSER_CLASSES.map((Cls) => new Cls());
  const contentType = request.headers.get("content-type");

  let parser = selectParser(request, activeParsers);

  // When called without custom parsers, preserve Fetch default fallback
  // (Request with string body and no Content-Type gets "text/plain;charset=UTF-8").
  if (
    !parser &&
    !parsers &&
    contentType === "text/plain;charset=UTF-8"
  ) {
    parser = activeParsers.find((p) => p instanceof JSONParser) ?? null;
  }

  if (!parser) {
    throw new UnsupportedMediaType(
      contentType ? extractMediaType(contentType) : "unknown",
    );
  }

  return await parser.parse(request) as Record<string, unknown>;
}

/**
 * Error thrown when a detail lookup does not match any object.
 *
 * Extends {@link NotFound} (`404 Not Found`) so it is handled automatically by
 * the centralized {@link exceptionHandler} while preserving backwards
 * compatibility for `instanceof NotFoundError` checks.
 *
 * @category ViewSets
 */
export class NotFoundError extends NotFound {
  /**
   * Create a new not-found error.
   *
   * @param message Error message returned to the caller.
   */
  constructor(message = "Not found") {
    super(message);
    this.name = "NotFoundError";
  }
}
