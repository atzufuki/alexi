/**
 * Alexi Admin Login Views
 *
 * Handles GET /admin/login/, POST /admin/login/, and GET|POST /admin/logout/.
 * Authentication is JWT-based: on success the browser stores the token in
 * localStorage (via admin.js) and subsequent HTMX requests inject it as
 * Authorization: Bearer <token>.
 *
 * @module
 */

import type { AdminSite } from "../site.ts";
import type { DatabaseBackend } from "@alexi/db";
import { loginTemplate } from "../templates/mpa/base.ts";
import {
  enforceAdminCsrf,
  prepareAdminCsrf,
  resolveAdminSecretKey,
} from "./auth_guard.ts";

// =============================================================================
// Redirect Safety Helper
// =============================================================================

/**
 * Validate that a redirect target URL is a safe relative path on the same
 * origin.
 *
 * Blocks open-redirect payloads such as:
 * - External URLs (`https://evil.com`)
 * - Protocol-relative URLs (`//evil.com`, `///evil.com`)
 * - Backslash-prefixed URLs (`/\evil.com`)
 * - Control characters / CR / LF header injection
 * - `javascript:` or other non-relative schemes
 */
export function isSafeRedirectUrl(url: string): boolean {
  if (!url || !url.startsWith("/")) return false;
  if (url.startsWith("//") || url.startsWith("/\\")) return false;
  if (url.includes("\\")) return false;
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }

  try {
    const parsed = new URL(url, "http://localhost");
    return parsed.origin === "http://localhost";
  } catch {
    return false;
  }
}

// =============================================================================
// Types
// =============================================================================

/**
 * The shape of a user model class accepted as AUTH_USER_MODEL.
 *
 * Can be either:
 * - An `AbstractUser` subclass (recommended) — no standalone `verifyPassword`
 *   export required; password verification is an instance method.
 * - A legacy module path string — dynamically imported, must export
 *   `UserModel` and `verifyPassword` (deprecated, kept for backwards compat).
 */
export type AuthUserModelClass = {
  new (): {
    password?: { get(): unknown };
    [key: string]: unknown;
    verifyPassword(plain: string): Promise<boolean>;
  };
  objects: {
    using(b: DatabaseBackend): {
      filter(q: Record<string, unknown>): {
        first(): Promise<unknown>;
      };
    };
  };
};

export interface LoginViewContext {
  request: Request;
  params: Record<string, string>;
  adminSite: AdminSite;
  backend: DatabaseBackend;
  /** Settings object, used to load AUTH_USER_MODEL and SECRET_KEY */
  settings?: Record<string, unknown>;
}

// =============================================================================
// JWT Helpers (inline — avoids dependency on @alexi/auth internals)
// =============================================================================

/**
 * Base64url-encode a Uint8Array.
 */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
}

/**
 * Create an HS256-signed JWT.
 * Falls back to unsigned (alg: none) when no secret is set — dev only.
 */
async function createJWT(
  payload: Record<string, unknown>,
  secretKey: string,
): Promise<string> {
  const encoder = new TextEncoder();

  if (secretKey) {
    const header = base64UrlEncode(
      encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })),
    );
    const body = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
    const signingInput = `${header}.${body}`;

    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secretKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );

    const signatureBuffer = await crypto.subtle.sign(
      "HMAC",
      keyMaterial,
      encoder.encode(signingInput),
    );

    const sig = base64UrlEncode(new Uint8Array(signatureBuffer));
    return `${signingInput}.${sig}`;
  } else {
    // No secret — unsigned token (development only)
    const header = base64UrlEncode(
      encoder.encode(JSON.stringify({ alg: "none", typ: "JWT" })),
    );
    const body = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
    return `${header}.${body}.`;
  }
}

/**
 * Create an access token for the given user.
 * Expires in 15 minutes.
 */
async function createAccessToken(
  userId: unknown,
  email: string,
  isAdmin: boolean,
  secretKey: string,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return createJWT(
    {
      userId,
      email,
      isAdmin,
      tokenType: "access",
      iat: now,
      exp: now + 15 * 60, // 15 minutes
    },
    secretKey,
  );
}

// =============================================================================
// User Model Helpers
// =============================================================================

interface UserRecord {
  id: unknown;
  email: string;
  password: string;
  isAdmin: boolean;
  isActive: boolean;
}

type UserModelLike = AuthUserModelClass;

/**
 * Load UserModel from AUTH_USER_MODEL setting.
 *
 * Accepts either:
 * - A model class directly (recommended, no dynamic import needed)
 * - A legacy file path string (deprecated, dynamically imported)
 */
