/**
 * Alexi Views - Class-Based Views: ListView
 *
 * Mirrors Django's `django.views.generic.list` module.
 *
 * - `MultipleObjectMixin` — fetches a queryset of model instances with
 *   DB-level pagination (`COUNT` + `OFFSET`/`LIMIT`)
 * - `ListView` — renders a list of objects in a template with optional pagination
 *
 * @module @alexi/views/views/list_view
 */

import type { Model, QuerySet } from "../../db/mod.ts";
import { Http404 } from "../../exceptions/mod.ts";
import { TemplateResponseMixin } from "./base.ts";

// Helper type for a Model class with a static `objects` Manager
type ModelClass<TModel extends Model> = (new () => TModel) & {
  objects: {
    all(): QuerySet<TModel>;
    filter(conditions: Record<string, unknown>): QuerySet<TModel>;
  };
};

// =============================================================================
// Paginator / Page
// =============================================================================

/**
 * Paginator metadata attached to a {@link Page} (mirrors Django's `Paginator`).
 */
export interface PaginatorInfo {
  /** Total number of objects across all pages. */
  count: number;
  /** Total number of pages. */
  numPages: number;
  /** Number of items per page. */
  perPage: number;
  /** 1-indexed array of all page numbers `[1, 2, ..., numPages]`. */
  pageRange: number[];
}

/**
 * A single page of paginated objects for use with {@link ListView}.
 */
export interface Page<TModel extends Model> {
  /** Objects on this page. */
  objectList: TModel[];
  /** Page number (1-indexed). */
  number: number;
  /** Total number of pages. */
  numPages: number;
  /** Total number of objects. */
  count: number;
  /** Whether there is a next page. */
  hasNext: boolean;
  /** Whether there is a previous page. */
  hasPrevious: boolean;
  /** Next page number, or null. */
  nextPageNumber: number | null;
  /** Previous page number, or null. */
  previousPageNumber: number | null;
  /** Associated paginator metadata. */
  paginator: PaginatorInfo;
}

/**
 * Perform DB-level pagination against a `QuerySet` using `count()` followed by
 * `offset(start).limit(pageSize).fetch()`, avoiding loading the full table
 * into memory.
 */
async function paginateQueryset<TModel extends Model>(
  qs: QuerySet<TModel>,
  pageNumber: number,
  pageSize: number,
  allowOutOfRange = true,
): Promise<Page<TModel>> {
  const count = await qs.count();
  const numPages = Math.max(1, Math.ceil(count / pageSize));

  if (!allowOutOfRange && (pageNumber < 1 || pageNumber > numPages)) {
    throw new Http404(
      `Invalid page (${pageNumber}): page out of range (1..${numPages}).`,
    );
  }

  const safePage = Math.min(Math.max(1, pageNumber), numPages);
  const start = (safePage - 1) * pageSize;

  const objectList = count > 0
    ? (await qs.offset(start).limit(pageSize).fetch()).array()
    : [];

  const pageRange = Array.from({ length: numPages }, (_, i) => i + 1);

  return {
    objectList,
    number: safePage,
    numPages,
    count,
    hasNext: safePage < numPages,
    hasPrevious: safePage > 1,
    nextPageNumber: safePage < numPages ? safePage + 1 : null,
    previousPageNumber: safePage > 1 ? safePage - 1 : null,
    paginator: {
      count,
      numPages,
      perPage: pageSize,
      pageRange,
    },
  };
}

// =============================================================================
// MultipleObjectMixin
// =============================================================================

/**
 * Mixin that provides `getQueryset()` and optional DB-level pagination for
 * views that operate on a list of model instances.
 *
 * Mirrors Django's `django.views.generic.list.MultipleObjectMixin`.
 */
export class MultipleObjectMixin<
  TModel extends Model,
