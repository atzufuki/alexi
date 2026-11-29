/**
 * ModelViewSet for Alexi REST Framework
 *
 * Provides CRUD operations for alexi/db Models.
 *
 * @module @alexi/restframework/viewsets/model_viewset
 */

import type { DatabaseBackend, Model, QuerySet } from "@alexi/core/db";
import { getBackend, isInitialized } from "@alexi/core/db";
import type {
  FilterableViewSet,
  FilterBackend,
} from "../filters/filter_backend.ts";
import type {
  BasePagination,
  PaginatedResponse,
  PaginationClass,
} from "../pagination/pagination.ts";
import type { ModelSerializer } from "../serializers/model_serializer.ts";
import {
  Serializer,
  SerializerValidationError,
} from "../serializers/serializer.ts";
import { type HttpMethod, ViewSet, type ViewSetContext } from "./viewset.ts";

export type { DatabaseBackend, Model, QuerySet } from "@alexi/core/db";

// ============================================================================
// Types
// ============================================================================

/**
 * Minimal model constructor contract required by {@link ModelViewSet}.
 *
 * Any Alexi model class with a static `objects` manager satisfies this
 * interface and can be assigned to `model` on a viewset.
 *
 * @category ViewSets
 */
export interface ModelWithManager<T extends Model = Model> {
  /** Create a new model instance. */
  new (): T;
  /**
   * Manager facade used by `ModelViewSet` to create and query records.
   * Implemented by Alexi models via their static `objects` manager.
   */
  objects: {
    /** Return a queryset using the model's default backend. */
    all(): QuerySet<T>;
    /** Bind the manager to a specific backend for subsequent operations. */
    using(backend: DatabaseBackend): {
      /** Return a queryset using the provided backend. */
      all(): QuerySet<T>;
      /** Create a new record using the provided backend. */
      create(data: Record<string, unknown>): Promise<T>;
      /** Retrieve a single record using the provided backend. */
      get(conditions: Record<string, unknown>): Promise<T>;
    };
  };
}

/**
 * Serializer class constructor
 *
 * Accepts both ModelSerializer and base Serializer classes.
 * This allows ViewSets to use simpler Serializers that don't
 * need full ModelSerializer features (like SerializerMethodField-based serializers).
 *
 * @category ViewSets
 */
export type SerializerClass = new (options?: {
  data?: Record<string, unknown>;
  instance?: unknown;
  partial?: boolean;
  context?: Record<string, unknown>;
  many?: boolean;
}) => Serializer | ModelSerializer;

// ============================================================================
// GenericViewSet Class
// ============================================================================

/**
 * Base viewset for ORM-backed endpoints without any default CRUD actions.
 *
 * Provides queryset lookup, filtering, pagination, and serialization helpers
 * shared by {@link ReadOnlyModelViewSet} and {@link ModelViewSet}. Because
 * `GenericViewSet` defines no action methods (`list`, `create`, `retrieve`,
 * `update`, `partial_update`, `destroy`), subclasses only expose the actions
 * they explicitly implement.
 *
 * @category ViewSets
 */
