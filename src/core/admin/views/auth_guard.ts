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
  getSecretKey,
  verifyToken,
} from "../../auth/mod.ts";
import { setRequestContext } from "../../http/mod.ts";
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
// verifyAdminToken
// =============================================================================

/**
 * Authenticate an admin request via `@alexi/core/auth`.
 *
 * 1. If `AuthenticationMiddleware` (from `@alexi/core/auth`) has already
 *    authenticated the request (populated `getRequestUser(request)`), uses
 *    that user directly.
 * 2. Otherwise extracts the JWT from `Authorization: Bearer <token>` or the
 *    `adminToken` HttpOnly cookie and verifies it via `@alexi/core/auth`'s
 *    `verifyToken(token, secretOverride, "access")`.
 * 3. Attaches the verified `AuthenticatedUser` onto the unified
 *    `RequestContext` (`setRequestContext`) so downstream `ModelAdmin` hooks
 *    can call `getRequestUser(request)`.
 *
 * @param request - The incoming HTTP request
 * @param settings - Optional settings object (reads SECRET_KEY if provided)
 */
export async function verifyAdminToken(
  request: Request,
  settings?: Record<string, unknown>,
): Promise<AuthGuardResult> {
  // 1. Reuse user already authenticated by @alexi/core/auth AuthenticationMiddleware
  const existingUser = getRequestUser(request);
  if (existingUser) {
    const numericId = typeof existingUser.id === "number"
      ? existingUser.id
      : Number(existingUser.id);
    return {
      authenticated: true,
      userId: Number.isNaN(numericId) ? undefined : numericId,
      email: existingUser.email,
      isAdmin: existingUser.isAdmin === true,
      user: existingUser,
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
  const user: AuthenticatedUser = {
    ...rest,
    id: rawUserId as number | string,
    email,
    isAdmin,
  };

  // Populate unified RequestContext so ModelAdmin hooks can call getRequestUser(request)
  setRequestContext(request, { user });
  const reqObj = request as unknown as Record<string, unknown>;
  if (reqObj["user"] === undefined || reqObj["user"] === null) {
    reqObj["user"] = user;
  }

  const numericId = rawUserId != null
    ? (typeof rawUserId === "number" ? rawUserId : Number(rawUserId))
    : undefined;

  return {
    authenticated: true,
    userId: numericId !== undefined && !Number.isNaN(numericId)
      ? numericId
      : undefined,
    email,
    isAdmin,
    user,
  };
}

// =============================================================================
// Admin Access Enforcement (authenticated + isAdmin)
// =============================================================================

/**
 * Enforce both valid authentication AND `isAdmin === true` on an admin view.
 *
 * - Unauthenticated requests receive a `302` redirect to `<urlPrefix>/login/`.
 * - Authenticated non-admin requests receive `403 Forbidden`.
 */
export async function requireAdminAuth(
  request: Request,
  urlPrefix: string,
  settings?: Record<string, unknown>,
): Promise<AdminAuthCheckResult> {
  const authResult = await verifyAdminToken(request, settings);
  if (!authResult.authenticated) {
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

  if (!authResult.isAdmin) {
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
