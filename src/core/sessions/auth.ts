/**
 * Session-backed authentication helpers for Alexi.
 *
 * Mirrors Django's `django.contrib.auth.login`, `django.contrib.auth.logout`,
 * and DRF's `SessionAuthentication`:
 *
 * - {@link login}: persists the authenticated user into the active session
 *   with automatic session-fixation protection (`cycleKey()` / `flush()`),
 *   optional password-change invalidation hash, and immediate `RequestContext`
 *   population.
 * - {@link logout}: flushes the session and clears `RequestContext.user`.
 * - {@link SessionAuthentication}: authenticates requests backed by an active
 *   session and enforces CSRF verification on unsafe HTTP methods (`POST`,
 *   `PUT`, `PATCH`, `DELETE`).
 *
 * @module @alexi/core/sessions/auth
 */

import type { AuthenticatedUser } from "../auth/decorators.ts";
import { getSecretKey } from "../auth/jwt.ts";
import { setRequestContext } from "../context.ts";
import { ImproperlyConfigured, PermissionDenied } from "../exceptions/mod.ts";
import { verifyCsrfToken } from "../middleware/csrf.ts";
import { getSession } from "./middleware.ts";
import { signHmac, verifyHmac } from "./signing.ts";

// =============================================================================
// Session Auth Constants
// =============================================================================

/** Session key storing the authenticated user's primary key. */
export const SESSION_AUTH_USER_ID_KEY = "_auth_user_id";

/** Session key storing the authenticated user's email address (if present). */
export const SESSION_AUTH_USER_EMAIL_KEY = "_auth_user_email";

/** Session key storing whether the authenticated user has admin privileges. */
export const SESSION_AUTH_USER_ADMIN_KEY = "_auth_user_is_admin";

/** Session key storing the HMAC of the user's password hash for invalidation. */
export const SESSION_AUTH_USER_HASH_KEY = "_auth_user_hash";

const AUTH_HASH_SALT = "alexi.sessions.auth_hash";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);

// =============================================================================
// Types
// =============================================================================

/**
 * Minimal shape of an ORM `Model` / `AbstractUser` instance accepted by
 * {@link login}.
 */
export interface SessionAuthModelLike {
  id: { get(): number | string | null };
  email?: { get(): string | null };
  isAdmin?: { get(): boolean | null };
  password?: { get(): string | null };
}

/**
 * User input accepted by {@link login} — either an {@link AuthenticatedUser}
 * plain object or an ORM `AbstractUser` / `Model` instance.
 */
export type SessionLoginUser = AuthenticatedUser | SessionAuthModelLike;

/**
 * Configuration options for {@link SessionAuthentication}.
 */
export interface SessionAuthenticationOptions {
  /**
   * Whether to enforce CSRF verification on unsafe HTTP methods (`POST`,
   * `PUT`, `PATCH`, `DELETE`).
   * @default true
   */
  enforceCsrf?: boolean;
}

// =============================================================================
// Internal Helpers
// =============================================================================

function _isModelLike(user: SessionLoginUser): user is SessionAuthModelLike {
  return (
    user !== null &&
    typeof user === "object" &&
    "id" in user &&
    user.id !== null &&
    typeof user.id === "object" &&
    typeof (user.id as { get?: unknown }).get === "function"
  );
}

function _extractUserInfo(user: SessionLoginUser): {
  authUser: AuthenticatedUser;
  passwordHash?: string;
  isModelInstance: boolean;
} {
  if (_isModelLike(user)) {
    const id = user.id.get();
    if (id === null || id === undefined) {
      throw new ImproperlyConfigured(
        "Cannot log in an unsaved user model without a primary key (id).",
      );
    }
    const email = user.email?.get() ?? undefined;
    const isAdmin = user.isAdmin?.get() === true;
    const passwordHash = user.password?.get() ?? undefined;
    return {
      authUser: {
        id,
        ...(email !== undefined ? { email } : {}),
        isAdmin,
      },
      passwordHash: passwordHash || undefined,
      isModelInstance: true,
    };
  }

  if (user.id === null || user.id === undefined) {
    throw new ImproperlyConfigured(
      "Cannot log in a user object without an id.",
    );
  }

  return {
    authUser: {
      ...user,
      id: user.id,
      ...(user.email !== undefined ? { email: user.email } : {}),
      isAdmin: user.isAdmin === true,
    },
    isModelInstance: false,
  };
}

// =============================================================================
// Session Auth Hash Helpers
// =============================================================================

/**
 * Compute an HMAC-SHA256 session auth hash from a user's password hash.
 *
 * Mirrors Django's `AbstractBaseUser.get_session_auth_hash()` so that changing
 * a user's password automatically invalidates existing sessions.
 */
export async function computeSessionAuthHash(
  passwordHash: string,
  secretKeyOverride?: string,
): Promise<string | null> {
  const secretKey = getSecretKey(secretKeyOverride);
  if (!secretKey || !passwordHash) return null;
  return await signHmac(passwordHash, secretKey, AUTH_HASH_SALT);
}

/**
 * Verify a stored session auth hash against a user's current password hash.
 */
export async function verifySessionAuthHash(
  passwordHash: string,
  storedHash: string,
  secretKeyOverride?: string,
): Promise<boolean> {
  const secretKey = getSecretKey(secretKeyOverride);
  if (!secretKey || !passwordHash || !storedHash) return false;
  return await verifyHmac(passwordHash, storedHash, secretKey, AUTH_HASH_SALT);
}