export abstract class GenericViewSet extends ViewSet
  implements FilterableViewSet {
  /**
   * ORM model class served by this viewset.
   */
  abstract model: ModelWithManager;

  /**
   * Serializer used for request validation and response serialization.
   */
  abstract serializer_class: SerializerClass;

  /**
   * Explicit backend override for all ORM operations in this viewset.
   *
   * When omitted, the model manager's default backend is used.
   */
  backend?: DatabaseBackend;

  /**
   * Model field used for detail lookups.
   *
   * Defaults to `"id"`, matching the common primary-key route pattern.
   */
  lookupField = "id";

  /**
   * URL parameter name used to read the lookup value from route params.
   */
  lookupUrlKwarg = "id";

  // ==========================================================================
  // Filtering Configuration (similar to DRF)
  // ==========================================================================

  /**
   * Filter backends to apply to the queryset
   *
   * @example
   * ```ts
   * import { QueryParamFilterBackend, OrderingFilter } from "@alexi/restframework";
   *
   * class TodoViewSet extends ModelViewSet {
   *   filterBackends = [new QueryParamFilterBackend(), new OrderingFilter()];
   *   filtersetFields = ['id', 'completed'];
   *   orderingFields = ['createdAt', 'title'];
   * }
   * ```
   */
  filterBackends?: FilterBackend[];

  /**
   * Fields that can be filtered via query parameters
   *
   * Used by QueryParamFilterBackend to determine which fields
   * are allowed in query parameter filters.
   *
   * @example
   * ```ts
   * filtersetFields = ['id', 'completed', 'title'];
   * // Allows: ?id=1, ?completed=true, ?title__contains=test
   * ```
   */
  filtersetFields?: string[];

  /**
   * Fields that can be used for text search
   *
   * Used by SearchFilter to determine which fields to search.
   */
  searchFields?: string[];

  /**
   * Fields that can be used for ordering
   *
   * Used by OrderingFilter to determine which fields are allowed
   * in the ordering query parameter.
   */
  orderingFields?: string[];

  /**
   * Default ordering applied when the request does not specify one.
   */
  ordering?: string[];

  // ==========================================================================
  // Pagination Configuration
  // ==========================================================================

  /**
   * Pagination class to use for list views
   *
   * Set to a pagination class to enable pagination, or null to disable.
   *
   * @example
   * ```ts
   * import { PageNumberPagination } from "@alexi/restframework";
   *
   * class StandardPagination extends PageNumberPagination {
   *   pageSize = 25;
   *   pageSizeQueryParam = "page_size";
   *   maxPageSize = 100;
   * }
   *
   * class ArticleViewSet extends ModelViewSet {
   *   pagination_class = StandardPagination;
   * }
   * ```
   */
  pagination_class?: PaginationClass | null;

  /**
   * Cached paginator instance for the current request lifecycle.
   */
  protected _paginator?: BasePagination | null;

  // ==========================================================================
  // Queryset Methods
  // ==========================================================================

  /**
   * Get the base queryset for this ViewSet
   *
   * Override this method to customize filtering.
   * This method is async to support common patterns like filtering
   * by authenticated user's organisation.
   *
   * @example
   * ```ts
   * override async getQueryset(context: ViewSetContext) {
   *   const user = await getUserFromRequest(context.request);
   *   if (!user) {
   *     return ProjectModel.objects.filter({ id: -1 }); // empty
   *   }
   *   const orgId = await getUserOrganisationId(user.id);
   *   return ProjectModel.objects.filter({ organisation_id: orgId });
   * }
   * ```
   *
   * @param _context Current request context.
   * @returns Base queryset before filter backends and pagination are applied.
   */
  async getQueryset(_context: ViewSetContext): Promise<QuerySet<Model>> {
    if (this.backend) {
      return this.model.objects.using(this.backend).all();
    }
    return this.model.objects.all();
  }

  /**
   * Apply all configured filter backends to the queryset
   *
   * This method is called by list() to filter the queryset based on
   * the request query parameters and configured filter backends.
   *
   * @param queryset - The base queryset to filter
   * @param context - The ViewSet context containing the request
   * @returns The filtered queryset
   */
  filterQueryset<T extends Model>(
    queryset: QuerySet<T>,
    context: ViewSetContext,
  ): QuerySet<T> {
    if (!this.filterBackends || this.filterBackends.length === 0) {
      return queryset;
    }

    let filteredQs = queryset;
    for (const backend of this.filterBackends) {
      filteredQs = backend.filterQueryset(filteredQs, context, this);
    }

    return filteredQs;
  }

  /**
   * Get a single object by lookup field
   *
   * This method also checks object-level permissions after fetching.
   *
   * @param context Current request context.
   * @returns Loaded model instance matching the configured lookup field.
   * @throws {Error} If the route does not contain the lookup parameter.
   * @throws {NotFoundError} If the object does not exist.
   */
  async getObject(context: ViewSetContext): Promise<Model> {
    const lookupValue = context.params[this.lookupUrlKwarg];

    if (!lookupValue) {
      throw new Error(`Missing lookup parameter: ${this.lookupUrlKwarg}`);
    }

    const queryset = await this.getQueryset(context);
    const conditions: Record<string, unknown> = {
      [this.lookupField]: this.parseLookupValue(lookupValue),
    };

    try {
      const instance = await queryset.get(conditions);

      // Check object-level permissions
      await this.checkObjectPermissions(context, instance);

      return instance;
    } catch (error) {
      // Check for DoesNotExist
      if (error instanceof Error && error.name === "DoesNotExist") {
        throw new NotFoundError(`${this.model.name} not found`);
      }
      throw error;
    }
  }

  /**
   * Parse a lookup value extracted from route params.
   *
   * The default implementation converts `id` lookups to numbers when possible
   * and leaves all other lookup fields as strings.
   *
   * @param value Raw route parameter value.
   * @returns Parsed lookup value used in ORM conditions.
   */
  protected parseLookupValue(value: string): unknown {
    // Try to parse as integer for ID fields
    if (this.lookupField === "id") {
      const parsed = parseInt(value, 10);
      if (!isNaN(parsed)) {
        return parsed;
      }
    }
    return value;
  }

  // ==========================================================================
  // Serializer Methods
  // ==========================================================================

  /**
   * Get the serializer class for the current action
   *
   * Override this to use different serializers for different actions.
   *
   * @returns Serializer constructor for the current action.
   */
  getSerializerClass(): SerializerClass {
    return this.serializer_class;
  }

  /**
   * Create a serializer instance
   *
   * The serializer receives view context automatically so custom fields and
   * serializer methods can inspect the current request, action, and viewset.
   *
   * @param options Serializer construction options.
   * @returns Instantiated serializer bound to the current request context.
   */
  getSerializer(options: {
    data?: Record<string, unknown>;
    instance?: unknown;
    partial?: boolean;
    many?: boolean;
  }): Serializer | ModelSerializer {
    const SerializerClass = this.getSerializerClass();
    return new SerializerClass({
      ...options,
      context: {
        request: this.request,
        viewset: this,
        action: this.action,
      },
    });
  }

  // ==========================================================================
  // Pagination Methods
  // ==========================================================================

  /**
   * Reset the cached paginator instance before a new list request.
   */
  resetPaginator(): void {
    this._paginator = undefined;
  }

  /**
   * Get the paginator instance for the current request
   *
   * Returns null if pagination is disabled.
   *
   * @returns Cached paginator instance, a newly created paginator, or `null`.
   */
  getPaginator(): BasePagination | null {
    if (this._paginator !== undefined) {
      return this._paginator;
    }

    if (!this.pagination_class) {
      this._paginator = null;
      return null;
    }

    this._paginator = new this.pagination_class();
    return this._paginator;
  }

  /**
   * Paginate a queryset
   *
   * @param queryset - The queryset to paginate
   * @param context - The ViewSet context
   * @returns Paginated queryset, or original queryset if pagination is disabled
   */
  async paginateQueryset<T extends Model>(
    queryset: QuerySet<T>,
    context: ViewSetContext,
  ): Promise<QuerySet<T>> {
    const paginator = this.getPaginator();
    if (!paginator) {
      return queryset;
    }

    return paginator.paginateQueryset(queryset, {
      request: context.request,
      view: this,
    });
  }

  /**
   * Get the paginated response
   *
   * @param data - The serialized data array
   * @param context - The ViewSet context
   * @returns Paginated response object, or null if pagination is disabled
   */
  async getPaginatedResponse<T>(
    data: T[],
    context: ViewSetContext,
  ): Promise<PaginatedResponse<T> | null> {
    const paginator = this.getPaginator();
    if (!paginator) {
      return null;
    }

    return paginator.getResponseData(data, {
      request: context.request,
      view: this,
    });
  }
}

