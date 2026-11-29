/**
 * GenericAPIView for Alexi REST Framework.
 *
 * Mirrors Django REST Framework's `rest_framework.generics.GenericAPIView`.
 * Extends {@link APIView} with ORM queryset lookup, filtering, pagination,
 * and serializer wiring.
 *
 * @module @alexi/restframework/views/generic_api_view
 */

import type { DatabaseBackend, Model, QuerySet } from "@alexi/core/db";
import { ImproperlyConfigured } from "@alexi/core/exceptions";
import { NotFound } from "../exceptions.ts";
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
import type { Serializer } from "../serializers/serializer.ts";
import { APIView, type ViewSetContext } from "./api_view.ts";

export type { DatabaseBackend, Model, QuerySet } from "@alexi/core/db";

// ============================================================================
// Types
// ============================================================================

/**
 * Minimal model constructor contract required by {@link GenericAPIView} and
 * {@link ModelViewSet}.
 */
export interface ModelWithManager<T extends Model = Model> {
  /** Create a new model instance. */
  new (): T;
  /**
   * Manager facade used to create and query records.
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
 * Serializer class constructor.
 */
export type SerializerClass = new (options?: {
  data?: Record<string, unknown>;
  instance?: unknown;
  partial?: boolean;
  context?: Record<string, unknown>;
  many?: boolean;
}) => Serializer | ModelSerializer;

// ============================================================================
// GenericAPIView Class
// ============================================================================

/**
 * Base class for all ORM-backed generic API views and generic viewsets.
 *
 * Adds queryset resolution, lookup field handling, filter backend execution,
 * pagination, and serializer instantiation on top of {@link APIView}.
 *
 * Compose with {@link ListModelMixin}, {@link CreateModelMixin},
 * {@link RetrieveModelMixin}, {@link UpdateModelMixin}, and
 * {@link DestroyModelMixin} to build custom generic views, or use
 * {@link GenericViewSet} / {@link ModelViewSet} for router-registered viewsets.
 */
export class GenericAPIView extends APIView implements FilterableViewSet {
  /**
   * ORM model class served by this view.
   * Either `model`, `queryset`, or an overridden `getQueryset()` must be provided.
   */
  model?: ModelWithManager;

  /**
   * Optional base queryset served by this view (alternative to `model`).
   */
  queryset?: QuerySet<Model>;

  /**
   * Serializer class (camelCase alias).
   */
  serializerClass?: SerializerClass;

  /**
   * Serializer class used for request validation and response serialization.
   */
  serializer_class?: SerializerClass;

  /**
   * Explicit backend override for ORM operations in this view.
   */
  backend?: DatabaseBackend;

  /**
   * Model field used for detail lookups (default: `"id"`).
   */
  lookupField = "id";

  /**
   * URL parameter name used to read the lookup value from route params.
   * When omitted, falls back to {@link lookupField}.
   */
  lookupUrlKwarg?: string;

  // ==========================================================================
  // Filtering Configuration
  // ==========================================================================

  /** Filter backends applied to the queryset in `filterQueryset()`. */
  filterBackends?: FilterBackend[];

  /** Fields allowed for query-parameter filtering. */
  filtersetFields?: string[];

  /** Fields searched by `SearchFilter`. */
  searchFields?: string[];

  /** Fields allowed by `OrderingFilter`. */
  orderingFields?: string[];

  /** Default ordering applied by `OrderingFilter`. */
  ordering?: string[];

  // ==========================================================================
  // Pagination Configuration
  // ==========================================================================

  /** Pagination class (camelCase alias). */
  paginationClass?: PaginationClass | null;

  /** Pagination class used for list endpoints. */
  pagination_class?: PaginationClass | null;

  /** Cached paginator instance for the current request lifecycle. */
  protected _paginator?: BasePagination | null;

  // ==========================================================================
  // Lookup & Queryset Methods
  // ==========================================================================

  /**
   * Return the effective URL keyword argument name used for object lookup.
   *
   * Mirrors DRF's `lookup_url_kwarg or lookup_field`.
   */
  getLookupUrlKwarg(): string {
    return this.lookupUrlKwarg ?? this.lookupField;
  }

  /**
   * Return the base queryset for this view.
   */
  async getQueryset(_context: ViewSetContext): Promise<QuerySet<Model>> {
    if (this.queryset) {
      return this.queryset;
    }
    if (!this.model) {
      throw new ImproperlyConfigured(
        `'${this.constructor.name}' should either include a 'model' or 'queryset' attribute, or override 'getQueryset()'.`,
      );
    }
    if (this.backend) {
      return this.model.objects.using(this.backend).all();
    }
    return this.model.objects.all();
  }

  /**
   * Apply all configured filter backends to the queryset.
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
   * Retrieve a single object using `lookupField` and `getLookupUrlKwarg()`,
   * checking object-level permissions before returning it.
   *
   * Throws {@link NotFound} (`404`) if no matching object exists.
   */
  async getObject(context: ViewSetContext): Promise<Model> {
    const kwarg = this.getLookupUrlKwarg();
    const lookupValue = context.params[kwarg];

    if (!lookupValue) {
      throw new Error(`Missing lookup parameter: ${kwarg}`);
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
      if (error instanceof Error && error.name === "DoesNotExist") {
        const modelName = this.model?.name ?? "Object";
        throw new NotFound(`${modelName} not found`);
      }
      throw error;
    }
  }

  /**
   * Parse a lookup value extracted from route params.
   */
  protected parseLookupValue(value: string): unknown {
    if (this.lookupField === "id") {
      const parsed = parseInt(value, 10);
      if (!isNaN(parsed) && String(parsed) === value) {
        return parsed;
      }
    }
    return value;
  }

  // ==========================================================================
  // Serializer Methods
  // ==========================================================================

  /**
   * Return the serializer class for the current request/action.
   */
  getSerializerClass(): SerializerClass {
    const cls = this.serializerClass ?? this.serializer_class;
    if (!cls) {
      throw new ImproperlyConfigured(
        `'${this.constructor.name}' should either include a 'serializerClass' / 'serializer_class' attribute, or override 'getSerializerClass()'.`,
      );
    }
    return cls;
  }

  /**
   * Return extra context passed to serializer instances.
   */
  getSerializerContext(): Record<string, unknown> {
    return {
      request: this.request,
      view: this,
      viewset: this,
      action: this.action,
      backend: this.backend,
    };
  }

  /**
   * Instantiate a serializer bound to this view's context.
   */
  getSerializer(options: {
    data?: Record<string, unknown>;
    instance?: unknown;
    partial?: boolean;
    many?: boolean;
  } = {}): Serializer | ModelSerializer {
    const SerializerCls = this.getSerializerClass();
    return new SerializerCls({
      ...options,
      context: this.getSerializerContext(),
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
   * Get or create the paginator instance for the current request.
   */
  getPaginator(): BasePagination | null {
    if (this._paginator !== undefined) {
      return this._paginator;
    }

    const PaginationCls = this.paginationClass !== undefined
      ? this.paginationClass
      : this.pagination_class;

    if (!PaginationCls) {
      this._paginator = null;
      return null;
    }

    this._paginator = new PaginationCls();
    return this._paginator;
  }

  /**
   * Paginate a queryset if a pagination class is configured.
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
   * Build the paginated response envelope if pagination is configured.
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
