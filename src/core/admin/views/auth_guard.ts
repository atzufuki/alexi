/**
 * Alexi Admin Auth Guard & CSRF Helpers
 *
 * Provides JWT verification, admin privilege enforcement (`isAdmin`), and
 * CSRF cookie/token validation helpers for all admin views.
 *
 * @module
 */

import { getSecretKey, verifyJWT } from "../../auth/jwt.ts";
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
  /** Whether the request carries a valid, non-expired access JWT */
  authenticated: boolean;
  /** User ID from the token payload (if authenticated) */
  userId?: number;
  /** Email from the token payload (if authenticated) */
  email?: string;
  /** isAdmin flag from the token payload (if authenticated) */
  isAdmin?: boolean;
}

export type AdminAuthCheckResult =
  | { allowed: true; authResult: AuthGuardResult }
  | { allowed: false; response: Response };

// =============================================================================
// Secret Key Helper
// =============================================================================

/**
 * Resolve SECRET_KEY for admin JWT signing and verification.
 *
 * Delegates to `@alexi/core/auth/jwt`'s `getSecretKey()` while supporting an
 * explicit `settings.SECRET_KEY` override.
 */
export function resolveAdminSecretKey(
  settings?: Record<string, unknown>,
): string {
  const override =
    typeof settings?.SECRET_KEY === "string" && settings.SECRET_KEY.length > 0
      ? settings.SECRET_KEY
      : undefined;
  return getSecretKey(override);
}

// =============================================================================
// verifyAdminToken
// =============================================================================

/**
 * Verify the JWT in the request's Authorization header or adminToken cookie.
 *
 * Checks Authorization: Bearer <token> first, then falls back to the
 * `adminToken` HttpOnly cookie (set on login for browser & HTMX requests).
 *
 * Delegates cryptographic verification to `@alexi/core/auth/jwt`'s `verifyJWT()`.
 * Rejects refresh tokens (`tokenType !== "access"` when `tokenType` is present),
 * expired tokens, and unsigned tokens when a `SECRET_KEY` is configured.
 *
 * @param request - The incoming HTTP request
 * @param settings - Optional settings object (reads SECRET_KEY if provided)
 */
export async function verifyAdminToken(
  request: Request,
  settings?: Record<string, unknown>,
): Promise<AuthGuardResult> {
  // 1. Try Authorization: Bearer header
  let token: string | null = null;
  const authHeader = request.headers.get("Authorization") ??
    request.headers.get("authorization");
  if (authHeader) {
    const parts = authHeader.split(" ");
    if (parts.length === 2 && parts[0].toLowerCase() === "bearer" && parts[1]) {
      token = parts[1];
    }
  }

  // 2. Fall back to adminToken HttpOnly cookie
  if (!token) {
    const cookieHeader = request.headers.get("Cookie") ??
      request.headers.get("cookie");
    if (cookieHeader) {
      for (const part of cookieHeader.split(";")) {
        const eqIdx = part.indexOf("=");
        if (eqIdx === -1) continue;
        const name = part.slice(0, eqIdx).trim();
        if (name === "adminToken") {
          token = part.slice(eqIdx + 1).trim();
          break;
        }
      }
    }
  }

  if (!token) return { authenticated: false };

  const secretKey = resolveAdminSecretKey(settings);
  const payload = await verifyJWT(token, secretKey);
  if (!payload) return { authenticated: false };

  // Reject refresh tokens (or any non-access tokenType)
  if (payload.tokenType !== undefined && payload.tokenType !== "access") {
    return { authenticated: false };
  }

  const userId = payload.userId ?? payload.sub;
  const email = typeof payload.email === "string" ? payload.email : undefined;
  const isAdmin = payload.isAdmin === true;

  return {
    authenticated: true,
    userId: userId != null
      ? (typeof userId === "number" ? userId : Number(userId))
      : undefined,
    email,
    isAdmin,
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