async function loadUserModel(
  authUserModel: unknown,
): Promise<{
  UserModel: UserModelLike | null;
}> {
  // New pattern: model class passed directly
  if (typeof authUserModel === "function") {
    return { UserModel: authUserModel as UserModelLike };
  }

  // Legacy pattern: file path string — dynamic import
  if (typeof authUserModel === "string") {
    try {
      let url = authUserModel;
      if (!url.startsWith("file://") && !url.startsWith("http")) {
        const normalized = url.replace(/\\/g, "/");
        if (/^[A-Za-z]:\//.test(normalized)) {
          url = `file:///${normalized}`;
        } else if (normalized.startsWith("/")) {
          url = `file://${normalized}`;
        } else {
          const cwd = Deno.cwd().replace(/\\/g, "/");
          const abs = `${cwd}/${normalized}`;
          url = /^[A-Za-z]:\//.test(abs) ? `file:///${abs}` : `file://${abs}`;
        }
      }

      const mod = await import(url);
      const UserModel = (mod.UserModel as UserModelLike | undefined) ?? null;

      return { UserModel };
    } catch {
      return { UserModel: null };
    }
  }

  return { UserModel: null };
}

/**
 * Extract a plain value from a model field (supports .get() accessor or raw value).
 */
function fieldValue(model: unknown, key: string): unknown {
  const obj = model as Record<string, unknown>;
  const field = obj[key];
  if (field && typeof field === "object" && "get" in field) {
    return (field as { get(): unknown }).get();
  }
  return field;
}

// =============================================================================
// GET /admin/login/
// =============================================================================

function normalizeAdminPrefix(rawPrefix: string): string {
  let p = rawPrefix.replace(/\/$/, "");
  if (!p.startsWith("/")) p = `/${p}`;
  return p;
}

/**
 * Render the login page (GET).
 */
export function renderLoginPage(
  adminSite: AdminSite,
  options: {
    error?: string;
    next?: string;
    request?: Request;
    csrfToken?: string;
  } = {},
): Response {
  const urlPrefix = normalizeAdminPrefix(adminSite.urlPrefix);
  const safeNext = options.next && isSafeRedirectUrl(options.next)
    ? options.next
    : undefined;

  const { csrfToken, csrfCookieHeader } = options.csrfToken
    ? { csrfToken: options.csrfToken, csrfCookieHeader: undefined }
    : prepareAdminCsrf(options.request, urlPrefix);

  const html = loginTemplate({
    siteTitle: adminSite.title,
    urlPrefix,
    error: options.error,
    next: safeNext,
    csrfToken,
  });

  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  if (csrfCookieHeader) {
    headers.append("Set-Cookie", csrfCookieHeader);
  }

  return new Response(html, {
    status: 200,
    headers,
  });
}

// =============================================================================
// POST /admin/login/
// =============================================================================

/**
 * Handle login form submission (POST).
 *
 * Validates CSRF token first, verifies credentials and `isAdmin`, and sets
 * an `HttpOnly; SameSite=Strict` `adminToken` cookie scoped to
 * `AdminSite.urlPrefix`. Never exposes the JWT to JavaScript / `localStorage`.
 */