// ============================================================================
// ModelViewSet Class
// ============================================================================

/**
 * Full CRUD viewset backed by an Alexi ORM model.
 *
 * `ModelViewSet` provides default implementations for `list`, `create`,
 * `retrieve`, `update`, `partial_update`, and `destroy`. Subclasses typically
 * only need to set `model` and `serializer_class`, then optionally override
 * hooks such as {@link getQueryset}, {@link performCreate},
 * {@link performUpdate}, or {@link performDestroy}.
 *
 * @example
 * ```ts
 * import { AssetModel } from "@myapp/models";
 * import { AssetSerializer } from "./serializers.ts";
 *
 * class AssetViewSet extends ModelViewSet {
 *   model = AssetModel;
 *   serializer_class = AssetSerializer;
 *
 *   // Optional: customize queryset (async for user context filtering)
 *   override async getQueryset(context: ViewSetContext): Promise<QuerySet<AssetModel>> {
 *     const qs = await super.getQueryset(context);
 *     const unitId = new URL(context.request.url).searchParams.get("unit_id");
 *     if (unitId) {
 *       return qs.filter({ unitId });
 *     }
 *     return qs;
 *   }
 * }
 * ```
 *
 * @category ViewSets
 */
export abstract class ModelViewSet extends GenericViewSet {
  // ==========================================================================
  // CRUD Actions
  // ==========================================================================