> extends TemplateResponseMixin {
  /**
   * The model class to use. Required unless `getQueryset()` is overridden.
   */
  model: ModelClass<TModel> | null = null;

  /**
   * Number of objects per page.
   * Set to `null` to disable pagination.
   * @default null
   */
  paginateBy: number | null = null;

  /**
   * The name of the URL query parameter for the page number.
   * @default "page"
   */
  pageKwarg = "page";

  /**
   * The name of the context variable that holds the object list.
   * @default "object_list"
   */
  contextObjectName = "object_list";

  /**
   * Whether to raise {@link Http404} when the queryset is empty.
   * Mirrors Django's `allow_empty`.
   * @default true
   */
  allowEmpty = true;

  /**
   * Return the QuerySet for this view.
   * Override to customise (e.g., filter by user, add ordering, etc.).
   */
  getQueryset(): QuerySet<TModel> {
    if (!this.model) {
      throw new Error(
        `${this.constructor.name} requires either a definition of 'model' ` +
          `or an implementation of 'getQueryset()'`,
      );
    }
    return this.model.objects.all();
  }

  /**
   * Return the page number from the request's query string.
   */
  protected getPageNumber(request: Request): number {
    const url = new URL(request.url);
    const raw = url.searchParams.get(this.pageKwarg);
    if (raw === null || raw === "") return 1;
    if (raw === "last") return Number.MAX_SAFE_INTEGER;
    const page = parseInt(raw, 10);
    return Number.isNaN(page) ? 1 : page;
  }

  /**
   * Paginate `qs` at the database level (`count()` + `offset().limit()`).
   */
  async paginateQueryset(
    qs: QuerySet<TModel>,
    pageSize: number,
  ): Promise<Page<TModel>> {
    const pageNumber = this.getPageNumber(this.request);
    return await paginateQueryset(qs, pageNumber, pageSize);
  }

  /**
   * Build context data including the object list and pagination info.
   *
   * Context variables:
   * - `object_list` (or `contextObjectName`) — array of serialized model objects
   * - `page_obj` — `Page` object (if `paginateBy` is set)
   * - `paginator` — `PaginatorInfo` object (if `paginateBy` is set)
   * - `is_paginated` — boolean
   */
  override async getContextData(
    request: Request,
    params: Record<string, string>,
    extra: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const qs = this.getQueryset();
    const base = await super.getContextData(request, params, extra);

    let objectList: TModel[];
    let isPaginated = false;
    let pageObj: Page<TModel> | null = null;
    let paginator: PaginatorInfo | null = null;

    if (this.paginateBy !== null && this.paginateBy > 0) {
      const pageNumber = this.getPageNumber(request);
      pageObj = await paginateQueryset(qs, pageNumber, this.paginateBy);
      objectList = pageObj.objectList;
      paginator = pageObj.paginator;
      isPaginated = pageObj.numPages > 1;

      if (!this.allowEmpty && pageObj.count === 0) {
        throw new Http404(
          `Empty list and '${this.constructor.name}.allowEmpty' is false.`,
        );
      }
    } else {
      objectList = (await qs.fetch()).array();
      if (!this.allowEmpty && objectList.length === 0) {
        throw new Http404(
          `Empty list and '${this.constructor.name}.allowEmpty' is false.`,
        );
      }
    }

    // Convert model instances to plain objects so template variables like
    // {{ item.title }} work correctly (Field objects don't stringify as values).
    type WithToJSON = { toJSON(): Record<string, unknown> };
    const objectListData = objectList.map((obj) =>
      (obj as unknown as WithToJSON).toJSON()
    );

    // Also patch page_obj.objectList for consistency when pagination is active
    if (pageObj) {
      (pageObj as unknown as { objectList: unknown[] }).objectList =
        objectListData;
    }

    const context: Record<string, unknown> = {
      ...base,
      [this.contextObjectName]: objectListData,
      is_paginated: isPaginated,
      page_obj: pageObj,
      paginator,
    };

    // Add a convenience key using the model name in lower-case + "_list"
    if (this.model) {
      const modelName = this.model.name.replace(/Model$/, "").toLowerCase();
      context[`${modelName}_list`] = objectListData;
    }

    return context;
  }
}

// =============================================================================
// ListView
// =============================================================================

/**
 * A view that renders a list of model instances in a template.
 *
 * Mirrors Django's `django.views.generic.ListView`.
 *
 * @example
 * ```ts
 * import { ListView } from "@alexi/core/views";
 * import { ArticleModel } from "./models.ts";
 *
 * class ArticleListView extends ListView<typeof ArticleModel.prototype> {
 *   model = ArticleModel;
 *   templateName = "blog/article_list.html";
 *   paginateBy = 20;
 *
 *   override getQueryset() {
 *     return ArticleModel.objects
 *       .filter({ published: true })
 *       .orderBy("-createdAt");
 *   }
 * }
 *
 * // In urls.ts:
 * path("articles/", ArticleListView.asView());
 * ```
 */
export class ListView<TModel extends Model>
  extends MultipleObjectMixin<TModel> {
  /**
   * Handle GET requests by fetching the queryset and rendering the template.
   */
  async get(
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> {
    const context = await this.getContextData(request, params);
    return this.renderToResponse(context);
  }
}
