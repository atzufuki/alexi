/**
 * Alexi Admin Auth Guard & CSRF Helpers
 *
 * Delegates all JWT verification and request-user propagation to
 * `@alexi/core/auth` (`verifyToken`, `getSecretKey`, `getRequestUser`) and
 * `@alexi/core/http` (`setRequestContext`), eliminating duplicated JWT logic.
 *
 * Also provides admin privilege enforcement (`isAdmin`) and CSRF cookie/token
 * validation helpers for all admin views.
 *
 * @module
 */

import {
  type AuthenticatedUser,
  getRequestUser,
  getRequestUserInstance,
  getSecretKey,
  verifyToken,
} from "../../auth/mod.ts";
import { conf, isSettingsConfigured } from "../../conf.ts";
import { type DatabaseBackend, getBackend, hasBackend } from "../../db/mod.ts";
import { getRequestContext, setRequestContext } from "../../http/mod.ts";
import {
  buildCsrfCookieHeader,
  getCsrfToken,
  getCsrfTokenFromCookie,
  verifyCsrfToken,
} from "../../middleware/mod.ts";

// =============================================================================
// Types
// =============================================================================

export interface AuthGuardResult {
  /** Whether the request carries a valid, non-expired access JWT or middleware user */
  authenticated: boolean;
  /** User ID from the authenticated user / token payload (if authenticated) */
  userId?: number;
  /** Email from the authenticated user / token payload (if authenticated) */
  email?: string;
  /** isAdmin flag from the authenticated user / token payload (if authenticated) */
  isAdmin?: boolean;
  /** Full `@alexi/core/auth` AuthenticatedUser attached to the request */
  user?: AuthenticatedUser;
}

export type AdminAuthCheckResult =
  | { allowed: true; authResult: AuthGuardResult }
  | { allowed: false; response: Response };

// =============================================================================
// Secret Key Helper
// =============================================================================

/**
 * Resolve an explicit `SECRET_KEY` override from an optional settings dict,
 * or `undefined` to let `@alexi/core/auth`'s `getSecretKey()` read `conf.SECRET_KEY`
 * and `Deno.env.get("SECRET_KEY")`.
 */
export function resolveAdminSecretKeyOverride(
  settings?: Record<string, unknown>,
): string | undefined {
  return typeof settings?.SECRET_KEY === "string" &&
      settings.SECRET_KEY.length > 0
    ? settings.SECRET_KEY
    : undefined;
}

/**
 * Resolve SECRET_KEY for admin JWT signing and verification.
 *
 * Delegates to `@alexi/core/auth`'s `getSecretKey()` while supporting an
 * explicit `settings.SECRET_KEY` override.
 */
export function resolveAdminSecretKey(
  settings?: Record<string, unknown>,
): string {
  return getSecretKey(resolveAdminSecretKeyOverride(settings));
}

// =============================================================================
// Token Extraction
// =============================================================================

function extractAdminToken(request: Request): string | null {
  // 1. Try Authorization: Bearer header
  const authHeader = request.headers.get("Authorization") ??
    request.headers.get("authorization");
  if (authHeader) {
    const parts = authHeader.split(" ");
    if (parts.length === 2 && parts[0].toLowerCase() === "bearer" && parts[1]) {
      return parts[1];
    }
  }

  // 2. Fall back to adminToken HttpOnly cookie
  const cookieHeader = request.headers.get("Cookie") ??
    request.headers.get("cookie");
  if (cookieHeader) {
    for (const part of cookieHeader.split(";")) {
      const eqIdx = part.indexOf("=");
      if (eqIdx === -1) continue;
      const name = part.slice(0, eqIdx).trim();
      if (name === "adminToken") {
        const value = part.slice(eqIdx + 1).trim();
        if (value) return value;
        break;
      }
    }
  }

  return null;
}

// =============================================================================
// Live ORM User Helpers
// =============================================================================

function readModelField(
  instance: unknown,
  key: string,
): { present: boolean; value: unknown } {
  if (instance == null || typeof instance !== "object") {
    return { present: false, value: undefined };
  }
  const obj = instance as Record<string, unknown>;
  if (!(key in obj)) {
    return { present: false, value: undefined };
  }
  const field = obj[key];
  if (
    field !== null &&
    typeof field === "object" &&
    typeof (field as { get?: unknown }).get === "function"
  ) {
    return { present: true, value: (field as { get(): unknown }).get() };
  }
  return { present: true, value: field };
}

function refreshAuthUserFromInstance(
  baseUser: AuthenticatedUser,
  instance: unknown,
): { user: AuthenticatedUser; isActive: boolean } {
  const refreshed: AuthenticatedUser = { ...baseUser };

  const isActiveField = readModelField(instance, "isActive");
  if (isActiveField.present) {
    refreshed.isActive = Boolean(isActiveField.value);
  }

  const isAdminField = readModelField(instance, "isAdmin");
  if (isAdminField.present) {
    refreshed.isAdmin = Boolean(isAdminField.value);
  }

  const isStaffField = readModelField(instance, "isStaff");
  if (isStaffField.present) {
    refreshed.isStaff = Boolean(isStaffField.value);
  }

  const isSuperuserField = readModelField(instance, "isSuperuser");
  if (isSuperuserField.present) {
    refreshed.isSuperuser = Boolean(isSuperuserField.value);
  }

  const emailField = readModelField(instance, "email");
  if (emailField.present && typeof emailField.value === "string") {
    refreshed.email = emailField.value;
  }

  return {
    user: refreshed,
    isActive: refreshed.isActive !== false,
  };
}