  /**
   * List all objects (GET /)
   *
   * Applies configured filter backends and pagination before fetching results.
   * Use `filter_backends` and `filterset_fields` to enable query parameter filtering.
   * Use `pagination_class` to enable pagination.
   *
   * @example
   * ```ts
   * import { PageNumberPagination, QueryParamFilterBackend } from "@alexi/restframework";
   *
   * class StandardPagination extends PageNumberPagination {
   *   pageSize = 25;
   * }
   *
   * class TodoViewSet extends ModelViewSet {
   *   model = TodoModel;
   *   serializer_class = TodoSerializer;
   *   filterBackends = [new QueryParamFilterBackend()];
   *   filtersetFields = ['id', 'completed'];
   *   pagination_class = StandardPagination;
   * }
   *
   * // GET /api/todos/?id=18 -> returns only todo with id=18
   * // GET /api/todos/?completed=true -> returns completed todos
   * // GET /api/todos/?page=2 -> returns page 2 with pagination
   * ```
   *
   * @param context Current request context.
   * @returns JSON response containing either a plain list or paginated payload.
   */
  override async list(context: ViewSetContext): Promise<Response> {
    return await ListModelMixin.list.call(this, context);
  }

  /**
   * Create a new object (POST /).
   *
   * Accepts both `application/json` and `multipart/form-data` request bodies.
   * File fields included in a multipart body are passed as {@link File}
   * instances to the serializer.
   *
   * @param context Current request context.
   * @returns `201 Created` response with the serialized object, or `400` when
   * request validation fails.
   */
  override async create(context: ViewSetContext): Promise<Response> {
    let data: Record<string, unknown>;

    try {
      data = await parseRequestData(context.request);
    } catch {
      return Response.json(
        { error: "Invalid request body" },
        { status: 400 },
      );
    }

    const serializer = this.getSerializer({ data });

    if (!serializer.isValid()) {
      return Response.json(
        { errors: serializer.errors },
        { status: 400 },
      );
    }

    try {
      const instance = await this.performCreate(serializer);

      // Serialize the created instance for response (use toRepresentation for async support)
      const responseSerializer = this.getSerializer({ instance });
      const data = await responseSerializer.toRepresentation(instance);
      return Response.json(data, { status: 201 });
    } catch (error) {
      if (error instanceof SerializerValidationError) {
        return Response.json({ errors: error.errors }, { status: 400 });
      }
      throw error;
    }
  }

