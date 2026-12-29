/**
 * View decorators for Alexi authentication.
 *
 * Provides Django-equivalent view decorators that enforce authentication and
 * permission checks before a view handler is invoked.  The authenticated user
 * is stored on the request object via a `WeakMap` and can be retrieved inside
 * the decorated view with {@link getRequestUser}.
 *
 * ## `request.user` property
 *
 * At runtime the decorators and {@link AuthenticationMiddleware} attach the
 * resolved user to the request as `request.user` so that view code can access
 * it without importing a separate helper.  Because JSR prohibits
 * `declare global` in published packages, the type augmentation is **not**
 * included here.  Add the following to your own project (e.g.
 * `src/types.d.ts`, which is never published to JSR) to get full TypeScript
 * support:
 *
 * ```ts
 * // src/types.d.ts
 * import type { AuthenticatedUser } from "@alexi/auth";
 *
 * declare global {
 *   interface Request {
 *     user?: AuthenticatedUser | null;
 *   }
 * }
 * ```
 *
 * @module
 */

import { getRequestContext, setRequestContext } from "../http/mod.ts";
import type { TokenPayload } from "./jwt.ts";
import { decodeToken, verifyToken } from "./jwt.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * An authenticated user attached to a request by {@link loginRequired},
 * {@link permissionRequired}, or {@link AuthenticationMiddleware}.
 *
 * The core fields (`id`, `email`, `isAdmin`) are always present when the user
 * is resolved from a JWT.  Additional claims included in the token payload
 * (e.g. `firstName`, `lastName`) are accessible via the index signature without
 * requiring a cast.
 *
 * @category Decorators
 */
export interface AuthenticatedUser {
  /** The user's primary key. */
  id: number | string;
  /** The user's email address. */
  email?: string;
  /** Whether the user account is active. */
  isActive?: boolean;
  /** Whether the user has admin privileges. */
  isAdmin?: boolean;
  /** Whether the user has staff privileges. */
  isStaff?: boolean;
  /** Whether the user has superuser privileges. */
  isSuperuser?: boolean;
  /** Additional JWT claims forwarded from the token payload. */
  [key: string]: unknown;
}

/**
 * Standard Alexi view function signature.
 *
 * @category Decorators
 */
export type ViewFunction = (
  request: Request,
  params: Record<string, string>,
) => Promise<Response>;

/**
 * Optional configuration for {@link loginRequired} and
 * {@link permissionRequired}.
 *
 * @category Decorators
 */