function resolveAuthUserModel(settings?: Record<string, unknown>): unknown {
  if (settings && settings.AUTH_USER_MODEL !== undefined) {
    return settings.AUTH_USER_MODEL;
  }
  if (isSettingsConfigured()) {
    return conf.AUTH_USER_MODEL;
  }
  return undefined;
}

async function lookupLiveUser(
  userId: number | string,
  settings?: Record<string, unknown>,
  backend?: DatabaseBackend,
): Promise<{ checked: boolean; instance: unknown }> {
  const userModel = resolveAuthUserModel(settings);
  if (typeof userModel !== "function") {
    return { checked: false, instance: null };
  }

  const objects = (userModel as { objects?: Record<string, unknown> }).objects;
  if (!objects || typeof objects !== "object") {
    return { checked: false, instance: null };
  }

  const resolvedBackend = backend ??
    (hasBackend("default") ? getBackend() : undefined);

  if (resolvedBackend && typeof objects.using === "function") {
    const qs = (objects.using as (b: DatabaseBackend) => {
      filter(q: Record<string, unknown>): { first(): Promise<unknown> };
    })(resolvedBackend);
    const instance = await qs.filter({ id: userId }).first();
    return { checked: true, instance };
  }

  if (
    typeof objects.filter === "function" &&
    (typeof objects.using !== "function" || hasBackend("default"))
  ) {
    const instance = await (objects.filter as (
      q: Record<string, unknown>,
    ) => { first(): Promise<unknown> })({ id: userId }).first();
    return { checked: true, instance };
  }

  return { checked: false, instance: null };
}

// =============================================================================
// verifyAdminToken
// =============================================================================

/**
 * Authenticate an admin request via `@alexi/core/auth`.
 *
 * 1. If `AuthenticationMiddleware` already explicitly rejected credentials
 *    (e.g. inactive or deleted user), fails closed immediately.
 * 2. If `AuthenticationMiddleware` has already authenticated the request
 *    (populated `getRequestUser(request)`), checks live `isActive !== false`
 *    and refreshes flags from any attached ORM user instance (or live
 *    `AUTH_USER_MODEL` record when configured).
 * 3. Otherwise extracts the JWT from `Authorization: Bearer <token>` or the
 *    `adminToken` HttpOnly cookie, verifies it via `@alexi/core/auth`'s
 *    `verifyToken(token, secretOverride, "access")`, and enforces live
 *    `isActive !== false` and `isAdmin` flags against `AUTH_USER_MODEL` when
 *    configured.
 * 4. Attaches the verified `AuthenticatedUser` onto the unified
 *    `RequestContext` (`setRequestContext`) so downstream `ModelAdmin` hooks
 *    can call `getRequestUser(request)`.
 *
 * @param request - The incoming HTTP request
 * @param settings - Optional settings object (reads SECRET_KEY and AUTH_USER_MODEL)
 * @param backend - Optional database backend for live `AUTH_USER_MODEL` lookup
 */
