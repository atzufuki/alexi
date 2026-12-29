/**
 * Authentication classes for Alexi REST Framework
 *
 * Provides DRF-style authentication classes for ViewSet-level user identification.
 * Authentication runs before permission checks and populates context.user.
 *
 * @module @alexi/restframework/authentication/authentication
 */

import { getSecretKey, verifyJWT } from "@alexi/core/auth/jwt";
import { getRequestContext } from "@alexi/core/http";
import { SessionAuthentication as CoreSessionAuthentication } from "@alexi/core/sessions";
import type { ViewSetContext } from "../viewsets/viewset.ts";

export type { ViewSetContext } from "../viewsets/viewset.ts";

// ============================================================================
// Types
// ============================================================================

/**
 * The authenticated user shape populated by authentication classes
 */
export type AuthenticatedUser = {
  id: number | string;
  email?: string;
  isActive?: boolean;
  isAdmin?: boolean;
  isStaff?: boolean;
  isSuperuser?: boolean;
  [key: string]: unknown;
};

/**
 * Authentication class constructor type
 */
export interface AuthenticationClass {
  /** Construct a new authentication instance. */
  new (): BaseAuthentication;
}

// ============================================================================
// Base Authentication
// ============================================================================

/**
 * Base authentication class
 *
 * All authentication classes should extend this class and implement
 * the authenticate method. Return a user object on success, or null
 * to indicate that this authenticator does not apply to the request
 * (allowing the next authenticator in the list to try).
 *
 * Authentication classes are tried in order. The first one that returns
 * a non-null user wins. If all return null, context.user remains undefined.
 *
 * @example
 * ```ts
 * class ApiKeyAuthentication extends BaseAuthentication {
 *   async authenticate(context: ViewSetContext): Promise<AuthenticatedUser | null> {
 *     const apiKey = context.request.headers.get("X-API-Key");
 *     if (!apiKey) return null;
 *
 *     const user = await UserModel.objects.filter({ apiKey }).first();
 *     if (!user) return null;
 *
 *     return {
 *       id: user.id.get(),
 *       email: user.email.get(),
 *       isAdmin: user.isAdmin.get(),
 *     };
 *   }
 * }
 * ```
 */
export abstract class BaseAuthentication {
  /**
   * Authenticate the request and return a user object, or null.
   *
   * Return null to indicate this authenticator does not apply — the
   * next authenticator in authenticationClasses will be tried.
   *
   * Return a user object to indicate successful authentication.
   * The returned object will be set as context.user.
   *
   * @param context - The ViewSet context with request and params
   * @returns Authenticated user or null
   */
  abstract authenticate(
    context: ViewSetContext,
  ): Promise<AuthenticatedUser | null> | AuthenticatedUser | null;
}

// ============================================================================
// Built-in Authentication Classes
// ============================================================================

/**
 * JWT Bearer token authentication
 *
 * Reads a JWT from the `Authorization: Bearer <token>` header and
 * verifies it using the SECRET_KEY environment variable.
 *
 * The token payload must contain `userId` (or `sub`), and optionally
 * `email` and `isAdmin`.
 *
 * @example
 * ```ts
 * class ArticleViewSet extends ModelViewSet {
 *   authenticationClasses = [JWTAuthentication];
 *   permissionClasses = [IsAuthenticated];
 * }
 * ```
 *
 * @example With custom secret key
 * ```ts
 * class MyAuth extends JWTAuthentication {
 *   override secretKey = Deno.env.get("MY_SECRET_KEY") ?? "fallback";
 * }
 * ```
 */
export class JWTAuthentication extends BaseAuthentication {
  /**
   * Secret key used to verify JWT signatures.
   * Defaults to `conf.SECRET_KEY` (when configured), falling back to the
   * `SECRET_KEY` environment variable.
   */
  secretKey: string = getSecretKey();

  /** Attempt JWT bearer authentication for the current request. */
  async authenticate(
    context: ViewSetContext,
  ): Promise<AuthenticatedUser | null> {
    const existingCtx = getRequestContext(context.request);
    if (existingCtx.authRejected) return null;

    const authHeader = context.request.headers.get("Authorization");
    if (!authHeader) return null;

    const [scheme, token] = authHeader.split(" ");
    if (scheme?.toLowerCase() !== "bearer" || !token) return null;

    // Reuse the user already verified and refreshed from the live ORM record
    // by AuthenticationMiddleware when present on RequestContext.
    if (existingCtx.user && existingCtx.authScheme !== "session") {
      if (existingCtx.user.isActive === false) return null;
      const rawId = existingCtx.user.id ?? existingCtx.user.userId;
      if (rawId == null) return null;
      return {
        ...existingCtx.user,
        id: rawId,
        email: typeof existingCtx.user.email === "string"
          ? existingCtx.user.email
          : undefined,
        isAdmin: existingCtx.user.isAdmin === true,
      };
    }

    if (existingCtx.authChecked) return null;

    try {
      const payload = await verifyJWT(token, this.secretKey);
      if (!payload) return null;

      // Reject refresh tokens (or any non-access tokenType) on API requests
      if (
        payload.tokenType !== undefined &&
        payload.tokenType !== "access"
      ) {
        return null;
      }

      if (payload.isActive === false) return null;

      const userId = payload.userId ?? payload.sub;
      if (userId == null) return null;

      return {
        ...payload,
        id: typeof userId === "number" ? userId : Number(userId) || userId,
        email: typeof payload.email === "string" ? payload.email : undefined,
        isAdmin: payload.isAdmin === true,
      } as AuthenticatedUser;
    } catch {
      return null;
    }
  }
}

/**
 * Session-backed authentication for DRF views and ViewSets.
 *
 * Mirrors Django REST Framework's `rest_framework.authentication.SessionAuthentication`:
 * - Uses the active session populated by `SessionMiddleware` and `login()`.
 * - Enforces CSRF validation on unsafe HTTP methods (`POST`, `PUT`, `PATCH`,
 *   `DELETE`) by default (`enforceCsrf = true`).
 *
 * @example
 * ```ts
 * class ArticleViewSet extends ModelViewSet {
 *   override authenticationClasses = [SessionAuthentication, JWTAuthentication];
 *   override permissionClasses = [IsAuthenticated];
 * }
 * ```
 */
export class SessionAuthentication extends BaseAuthentication {
  /**
   * Whether to enforce CSRF verification on unsafe HTTP methods.
   * @default true
   */
  enforceCsrf: boolean = true;

  /** Attempt session-based authentication for the current request. */
  async authenticate(
    context: ViewSetContext,
  ): Promise<AuthenticatedUser | null> {
    const coreAuth = new CoreSessionAuthentication({
      enforceCsrf: this.enforceCsrf,
    });
    return await coreAuth.authenticate(context);
  }
}