// =============================================================================
// login() / logout() / getSessionUser()
// =============================================================================

/**
 * Log a user in and persist their authenticated identity in the active session.
 *
 * Mirrors Django's `django.contrib.auth.login(request, user)`:
 * - Requires {@link SessionMiddleware} to be active on `request`.
 * - Protects against session fixation: flushes the session if it already
 *   belongs to a different user, otherwise rotates the session key via
 *   `session.cycleKey()` while preserving anonymous session data.
 * - Immediately updates `RequestContext` and `request.user`.
 *
 * @param request - The current HTTP request.
 * @param user - An `AbstractUser` model instance or {@link AuthenticatedUser}.
 * @returns The normalized {@link AuthenticatedUser} stored in the session.
 */
export async function login(
  request: Request,
  user: SessionLoginUser,
): Promise<AuthenticatedUser> {
  const session = getSession(request);
  if (!session) {
    throw new ImproperlyConfigured(
      "SessionMiddleware must be installed before calling login().",
    );
  }

  const { authUser, passwordHash, isModelInstance } = _extractUserInfo(user);

  const existingUserId = session.get<number | string>(SESSION_AUTH_USER_ID_KEY);
  if (
    existingUserId !== undefined &&
    String(existingUserId) !== String(authUser.id)
  ) {
    // Switching accounts — flush old session completely to prevent data leak
    await session.flush();
  } else {
    // Rotate session key to prevent session fixation while keeping cart/etc.
    await session.cycleKey();
  }

  session.set(SESSION_AUTH_USER_ID_KEY, authUser.id);
  if (authUser.email !== undefined) {
    session.set(SESSION_AUTH_USER_EMAIL_KEY, authUser.email);
  }
  session.set(SESSION_AUTH_USER_ADMIN_KEY, authUser.isAdmin === true);

  if (passwordHash) {
    const authHash = await computeSessionAuthHash(passwordHash);
    if (authHash) {
      session.set(SESSION_AUTH_USER_HASH_KEY, authHash);
    }
  }

  const req = request as unknown as Record<string, unknown>;
  if (isModelInstance) {
    setRequestContext(request, { user: authUser, userInstance: user });
    req["user"] = user;
  } else {
    setRequestContext(request, { user: authUser, userInstance: undefined });
    req["user"] = authUser;
  }

  return authUser;
}

/**
 * Log out the current user by flushing their session and clearing
 * `RequestContext.user` and `request.user`.
 *
 * Mirrors Django's `django.contrib.auth.logout(request)`.
 */
export async function logout(request: Request): Promise<void> {
  const session = getSession(request);
  if (session) {
    await session.flush();
  }

  setRequestContext(request, { user: undefined, userInstance: undefined });
  (request as unknown as Record<string, unknown>)["user"] = null;
}

/**
 * Read the authenticated user stored in `request`'s active session, or return
 * `null` if no session is present or the session is anonymous.
 */
export function getSessionUser(request: Request): AuthenticatedUser | null {
  const session = getSession(request);
  if (!session) return null;

  const userId = session.get<number | string>(SESSION_AUTH_USER_ID_KEY);
  if (userId === undefined || userId === null) {
    return null;
  }

  const email = session.get<string>(SESSION_AUTH_USER_EMAIL_KEY);
  const isAdmin = session.get<boolean>(SESSION_AUTH_USER_ADMIN_KEY) === true;

  return {
    id: userId,
    ...(email !== undefined ? { email } : {}),
    isAdmin,
  };
}

// =============================================================================
// SessionAuthentication
// =============================================================================

/**
 * Session-based authenticator compatible with both standalone Alexi views and
 * `@alexi/restframework` `APIView` / `ViewSet` `authenticationClasses`.
 *
 * Mirrors DRF's `rest_framework.authentication.SessionAuthentication`:
 * - Resolves the authenticated user from the active session (populated by
 *   {@link SessionMiddleware} and {@link login}).
 * - Enforces CSRF validation on unsafe HTTP methods (`POST`, `PUT`, `PATCH`,
 *   `DELETE`) by default, throwing {@link PermissionDenied} (`403`) on failure.
 * - Returns `null` when no authenticated session exists so subsequent
 *   authenticators (e.g. `JWTAuthentication`) can run.
 */
export class SessionAuthentication {
  /**
   * Whether to enforce CSRF verification on unsafe HTTP methods.
   * @default true
   */
  enforceCsrf: boolean;

  constructor(options: SessionAuthenticationOptions = {}) {
    this.enforceCsrf = options.enforceCsrf ?? true;
  }

  /**
   * Authenticate a request (or `ViewSetContext`) using the active session.
   *
   * @throws {PermissionDenied} When CSRF verification fails on an unsafe method.
   */
  async authenticate(
    contextOrRequest: { request: Request } | Request,
  ): Promise<AuthenticatedUser | null> {
    const request = contextOrRequest instanceof Request
      ? contextOrRequest
      : contextOrRequest.request;

    const user = getSessionUser(request);
    if (!user) return null;

    if (
      this.enforceCsrf &&
      !SAFE_METHODS.has(request.method.toUpperCase())
    ) {
      const result = await verifyCsrfToken(request);
      if (!result.valid) {
        throw new PermissionDenied(
          `CSRF Failed: ${result.reason ?? "CSRF verification failed."}`,
        );
      }
    }

    return user;
  }
}
