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
import type { Model, ModelClass } from "../db/mod.ts";
import type { FilterConditions } from "../db/query/types.ts";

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
// ORM Shortcut: getObjectOr404
// =============================================================================

/**
 * Fetch a single model instance matching `conditions` or throw {@link Http404}.
 *
 * Mirrors `django.shortcuts.get_object_or_404()`.
 *
 * @param model - A `Model` subclass with a static `objects` manager.
 * @param conditions - Field lookup conditions passed to `objects.filter()`.
 * @returns The matched model instance.
 * @throws {Http404} If no matching object exists.
 */
export async function getObjectOr404<T extends Model>(
  model: ModelClass<T> & {
    objects: {
      filter(conditions: FilterConditions<T>): {
        first(): Promise<T | null>;
      };
    };
  },
  conditions: FilterConditions<T>,
): Promise<T> {
  const obj = await model.objects.filter(conditions).first();
  if (obj === null) {
    throw new Http404(`No ${model.name} matches the given query.`);
  }
  return obj;
}
