/**
 * Alexi Admin Auth Guard & CSRF Helpers
 *
 * Provides JWT verification, admin privilege enforcement (`isAdmin`), and
 * CSRF cookie/token validation helpers for all admin views.
 *
 * @module
 */

import { conf, isSettingsConfigured } from "@alexi/core";
import {
  buildCsrfCookieHeader,
  getCsrfToken,
  getCsrfTokenFromCookie,
  verifyCsrfToken,
} from "@alexi/middleware";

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
 * Precedence:
 * 1. Explicit `settings.SECRET_KEY`
 * 2. Configured `@alexi/core` `conf.SECRET_KEY`
 * 3. `Deno.env.get("SECRET_KEY")`
 * 4. `""`
 */
export function resolveAdminSecretKey(
  settings?: Record<string, unknown>,
): string {
  if (
    typeof settings?.SECRET_KEY === "string" && settings.SECRET_KEY.length > 0
  ) {
    return settings.SECRET_KEY;
  }
  if (isSettingsConfigured()) {
    const confSecret = conf.SECRET_KEY;
    if (typeof confSecret === "string" && confSecret.length > 0) {
      return confSecret;
    }
  }
  try {
    return Deno.env.get("SECRET_KEY") ?? "";
  } catch {
    return "";
  }
}

// =============================================================================
// Base64url Helpers (UTF-8 safe)
// =============================================================================

function base64UrlToBytes(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = padded.length % 4;
  const b64 = pad === 0 ? padded : padded + "=".repeat(4 - pad);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function base64UrlDecode(str: string): string {
  return new TextDecoder().decode(base64UrlToBytes(str));
}

// =============================================================================
// HMAC-SHA256 Verification
// =============================================================================

async function verifyHmacSha256(
  signingInput: string,
  signatureB64: string,
  secretKey: string,
): Promise<boolean> {
  try {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secretKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );

    const sigBytes = base64UrlToBytes(signatureB64);

    return await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes.buffer as ArrayBuffer,
      encoder.encode(signingInput),
    );
  } catch {
    return false;
  }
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

  // Split JWT
  const segments = token.split(".");
  if (segments.length !== 3) return { authenticated: false };

  const [headerB64, payloadB64, signatureB64] = segments;

  // Decode header
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(base64UrlDecode(headerB64));
  } catch {
    return { authenticated: false };
  }

  // Decode payload
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(base64UrlDecode(payloadB64));
  } catch {
    return { authenticated: false };
  }

  // Check expiry
  if (typeof payload.exp === "number" && payload.exp < Date.now() / 1000) {
    return { authenticated: false };
  }

  // Reject refresh tokens (or any non-access tokenType)
  if (payload.tokenType !== undefined && payload.tokenType !== "access") {
    return { authenticated: false };
  }

  const alg = header.alg as string | undefined;
  const secretKey = resolveAdminSecretKey(settings);

  if (alg === "HS256") {
    if (!secretKey) return { authenticated: false };

    const valid = await verifyHmacSha256(
      `${headerB64}.${payloadB64}`,
      signatureB64,
      secretKey,
    );
    if (!valid) return { authenticated: false };
  } else if (alg === "none") {
    // Unsigned dev token — accept only when no SECRET_KEY is set
    if (secretKey) {
      return { authenticated: false };
    }
  } else {
    // Unknown algorithm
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