  /**
   * Perform the create operation
   *
   * Override this to customize creation logic.
   *
   * @param serializer Serializer with validated request data.
   * @returns Newly created model instance.
   */
  protected async performCreate(
    serializer: Serializer | ModelSerializer,
  ): Promise<Model> {
    // Use explicit backend or fall back to global backend
    const backend = this.backend ?? (isInitialized() ? getBackend() : null);
    if (backend) {
      // Use backend for creation
      const manager = this.model.objects.using(backend);
      return await manager.create(serializer.validatedData);
    }
    return await serializer.save() as Model;
  }

  /**
   * Retrieve a single object (GET /:id/).
   *
   * @param context Current request context.
   * @returns JSON response containing the serialized object, or `404` when the
   * object does not exist.
   */
  override async retrieve(context: ViewSetContext): Promise<Response> {
    return await RetrieveModelMixin.retrieve.call(this, context);
  }

  /**
   * Replace an object completely (PUT /:id/).
   */
  override async update(context: ViewSetContext): Promise<Response> {
    return this.performUpdateAction(context, false);
  }

  /**
   * Partially update an object (PATCH /:id/).
   */
  override async partial_update(context: ViewSetContext): Promise<Response> {
    return this.performUpdateAction(context, true);
  }

  /**
   * Shared implementation for `PUT` and `PATCH` requests.
   *
   * @param context Current request context.
   * @param partial Whether omitted fields should be preserved (`PATCH`) or
   * replaced (`PUT`).
   */
  private async performUpdateAction(
    context: ViewSetContext,
    partial: boolean,
  ): Promise<Response> {
    let instance: Model;
    try {
      instance = await this.getObject(context);
    } catch (error) {
      if (error instanceof NotFoundError) {
        return Response.json({ error: error.message }, { status: 404 });
      }
      throw error;
    }

    let data: Record<string, unknown>;
    try {
      data = await parseRequestData(context.request);
    } catch {
      return Response.json(
        { error: "Invalid request body" },
        { status: 400 },
      );
    }

    const serializer = this.getSerializer({
      instance,
      data,
      partial,
    });

    if (!serializer.isValid()) {
      return Response.json(
        { errors: serializer.errors },
        { status: 400 },
      );
    }

    try {
      const updatedInstance = await this.performUpdate(serializer, instance);

      // Serialize the updated instance for response (use toRepresentation for async support)
      const responseSerializer = this.getSerializer({
        instance: updatedInstance,
      });
      const data = await responseSerializer.toRepresentation(updatedInstance);
      return Response.json(data);
    } catch (error) {
      if (error instanceof SerializerValidationError) {
        return Response.json({ errors: error.errors }, { status: 400 });
      }
      throw error;
    }
  }

  /**
   * Perform the update operation
   *
   * Override this to customize update logic.
   *
   * @param serializer Serializer with validated request data.
   * @param instance Existing model instance being updated.
   * @returns Updated model instance.
   */
  protected async performUpdate(
    serializer: Serializer | ModelSerializer,
    instance: Model,
  ): Promise<Model> {
    // Update the instance fields
    const updatedInstance = await serializer.update(
      instance,
      serializer.validatedData,
    ) as Model;

    // Save to database if backend is available
    const backend = this.backend ?? (isInitialized() ? getBackend() : null);
    if (backend) {
      await backend.update(updatedInstance);
    }

    return updatedInstance;
  }