export async function handleLoginPost(
  context: LoginViewContext,
): Promise<Response> {
  const { request, adminSite, backend, settings } = context;
  const urlPrefix = normalizeAdminPrefix(adminSite.urlPrefix);
  let email = "";
  let password = "";
  let next = "";
  let submittedCsrfToken: string | null = null;

  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const text = await request.text();
      const params = new URLSearchParams(text);
      email = params.get("email") ?? "";
      password = params.get("password") ?? "";
      next = params.get("next") ?? "";
      submittedCsrfToken = params.get("csrfmiddlewaretoken");
    } else if (contentType.includes("multipart/form-data")) {
      const formData = await request.formData();
      email = (formData.get("email") as string) ?? "";
      password = (formData.get("password") as string) ?? "";
      next = (formData.get("next") as string) ?? "";
      const csrfVal = formData.get("csrfmiddlewaretoken");
      submittedCsrfToken = typeof csrfVal === "string" ? csrfVal : null;
    }
  } catch {
    return renderLoginPage(adminSite, {
      error: "Invalid form submission.",
      request,
    });
  }

  // Enforce CSRF verification on login POST
  const csrfError = await enforceAdminCsrf(request, submittedCsrfToken);
  if (csrfError) {
    return csrfError;
  }

  const safeNext = next && isSafeRedirectUrl(next) ? next : "";

  if (!email || !password) {
    return renderLoginPage(adminSite, {
      error: "Please enter both email and password.",
      next: safeNext,
      request,
    });
  }

  // Load AUTH_USER_MODEL
  const authUserModel = settings?.AUTH_USER_MODEL;
  if (!authUserModel) {
    return renderLoginPage(adminSite, {
      error: "Authentication is not configured (AUTH_USER_MODEL missing).",
      next: safeNext,
      request,
    });
  }

  const { UserModel } = await loadUserModel(authUserModel);

  if (!UserModel) {
    return renderLoginPage(adminSite, {
      error:
        "Authentication configuration error. Check AUTH_USER_MODEL exports.",
      next: safeNext,
      request,
    });
  }

  // Look up the user
  let user: unknown = null;
  try {
    user = await UserModel.objects.using(backend).filter({ email }).first();
  } catch {
    return renderLoginPage(adminSite, {
      error: "An error occurred during authentication.",
      next: safeNext,
      request,
    });
  }

  if (!user) {
    return renderLoginPage(adminSite, {
      error: "Invalid email or password.",
      next: safeNext,
      request,
    });
  }

  // Verify password via instance method (AbstractUser) or legacy passwordHash field
  let passwordValid = false;
  try {
    const userObj = user as Record<string, unknown>;
    if (
      typeof (userObj as { verifyPassword?: unknown }).verifyPassword ===
        "function"
    ) {
      // New pattern: AbstractUser instance method
      passwordValid =
        await (userObj as { verifyPassword: (p: string) => Promise<boolean> })
          .verifyPassword(password);
    } else {
      // Legacy pattern: standalone verifyPassword from module (passwordHash field)
      const authUserModelPath = settings?.AUTH_USER_MODEL as string | undefined;
      if (typeof authUserModelPath === "string") {
        let url = authUserModelPath;
        if (!url.startsWith("file://") && !url.startsWith("http")) {
          const normalized = url.replace(/\\/g, "/");
          if (/^[A-Za-z]:\//.test(normalized)) {
            url = `file:///${normalized}`;
          } else if (normalized.startsWith("/")) {
            url = `file://${normalized}`;
          } else {
            const cwd = Deno.cwd().replace(/\\/g, "/");
            const abs = `${cwd}/${normalized}`;
            url = /^[A-Za-z]:\//.test(abs) ? `file:///${abs}` : `file://${abs}`;
          }
        }
        const mod = await import(url);
        const verifyPassword = mod.verifyPassword as
          | ((plain: string, hash: string) => Promise<boolean>)
          | undefined;
        if (verifyPassword) {
          const storedHash = fieldValue(user, "passwordHash") as string;
          passwordValid = await verifyPassword(password, storedHash);
        }
      }
    }
  } catch {
    return renderLoginPage(adminSite, {
      error: "An error occurred during authentication.",
      next: safeNext,
      request,
    });
  }

  if (!passwordValid) {
    return renderLoginPage(adminSite, {
      error: "Invalid email or password.",
      next: safeNext,
      request,
    });
  }

  // Check isActive
  const isActive = fieldValue(user, "isActive") as boolean;
  if (!isActive) {
    return renderLoginPage(adminSite, {
      error: "This account is inactive.",
      next: safeNext,
      request,
    });
  }

  // Check isAdmin (admin panel requires admin access)
  const isAdmin = fieldValue(user, "isAdmin") as boolean;
  if (!isAdmin) {
    return renderLoginPage(adminSite, {
      error: "You do not have permission to access the admin panel.",
      next: safeNext,
      request,
    });
  }

  // Create JWT token
  const userId = fieldValue(user, "id");
  const userEmail = fieldValue(user, "email") as string;
  const secretKey = resolveAdminSecretKey(settings);

  let token: string;
  try {
    token = await createAccessToken(userId, userEmail, isAdmin, secretKey);
  } catch {
    return renderLoginPage(adminSite, {
      error: "Failed to create session token.",
      next: safeNext,
      request,
    });
  }

  // Determine redirect target (block protocol-relative and external URLs)
  const redirectTo = safeNext || `${urlPrefix}/`;
  const cookiePath = urlPrefix || "/";

  // Authenticate strictly via HttpOnly cookie — never mirror JWT to
  // localStorage via X-Admin-Token.
  return new Response("", {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Admin-Redirect": redirectTo,
      "Set-Cookie":
        `adminToken=${token}; Path=${cookiePath}; SameSite=Strict; HttpOnly`,
    },
  });
}

// =============================================================================
// POST /admin/logout/
// =============================================================================

/**
 * Handle admin logout (POST only).
 *
 * Rejects non-POST methods with `405 Method Not Allowed`, validates CSRF on
 * POST requests, clears the HttpOnly `adminToken` cookie using
 * `AdminSite.urlPrefix` as the cookie `Path`, and redirects to the login page.
 */
export async function handleLogout(
  adminSite: AdminSite,
  request?: Request,
): Promise<Response> {
  if (request && request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: {
        Allow: "POST",
        "Content-Type": "text/plain; charset=utf-8",
      },
    });
  }

  if (request) {
    const csrfError = await enforceAdminCsrf(request);
    if (csrfError) {
      return csrfError;
    }
  }

  const urlPrefix = normalizeAdminPrefix(adminSite.urlPrefix);
  const cookiePath = urlPrefix || "/";
  const loginUrl = `${urlPrefix}/login/`;
  const isHtmx = request?.headers.get("HX-Request") === "true";

  return new Response("", {
    status: isHtmx ? 200 : 302,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      Location: loginUrl,
      "X-Admin-Logout": "true",
      "X-Admin-Redirect": loginUrl,
      "Set-Cookie":
        `adminToken=; Path=${cookiePath}; SameSite=Strict; HttpOnly; Max-Age=0`,
    },
  });
}
