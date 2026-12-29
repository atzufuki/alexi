/**
 * Request-scoped context store for Alexi.
 *
 * Provides the single unified Django-style side-channel (`WeakMap<Request, RequestContext>`)
 * for attaching per-request state — including the authenticated user and
 * optional ORM user model instance — to an in-flight `Request` object without
 * mutating the immutable Fetch `Request`.
 *
 * ### Why WeakMap?
 *
 * `AsyncLocalStorage` is not available in Service Workers, but Alexi runs
 * isomorphically in both Deno server and browser SW contexts. A `WeakMap` keyed
 * on the `Request` instance works identically in every runtime:
 *
 * - Entries are automatically GC'd when the `Request` is no longer reachable.
 * - Each in-flight request has an independent, isolated context.
 * - Shared across `@alexi/core/http`, `@alexi/core/auth`, and custom middleware.
 *
 * @module @alexi/core/context
 */

import type { Session } from "./sessions/session.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Authenticated user payload stored in {@link RequestContext.user}.
 *
 * Compatible with both `@alexi/core/auth`'s `AuthenticatedUser` (`id`, `email`,
 * `isAdmin`, plus extra JWT claims) and legacy `{ userId, email, isAdmin }`.
 */
export interface RequestContextUser {
  /** Primary key of the authenticated user. */
  id?: number | string;
  /** Numeric user ID alias. */
  userId?: number | string;
  /** User email address. */
  email?: string;
  /** Whether this user account is active. */
  isActive?: boolean;
  /** Whether this user has staff/admin privileges. */
  isAdmin?: boolean;
  /** Whether this user has staff privileges. */
  isStaff?: boolean;
  /** Whether this user has superuser privileges. */
  isSuperuser?: boolean;
  /** Additional JWT claims or user attributes. */
  [key: string]: unknown;
}

/**
 * Per-request context data attached via {@link setRequestContext}.
 *
 * Unified store shared by `@alexi/core/http`, `AuthenticationMiddleware`,
 * `loginRequired`/`permissionRequired` decorators, and custom middleware.
 */
export interface RequestContext {
  /**
   * The authenticated user payload for this request, or `undefined` for
   * anonymous requests.
   *
   * Populated by `AuthenticationMiddleware`, `loginRequired`, or custom auth
   * middleware.
   */
  user?: RequestContextUser;

  /**
   * The full ORM user model instance fetched from the database (or built via
   * `fromJWT`) when `AuthenticationMiddleware` is configured with `userModel`.
   */
  userInstance?: unknown;

  /**
   * Whether `AuthenticationMiddleware` has already evaluated bearer/session
   * authentication for this request.
   */
  authChecked?: boolean;

  /**
   * Whether `AuthenticationMiddleware` explicitly rejected the request's
   * credentials (e.g. inactive/deleted ORM user or invalid bearer token) so
   * downstream decorators and admin guards do not re-accept the raw token.
   */
  authRejected?: boolean;

  /**
   * Reason `AuthenticationMiddleware` set {@link authRejected}:
   * - `"invalid_token"`: Bearer token failed verification against the default
   *   `SECRET_KEY` (allows DRF authenticators with a custom `secretKey` to
   *   verify against their own key).
   * - `"revoked"`: User account was rejected due to inactive/deleted status or
   *   invalidated session credentials.
   */
  authRejectReason?: "invalid_token" | "revoked";

  /**
   * Authentication mechanism that populated {@link user} (e.g. `"bearer"` or
   * `"session"`), set by `AuthenticationMiddleware`.
   */
  authScheme?: "bearer" | "session";

  /**
   * The active per-request {@link Session} attached by `SessionMiddleware`.
   */
  session?: Session;

  /**
   * The active per-request flash message storage attached by
   * `MessageMiddleware`.
   */
  messages?: unknown;

  /**
   * Arbitrary key/value pairs added by custom middleware or views.
   *
   * @example
   * ```ts
   * setRequestContext(request, { extra: { organisationId: 42 } });
   * const { extra } = getRequestContext(request);
   * ```
   */
  [key: string]: unknown;
}

// =============================================================================
// Single Unified Store
// =============================================================================

/** Single unified WeakMap side-channel so entries are GC'd with the Request. */
const _store = new WeakMap<Request, RequestContext>();

// =============================================================================
// Public API
// =============================================================================

/**
 * Attach (or shallow-merge) context data to a `Request` instance.
 *
 * Subsequent calls for the same request are **merged** (shallow), so middleware
 * and decorators can call `setRequestContext` multiple times without
 * overwriting earlier keys.
 *
 * @param request - The in-flight request to annotate.
 * @param context - Data to merge into the request's context.
 */
export function setRequestContext(
  request: Request,
  context: Partial<RequestContext>,
): void {
  const existing = _store.get(request) ?? {};
  _store.set(request, { ...existing, ...context });
}

/**
 * Retrieve the context attached to a `Request` instance.
 *
 * Returns an empty object (`{}`) when no context has been set yet, so callers
 * never need to null-check the return value.
 *
 * @param request - The in-flight request whose context to retrieve.
 * @returns The context object (possibly empty).
 */
export function getRequestContext(request: Request): RequestContext {
  return _store.get(request) ?? {};
}