  /**
   * Delete an object (DELETE /:id/).
   *
   * @param context Current request context.
   * @returns Empty `204 No Content` response, or `404` when the object does not
   * exist.
   */
  override async destroy(context: ViewSetContext): Promise<Response> {
    let instance: Model;
    try {
      instance = await this.getObject(context);
    } catch (error) {
      if (error instanceof NotFoundError) {
        return Response.json({ error: error.message }, { status: 404 });
      }
      throw error;
    }

    await this.performDestroy(instance);

    return new Response(null, { status: 204 });
  }

  /**
   * Perform the delete operation
   *
   * Override this to customize deletion logic.
   *
   * @param instance Existing model instance to delete.
   * @throws {Error} If no backend is available for deletion.
   */
  protected async performDestroy(instance: Model): Promise<void> {
    // Use explicit backend or fall back to global backend
    const backend = this.backend ?? (isInitialized() ? getBackend() : null);
    if (backend) {
      await backend.delete(instance);
    } else {
      throw new Error("Cannot delete without a database backend");
    }
  }
}

// ============================================================================
// Errors
// ============================================================================

/**
 * Parse the request body as either JSON or multipart/form-data.
 *
 * - Requests with `Content-Type: application/json` (or no content type) are
 *   parsed with `request.json()`.
 * - Requests with `Content-Type: multipart/form-data` are parsed with
 *   `request.formData()`.  Each entry is included in the returned object:
 *   string fields are kept as strings, {@link File} objects are kept as `File`
 *   instances so that serializer {@link FileField} / {@link ImageField} fields
 *   can validate and upload them.
 *
 * @param request The incoming HTTP request.
 * @returns A plain object suitable for passing as `data` to a serializer.
 * @throws {SyntaxError} If the JSON body is malformed.
 * @throws {Error} If parsing the multipart body fails.
 *
 * @category ViewSets
 */
export async function parseRequestData(
  request: Request,
): Promise<Record<string, unknown>> {
  const contentType = request.headers.get("content-type") ?? "";

  if (contentType.includes("multipart/form-data")) {
    const formData = await request.formData();
    const data: Record<string, unknown> = {};
    for (const [key, value] of formData.entries()) {
      // Keep File objects as-is so serializer FileField can handle them
      data[key] = value;
    }
    return data;
  }

  // Default: parse as JSON (covers application/json and empty content-type)
  return request.json() as Promise<Record<string, unknown>>;
}

/**
 * Error thrown when a detail lookup does not match any object.
 *
 * @category ViewSets
 */