export async function verifyAdminToken(
  request: Request,
  settings?: Record<string, unknown>,
  backend?: DatabaseBackend,
): Promise<AuthGuardResult> {
  const existingCtx = getRequestContext(request);
  if (existingCtx.authRejected) {
    return { authenticated: false };
  }

  // 1. Reuse user already authenticated by @alexi/core/auth AuthenticationMiddleware
  const existingUser = getRequestUser(request);
  if (existingUser) {
    let liveInstance = getRequestUserInstance(request);
    if (liveInstance == null && existingUser.id != null) {
      const lookup = await lookupLiveUser(existingUser.id, settings, backend);
      if (lookup.checked) {
        if (lookup.instance == null) {
          return { authenticated: false };
        }
        liveInstance = lookup.instance;
      }
    }

    const { user: refreshedUser, isActive } = liveInstance != null
      ? refreshAuthUserFromInstance(existingUser, liveInstance)
      : { user: existingUser, isActive: existingUser.isActive !== false };

    if (!isActive) {
      return { authenticated: false };
    }

    setRequestContext(request, {
      user: refreshedUser,
      ...(liveInstance != null ? { userInstance: liveInstance } : {}),
    });

    const numericId = typeof refreshedUser.id === "number"
      ? refreshedUser.id
      : Number(refreshedUser.id);
    return {
      authenticated: true,
      userId: Number.isNaN(numericId) ? undefined : numericId,
      email: refreshedUser.email,
      isAdmin: refreshedUser.isAdmin === true,
      user: refreshedUser,
    };
  }

  // 2. Extract bearer header or adminToken HttpOnly cookie
  const token = extractAdminToken(request);
  if (!token) return { authenticated: false };

  // 3. Delegate cryptographic verification and tokenType enforcement to @alexi/core/auth
  const secretOverride = resolveAdminSecretKeyOverride(settings);
  const payload = await verifyToken(token, secretOverride, "access");
  if (!payload) return { authenticated: false };

  const rawUserId = payload.userId ?? payload.sub;
  const email = typeof payload.email === "string" ? payload.email : undefined;
  const isAdmin = payload.isAdmin === true;

  const { userId: _uid, sub: _sub, ...rest } = payload as Record<
    string,
    unknown
  >;
  let user: AuthenticatedUser = {
    ...rest,
    id: rawUserId as number | string,
    email,
    isAdmin,
  };

  if (user.isActive === false) {
    return { authenticated: false };
  }

  // 4. Refresh flags from live AUTH_USER_MODEL DB record when configured
  let liveInstance: unknown = undefined;
  if (rawUserId != null) {
    const lookup = await lookupLiveUser(
      rawUserId as number | string,
      settings,
      backend,
    );
    if (lookup.checked) {
      if (lookup.instance == null) {
        return { authenticated: false };
      }
      liveInstance = lookup.instance;
      const refreshed = refreshAuthUserFromInstance(user, liveInstance);
      if (!refreshed.isActive) {
        return { authenticated: false };
      }
      user = refreshed.user;
    }
  }

  // Populate unified RequestContext so ModelAdmin hooks can call getRequestUser(request)
  setRequestContext(request, {
    user,
    ...(liveInstance != null ? { userInstance: liveInstance } : {}),
  });
  const reqObj = request as unknown as Record<string, unknown>;
  if (reqObj["user"] === undefined || reqObj["user"] === null) {
    reqObj["user"] = liveInstance ?? user;
  }

  const numericId = rawUserId != null
    ? (typeof rawUserId === "number" ? rawUserId : Number(rawUserId))
    : undefined;

  return {
    authenticated: true,
    userId: numericId !== undefined && !Number.isNaN(numericId)
      ? numericId
      : undefined,
    email: user.email,
    isAdmin: user.isAdmin === true,
    user,
  };
}

// =============================================================================
// Admin Access Enforcement (authenticated + isActive + isAdmin)
// =============================================================================

/**
 * Enforce valid authentication, live `isActive !== false`, AND `isAdmin === true`
 * on an admin view.
 *
 * - Unauthenticated or inactive users receive a `302` redirect to `<urlPrefix>/login/`.
 * - Authenticated non-admin requests receive `403 Forbidden`.
 */
export async function requireAdminAuth(
  request: Request,
  urlPrefix: string,
  settings?: Record<string, unknown>,
  backend?: DatabaseBackend,
): Promise<AdminAuthCheckResult> {
  const authResult = await verifyAdminToken(request, settings, backend);
  if (!authResult.authenticated || authResult.user?.isActive === false) {
    const loginUrl = `${urlPrefix}/login/`;
    return {
      allowed: false,
      response: new Response(null, {
        status: 302,
        headers: {
          Location: loginUrl,
          "HX-Redirect": loginUrl,
        },
      }),
    };
  }

  if (authResult.isAdmin !== true) {
    return {
      allowed: false,
      response: new Response("Forbidden: admin access required.", {
        status: 403,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      }),
    };
  }

  return { allowed: true, authResult };
}

// =============================================================================
// Admin CSRF Helpers
// =============================================================================

/**
 * Obtain the CSRF token for an admin GET/form response and build a `Set-Cookie`
 * header if the client does not yet have a `csrftoken` cookie.
 */
export function prepareAdminCsrf(
  request: Request | undefined,
  urlPrefix: string,
): { csrfToken: string; csrfCookieHeader?: string } {
  const cookiePath = urlPrefix || "/";
  if (!request) {
    const token = getCsrfToken(new Request("http://localhost/"));
    return {
      csrfToken: token,
      csrfCookieHeader: buildCsrfCookieHeader(token, {
        cookiePath,
        cookieSameSite: "Strict",
      }),
    };
  }

  const hadCookie = getCsrfTokenFromCookie(request) !== null;
  const csrfToken = getCsrfToken(request);
  return {
    csrfToken,
    csrfCookieHeader: hadCookie ? undefined : buildCsrfCookieHeader(csrfToken, {
      cookiePath,
      cookieSameSite: "Strict",
    }),
  };
}

/**
 * Validate CSRF token on an admin POST request.
 * Returns a `403 Forbidden` Response on failure, or `null` when valid.
 */
export async function enforceAdminCsrf(
  request: Request,
  submittedToken?: string | null,
): Promise<Response | null> {
  const result = await verifyCsrfToken(request, { submittedToken });
  if (!result.valid) {
    return new Response(
      `Forbidden (CSRF verification failed: ${result.reason})`,
      {
        status: 403,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      },
    );
  }
  return null;
}