export interface AuthDecoratorOptions {
  /**
   * Explicitly enable unverified JWT decoding via {@link decodeToken}.
   *
   * **Browser / Service Worker only.** Never set this to `true` on a server.
   * When `false` (the default), tokens are strictly verified cryptographically
   * using {@link verifyToken} and never fall back to unverified decoding.
   *
   * @default false
   */
  decodeOnly?: boolean;
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Return the {@link AuthenticatedUser} attached to `request` by
 * {@link loginRequired} or {@link permissionRequired}.
 *
 * Call this inside a view that has already been wrapped by one of the
 * decorators.  The user is guaranteed non-null when the decorator has
 * allowed the request through.
 *
 * @param request - The current HTTP request.
 * @returns The authenticated user, or `undefined` if the request was not
 *   processed by an auth decorator.
 *
 * @example
 * ```ts
 * import { getRequestUser, loginRequired } from "@alexi/auth";
 *
 * const profileView = loginRequired(async (request, _params) => {
 *   const user = getRequestUser(request)!;
 *   return Response.json({ id: user.id, email: user.email });
 * });
 * ```
 *
 * @category Decorators
 */
export function getRequestUser(
  request: Request,
): AuthenticatedUser | undefined {
  return getRequestContext(request).user as AuthenticatedUser | undefined;
}

/**
 * Return the full ORM model instance attached to `request` by
 * {@link AuthenticationMiddleware} when it is configured with a `userModel`.
 *
 * Returns `undefined` when the middleware was not configured with a
 * `userModel`, when the request is anonymous, or when the user was not found
 * in the database.
 *
 * Use a type parameter to cast the result to your project's user model type
 * without importing it in this package:
 *
 * ```ts
 * import { getRequestUserInstance } from "@alexi/auth";
 * import type { UserModel } from "@myapp/models";
 *
 * const user = getRequestUserInstance<UserModel>(request);
 * ```
 *
 * @param request - The current HTTP request.
 * @returns The ORM instance, or `undefined` if not available.
 *
 * @example
 * ```ts
 * import { getRequestUserInstance } from "@alexi/auth";
 * import type { UserModel } from "@myapp/models";
 *
 * export async function profileView(request: Request): Promise<Response> {
 *   const user = getRequestUserInstance<UserModel>(request);
 *   if (!user) return Response.json({ detail: "Unauthorized" }, { status: 401 });
 *   return Response.json({ name: user.firstName.get() });
 * }
 * ```
 *
 * @category Decorators
 */
export function getRequestUserInstance<T = unknown>(
  request: Request,
): T | undefined {
  return getRequestContext(request).userInstance as T | undefined;
}

/**
 * Wrap a view function so that it requires a valid JWT bearer token.
 *
 * If {@link AuthenticationMiddleware} has already authenticated the request
 * and attached a user (and optional ORM `userInstance`) to the unified
 * {@link RequestContext}, that user is reused and `request.user` is **not**
 * clobbered. Otherwise, the token from the `Authorization: Bearer <token>`
 * header is verified using {@link verifyToken}.
 *
 * On failure a `401 Authentication required.` JSON response is returned
 * immediately.
 *
 * @param view - The view function to protect.
 * @returns A new view function that enforces authentication.
 *
 * @category Decorators
 */
export function loginRequired(
  view: ViewFunction,
  options?: AuthDecoratorOptions,
): ViewFunction {
  const decodeOnly = options?.decodeOnly ?? false;
  return async function (
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> {
    const existingCtx = getRequestContext(request);
    const existingUser = existingCtx.user as AuthenticatedUser | undefined;
    const user = existingUser ??
      (existingCtx.authRejected || existingCtx.authChecked
        ? null
        : await _resolveUser(request, decodeOnly));
    if (!user || user.isActive === false) {
      return Response.json(
        { detail: "Authentication required." },
        { status: 401 },
      );
    }
    setRequestContext(request, { user });
    // Preserve an ORM user model instance attached by AuthenticationMiddleware
    if (existingCtx.userInstance === undefined) {
      (request as unknown as Record<string, unknown>)["user"] = user;
    }
    return view(request, params);
  };
}

/**
 * Wrap a view function so that it requires both authentication and a specific
 * permission.
 *
 * Currently supports the `"admin"` permission, which requires `user.isAdmin`
 * to be truthy.  Additional permission strings are reserved for future use.
 *
 * Reuses any user already attached to the unified {@link RequestContext} by
 * {@link AuthenticationMiddleware} and preserves any ORM `request.user`
 * instance.
 *
 * On authentication failure a `401` response is returned; on permission
 * failure a `403` response is returned.
 *
 * @param perm - The required permission string (currently `"admin"`).
 * @param view - The view function to protect.
 * @param options - Optional decorator options (e.g. `{ decodeOnly: true }` for
 *   browser/Service Worker mode).
 * @returns A new view function that enforces authentication and the given
 *   permission.
 *
 * @category Decorators
 */
export function permissionRequired(
  perm: string,
  view: ViewFunction,
  options?: AuthDecoratorOptions,
): ViewFunction {
  const decodeOnly = options?.decodeOnly ?? false;
  return async function (
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> {
    const existingCtx = getRequestContext(request);
    const existingUser = existingCtx.user as AuthenticatedUser | undefined;
    const user = existingUser ??
      (existingCtx.authRejected || existingCtx.authChecked
        ? null
        : await _resolveUser(request, decodeOnly));
    if (!user || user.isActive === false) {
      return Response.json(
        { detail: "Authentication required." },
        { status: 401 },
      );
    }
    if (!_hasPermission(user, perm)) {
      return Response.json(
        { detail: "Permission denied." },
        { status: 403 },
      );
    }
    setRequestContext(request, { user });
    // Preserve an ORM user model instance attached by AuthenticationMiddleware
    if (existingCtx.userInstance === undefined) {
      (request as unknown as Record<string, unknown>)["user"] = user;
    }
    return view(request, params);
  };
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * Extract and verify the JWT bearer token from an `Authorization` header.
 *
 * When `decodeOnly` is `false` (default, server mode), cryptographic
 * verification via {@link verifyToken} is strictly enforced with no fallback.
 * Only when `decodeOnly` is explicitly `true` (browser / Service Worker mode)
 * is unverified {@link decodeToken} used.
 *
 * @param request - Incoming HTTP request.
 * @param decodeOnly - Explicit browser/SW decode-only mode flag.
 * @returns The decoded user, or `null` if the token is absent or invalid.
 *
 * @internal
 */
async function _resolveUser(
  request: Request,
  decodeOnly = false,
): Promise<AuthenticatedUser | null> {
  const authHeader = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  if (!match) return null;

  const token = match[1];
  const payload: TokenPayload | null = decodeOnly
    ? decodeToken(token)
    : await verifyToken(token);
  if (!payload) return null;

  const userId = payload.userId ?? (payload as Record<string, unknown>).sub;
  if (userId == null) return null;
  if ((payload as Record<string, unknown>).isActive === false) return null;

  // Spread all payload fields so that extra claims (e.g. firstName, lastName)
  // are accessible on AuthenticatedUser without a cast.
  const { userId: _uid, sub: _sub, ...rest } = payload as Record<
    string,
    unknown
  >;

  return {
    ...rest,
    id: userId as number | string,
    email: payload.email,
    isAdmin: payload.isAdmin ?? false,
  };
}

/**
 * Return `true` if `user` satisfies the given permission string.
 *
 * @internal
 */
function _hasPermission(user: AuthenticatedUser, perm: string): boolean {
  if (perm === "admin") return user.isAdmin === true;
  // Future: look up app-level permissions, groups, etc.
  return false;
}