export class NotFoundError extends Error {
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

// ============================================================================
// Mixins
// ============================================================================

/**
 * Structural type for objects that implement the list action.
 *
 * @category ViewSets
 */
export interface ListMixin {
  /** Handle a list request and return a collection response. */
  list(this: GenericViewSet, context: ViewSetContext): Promise<Response>;
}

/**
 * Reusable mixin object providing `list()` for any {@link GenericViewSet}.
 *
 * Useful when composing custom viewset classes from behavior objects.
 *
 * @category ViewSets
 */
export const ListModelMixin: ListMixin = {
  async list(this: GenericViewSet, context: ViewSetContext): Promise<Response> {
    // Reset paginator for each request
    this.resetPaginator();

    const baseQueryset = await this.getQueryset(context);
    const filteredQueryset = this.filterQueryset(baseQueryset, context);

    // Apply pagination if configured
    const paginatedQueryset = await this.paginateQueryset(
      filteredQueryset,
      context,
    );

    const qs = await paginatedQueryset.fetch();
    const instances = qs.array();

    const serializer = this.getSerializer({
      instance: instances,
      many: true,
    });

    // Use toRepresentation for async SerializerMethodField support
    const data = await Promise.all(
      instances.map((inst) => serializer.toRepresentation(inst)),
    );

    // Return paginated response if pagination is enabled
    const paginatedResponse = await this.getPaginatedResponse(data, context);
    if (paginatedResponse) {
      return Response.json(paginatedResponse);
    }

    return Response.json(data);
  },
};

/**
 * Structural type for objects that implement the create action.
 *
 * @category ViewSets
 */
export interface CreateMixin {
  /** Handle a create request and return the created resource response. */
  create(this: ModelViewSet, context: ViewSetContext): Promise<Response>;
}

/**
 * Reusable mixin object that forwards `create()` to {@link ModelViewSet}.
 *
 * @category ViewSets
 */
export const CreateModelMixin: CreateMixin = {
  async create(this: ModelViewSet, context: ViewSetContext): Promise<Response> {
    return ModelViewSet.prototype.create.call(this, context);
  },
};

/**
 * Structural type for objects that implement the retrieve action.
 *
 * @category ViewSets
 */
export interface RetrieveMixin {
  /** Handle a detail request and return one serialized resource. */
  retrieve(this: GenericViewSet, context: ViewSetContext): Promise<Response>;
}

/**
 * Reusable mixin object providing `retrieve()` for any {@link GenericViewSet}.
 *
 * @category ViewSets
 */
export const RetrieveModelMixin: RetrieveMixin = {
  async retrieve(
    this: GenericViewSet,
    context: ViewSetContext,
  ): Promise<Response> {
    try {
      const instance = await this.getObject(context);
      const serializer = this.getSerializer({ instance });
      // Use toRepresentation for async SerializerMethodField support
      const data = await serializer.toRepresentation(instance);
      return Response.json(data);
    } catch (error) {
      if (error instanceof NotFoundError) {
        return Response.json({ error: error.message }, { status: 404 });
      }
      throw error;
    }
  },
};

/**
 * Structural type for objects that implement update actions.
 *
 * @category ViewSets
 */
export interface UpdateMixin {
  /** Replace an existing resource with the request body. */
  update(this: ModelViewSet, context: ViewSetContext): Promise<Response>;
  /** Partially update an existing resource with the request body. */
  partial_update(
    this: ModelViewSet,
    context: ViewSetContext,
  ): Promise<Response>;
}

/**
 * Reusable mixin object that forwards update actions to {@link ModelViewSet}.
 *
 * @category ViewSets
 */
export const UpdateModelMixin: UpdateMixin = {
  async update(this: ModelViewSet, context: ViewSetContext): Promise<Response> {
    return ModelViewSet.prototype.update.call(this, context);
  },
  async partial_update(
    this: ModelViewSet,
    context: ViewSetContext,
  ): Promise<Response> {
    return ModelViewSet.prototype.partial_update.call(this, context);
  },
};

/**
 * Structural type for objects that implement the destroy action.
 *
 * @category ViewSets
 */
export interface DestroyMixin {
  /** Delete a single resource and return an empty response. */
  destroy(this: ModelViewSet, context: ViewSetContext): Promise<Response>;
}

/**
 * Reusable mixin object that forwards `destroy()` to {@link ModelViewSet}.
 *
 * @category ViewSets
 */
export const DestroyModelMixin: DestroyMixin = {
  async destroy(
    this: ModelViewSet,
    context: ViewSetContext,
  ): Promise<Response> {
    return ModelViewSet.prototype.destroy.call(this, context);
  },
};

/**
 * Read-only model viewset exposing only `list` and `retrieve`.
 *
 * Extends {@link GenericViewSet} directly so write methods (`create`, `update`,
 * `partial_update`, `destroy`) are never inherited or exposed by routers.
 *
 * This is the Alexi equivalent of DRF's `ReadOnlyModelViewSet`.
 *
 * @category ViewSets
 */
export abstract class ReadOnlyModelViewSet extends GenericViewSet {
  /**
   * Return a collection response (GET / HEAD /).
   */
  override async list(context: ViewSetContext): Promise<Response> {
    return await ListModelMixin.list.call(this, context);
  }

  /**
   * Return a single resource response (GET / HEAD /:id/).
   */
  override async retrieve(context: ViewSetContext): Promise<Response> {
    return await RetrieveModelMixin.retrieve.call(this, context);
  }
}
