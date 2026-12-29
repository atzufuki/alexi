/**
 * Alexi HTTP Primitives & Shortcuts
 *
 * Django-aligned `django.http` and `django.shortcuts` equivalents for Alexi,
 * built on the Web Fetch `Request` / `Response` standard and a single unified
 * `WeakMap<Request, RequestContext>` side-channel.
 *
 * @module @alexi/core/http
 */

import { Http404 } from "../exceptions/mod.ts";
import { MultipleObjectsReturned } from "../db/models/manager.ts";
import type { Model, ModelClass, QuerySet } from "../db/mod.ts";
import type { FilterConditions } from "../db/query/types.ts";

// Re-export Http404 so callers importing from @alexi/core/http have Django's
// `from django.http import Http404` ergonomics directly.
export { Http404 } from "../exceptions/mod.ts";

// =============================================================================
// Request Context (unified WeakMap side-channel)
// =============================================================================

export { getRequestContext, setRequestContext } from "../context.ts";
export type { RequestContext, RequestContextUser } from "../context.ts";

// =============================================================================
// Shortcuts (redirect, render)
// =============================================================================

export { redirect } from "../urls/redirect.ts";
export { render } from "../views/engine/renderer.ts";

// =============================================================================
// Response Helpers
// =============================================================================

/**
 * Create an HTTP response with sensible text/HTML defaults.
 *
 * Thin ergonomic wrapper around Web Standard `Response`.
 */
export class HttpResponse extends Response {
  constructor(
    body?: BodyInit | null,
    init?: ResponseInit & { contentType?: string },
  ) {
    const headers = new Headers(init?.headers);
    if (!headers.has("Content-Type")) {
      headers.set(
        "Content-Type",
        init?.contentType ?? "text/html; charset=utf-8",
      );
    }
    super(body ?? null, {
      status: init?.status ?? 200,
      statusText: init?.statusText,
      headers,
    });
  }
}

/**
 * Create a JSON HTTP response (`Content-Type: application/json; charset=utf-8`).
 */
export class JsonResponse extends Response {
  constructor(data: unknown, init?: ResponseInit) {
    const headers = new Headers(init?.headers);
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json; charset=utf-8");
    }
    super(JSON.stringify(data), {
      status: init?.status ?? 200,
      statusText: init?.statusText,
      headers,
    });
  }
}

/**
 * Create a temporary HTTP 302 redirect response.
 */
export class HttpResponseRedirect extends Response {
  constructor(location: string, init?: ResponseInit) {
    const headers = new Headers(init?.headers);
    headers.set("Location", location);
    super(null, {
      status: init?.status ?? 302,
      statusText: init?.statusText,
      headers,
    });
  }
}

/**
 * Create a permanent HTTP 301 redirect response.
 */
export class HttpResponsePermanentRedirect extends HttpResponseRedirect {
  constructor(location: string, init?: ResponseInit) {
    super(location, { ...init, status: 301 });
  }
}

/**
 * Create an HTTP 404 Not Found response.
 */
export class HttpResponseNotFound extends HttpResponse {
  constructor(body: BodyInit | null = "Not Found", init?: ResponseInit) {
    super(body, { ...init, status: 404 });
  }
}

/**
 * Create an HTTP 403 Forbidden response.
 */
export class HttpResponseForbidden extends HttpResponse {
  constructor(body: BodyInit | null = "Forbidden", init?: ResponseInit) {
    super(body, { ...init, status: 403 });
  }
}

/**
 * Create an HTTP 400 Bad Request response.
 */
export class HttpResponseBadRequest extends HttpResponse {
  constructor(body: BodyInit | null = "Bad Request", init?: ResponseInit) {
    super(body, { ...init, status: 400 });
  }
}

// =============================================================================
// Server-Sent Events (SSE)
// =============================================================================

export {
  EventStreamResponse,
  formatServerSentEvent,
  formatSseComment,
  sseResponse,
} from "./sse.ts";
export type {
  EventStreamCleanup,
  EventStreamController,
  EventStreamOptions,
  EventStreamSetup,
  EventStreamSource,
  ServerSentEvent,
  ServerSentEventInput,
} from "./sse.ts";

// =============================================================================
// ORM Shortcuts: getObjectOr404 & getListOr404
// =============================================================================

/**
 * Source accepted by {@link getObjectOr404} and {@link getListOr404}:
 * - A `Model` subclass with a static `objects` manager
 * - A `Manager` instance (has `.all()` / `.filter()`)
 * - A `QuerySet` instance (has `.filter()` / `.fetch()`)
 */
export type ShortcutQuerySource<T extends Model> =
  | (ModelClass<T> & {
    objects: {
      all(): QuerySet<T>;
      filter(conditions: FilterConditions<T>): QuerySet<T>;
    };
  })
  | {
    filter(conditions: FilterConditions<T>): QuerySet<T>;
    all?(): QuerySet<T>;
    fetch?(): Promise<QuerySet<T>>;
    model?: { name?: string };
  };

function _resolveShortcutQueryset<T extends Model>(
  source: ShortcutQuerySource<T>,
  conditions?: FilterConditions<T>,
): { qs: QuerySet<T>; label: string } {
  const hasConditions = conditions !== undefined &&
    Object.keys(conditions).length > 0;

  if (typeof source === "function" && "objects" in source) {
    const label = source.name || "Object";
    const qs = hasConditions
      ? source.objects.filter(conditions!)
      : source.objects.all();
    return { qs, label };
  }

  const label = (source as { model?: { name?: string } }).model?.name ??
    "Object";

  if (hasConditions) {
    return { qs: source.filter(conditions!), label };
  }

  if (typeof source.all === "function") {
    return { qs: source.all(), label };
  }

  return { qs: source as unknown as QuerySet<T>, label };
}

/**
 * Fetch a single model instance matching `conditions` or throw {@link Http404}.
 *
 * Accepts a `Model` class, a `Manager`, or a `QuerySet`.
 * Throws {@link Http404} if no matching object exists, or
 * {@link MultipleObjectsReturned} if more than one object matches.
 *
 * Mirrors `django.shortcuts.get_object_or_404()`.
 *
 * @param source - A `Model` subclass, `Manager`, or `QuerySet`.
 * @param conditions - Optional field lookup conditions passed to `.filter()`.
 * @returns The matched model instance.
 * @throws {Http404} If no matching object exists.
 * @throws {MultipleObjectsReturned} If more than one matching object exists.
 */
export async function getObjectOr404<T extends Model>(
  source: ShortcutQuerySource<T>,
  conditions?: FilterConditions<T>,
): Promise<T> {
  const { qs, label } = _resolveShortcutQueryset(source, conditions);

  // Fetch at most 2 rows so we detect both DoesNotExist and MultipleObjectsReturned
  // without loading the entire table.
  const results = (await qs.limit(2).fetch()).array();

  if (results.length === 0) {
    throw new Http404(`No ${label} matches the given query.`);
  }
  if (results.length > 1) {
    throw new MultipleObjectsReturned(
      `get() returned more than one ${label} -- it returned ${results.length}!`,
    );
  }
  return results[0];
}

/**
 * Fetch a non-empty list of model instances matching `conditions` or throw
 * {@link Http404}.
 *
 * Accepts a `Model` class, a `Manager`, or a `QuerySet`.
 *
 * Mirrors `django.shortcuts.get_list_or_404()`.
 *
 * @param source - A `Model` subclass, `Manager`, or `QuerySet`.
 * @param conditions - Optional field lookup conditions passed to `.filter()`.
 * @returns Non-empty array of matched model instances.
 * @throws {Http404} If the query returns zero objects.
 */
export async function getListOr404<T extends Model>(
  source: ShortcutQuerySource<T>,
  conditions?: FilterConditions<T>,
): Promise<T[]> {
  const { qs, label } = _resolveShortcutQueryset(source, conditions);
  const results = (await qs.fetch()).array();
  if (results.length === 0) {
    throw new Http404(`No ${label} matches the given query.`);
  }
  return results;
}
