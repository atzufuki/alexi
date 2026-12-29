/**
 * JWT utilities for Alexi authentication.
 *
 * Provides `createTokenPair` for issuing signed HS256 access and refresh
 * tokens, and `verifyToken` for verifying and decoding them.  These primitives
 * are also reused by `@alexi/restframework`'s `JWTAuthentication` class so that
 * tokens issued here are guaranteed to be accepted by ViewSet auth.
 *
 * @module
 */

import { conf, isSettingsConfigured } from "../conf.ts";
import { ImproperlyConfigured } from "../exceptions/mod.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Discriminator for JWT token purpose.
 *
 * Prevents refresh tokens from being accepted as access tokens on API or admin
 * requests.
 *
 * @category JWT
 */
export type TokenType = "access" | "refresh";

/**
 * A signed JWT token pair returned by {@link createTokenPair}.
 *
 * @category JWT
 */
export interface TokenPair {
  /** Signed HS256 JWT access token. Expires in 1 hour by default. */
  accessToken: string;
  /** Signed HS256 JWT refresh token. Expires in 7 days by default. */
  refreshToken: string;
  /** Unix timestamp (seconds) when the access token expires. */
  expiresAt: number;
}

/**
 * The decoded payload returned by {@link verifyToken}.
 *
 * @category JWT
 */
export interface TokenPayload {
  /** The user's primary key. */
  userId: number | string;
  /** The user's email address. */
  email?: string;
  /** Whether the user has admin privileges. */
  isAdmin?: boolean;
  /** Token purpose discriminator (`"access"` or `"refresh"`). */
  tokenType?: TokenType;
  /** Unix timestamp (seconds) when the token expires. */
  exp: number;
  /** Unix timestamp (seconds) when the token was issued. */
  iat: number;
  /** Allows additional claims present in the payload. */
  [key: string]: unknown;
}

// =============================================================================
// Secret Key Resolution
// =============================================================================

/**
 * Resolve the active JWT secret key.
 *
 * Precedence:
 * 1. Explicit `override` argument (if provided, including `""`)
 * 2. Configured `@alexi/core` `conf.SECRET_KEY` setting (when configured)
 * 3. `SECRET_KEY` environment variable (Deno server)
 * 4. `""` (empty string fallback when unavailable)
 *
 * @param override - Optional explicit secret key override.
 * @returns The resolved secret key string.
 *
 * @category JWT
 */
export function getSecretKey(override?: string): string {
  if (override !== undefined) {
    return override;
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
    // Deno is not available (e.g. Service Worker / browser environment)
    return "";
  }
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Issue a signed HS256 access + refresh token pair for the given user.
 *
 * The secret key is read from `conf.SECRET_KEY` first, falling back to the
 * `SECRET_KEY` environment variable.
 * Token lifetimes default to 1 hour (access) and 7 days (refresh); override
 * them via the `ACCESS_TOKEN_LIFETIME` and `REFRESH_TOKEN_LIFETIME` environment
 * variables (values in seconds).
 *
 * @param userId - The user's primary key.
 * @param email - The user's email address (optional).
 * @param isAdmin - Whether the user is an admin (optional, defaults to false).
 * @returns A {@link TokenPair} containing signed access and refresh tokens.
 *
 * @example
 * ```ts
 * const tokens = await createTokenPair(user.id.get(), user.email.get(), user.isAdmin.get());
 * return Response.json(tokens);
 * ```
 *
 * @category JWT
 */
export async function createTokenPair(
  userId: number | string,
  email?: string,
  isAdmin?: boolean,
  secretKeyOverride?: string,
): Promise<TokenPair> {
  const secretKey = getSecretKey(secretKeyOverride);
  if (!secretKey || secretKey.trim().length === 0) {
    throw new ImproperlyConfigured(
      "createTokenPair requires a non-empty SECRET_KEY. Configure SECRET_KEY in settings or pass secretKey explicitly.",
    );
  }
  const accessLifetime = Number(Deno.env.get("ACCESS_TOKEN_LIFETIME") ?? 3600);
  const refreshLifetime = Number(
    Deno.env.get("REFRESH_TOKEN_LIFETIME") ?? 604800,
  );

  const now = Math.floor(Date.now() / 1000);
  const accessExp = now + accessLifetime;
  const refreshExp = now + refreshLifetime;

  const accessPayload: Record<string, unknown> = {
    userId,
    email,
    isAdmin: isAdmin ?? false,
    tokenType: "access" satisfies TokenType,
    exp: accessExp,
    iat: now,
  };

  const refreshPayload: Record<string, unknown> = {
    userId,
    email,
    isAdmin: isAdmin ?? false,
    tokenType: "refresh" satisfies TokenType,
    exp: refreshExp,
    iat: now,
  };

  const [accessToken, refreshToken] = await Promise.all([
    signJWT(accessPayload, secretKey),
    signJWT(refreshPayload, secretKey),
  ]);

  return { accessToken, refreshToken, expiresAt: accessExp };
}

/**
 * Verify a JWT token and return its decoded payload.
 *
 * Accepts HS256-signed tokens issued by {@link createTokenPair}. Unsigned
 * (`"alg":"none"` or missing `alg`) tokens and requests without a configured
 * `SECRET_KEY` are always rejected (fail closed).
 *
 * By default (`expectedType = "access"`), tokens with `tokenType: "refresh"`
 * (or any non-`"access"` `tokenType`) are rejected so refresh tokens cannot be
 * used to authenticate API requests. Pass `expectedType = "refresh"` when
 * validating a refresh token on a token-refresh endpoint.
 *
 * Returns `null` if the token is invalid, expired, has a mismatched token type,
 * uses an unsupported algorithm, or no non-empty `SECRET_KEY` is configured.
 *
 * @param token - The JWT string to verify.
 * @param secretKey - Optional secret key override. Defaults to `conf.SECRET_KEY`
 *   and then the `SECRET_KEY` environment variable.
 * @param expectedType - Expected `tokenType` claim (`"access"` by default,
 *   `"refresh"`, or `"any"`).
 * @returns The decoded {@link TokenPayload}, or `null` on failure.
 *
 * @example
 * ```ts
 * const payload = await verifyToken(accessToken);
 * if (!payload) return Response.json({ error: "Unauthorized" }, { status: 401 });
 * console.log(payload.userId, payload.email);
 * ```
 *
 * @category JWT
 */
export async function verifyToken(
  token: string,
  secretKey?: string,
  expectedType: TokenType | "any" = "access",
): Promise<TokenPayload | null> {
  const key = getSecretKey(secretKey);
  const raw = await verifyJWT(token, key);
  if (!raw) return null;

  if (!matchesExpectedTokenType(raw.tokenType, expectedType)) {
    return null;
  }

  const userId = raw.userId ?? raw.sub;
  if (userId == null) return null;

  return raw as TokenPayload;
}

/**
 * Decode a JWT token and return its payload **without verifying the signature**.
 *
 * Use this in environments where the secret key is not available, such as
 * Service Workers running in the browser.  The token is still checked for
 * structural validity, expiry, and `tokenType`, but the HMAC signature is not
 * verified.
 *
 * > **Security note:** Never use this on the server side.  The decoded payload
 * > must be treated as untrusted — it is only suitable for UX purposes (e.g.
 * > reading the user's name or redirecting to `/login/` when the token is
 * > absent or expired).  All security-sensitive operations must use
 * > {@link verifyToken} on the server.
 *
 * @param token - The JWT string to decode.
 * @param expectedType - Expected `tokenType` claim (`"access"` by default,
 *   `"refresh"`, or `"any"`).
 * @returns The decoded {@link TokenPayload}, or `null` if the token is
 *   structurally invalid, expired, or has a mismatched token type.
 *
 * @example
 * ```ts
 * // In a Service Worker middleware — no SECRET_KEY available
 * import { decodeToken } from "@alexi/auth";
 *
 * const payload = decodeToken(authHeader.slice(7));
 * if (payload) {
 *   // Use payload for UX only — not for security decisions
 * }
 * ```
 *
 * @category JWT
 */
export function decodeToken(
  token: string,
  expectedType: TokenType | "any" = "access",
): TokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64] = parts;

  const header = parseJsonObjectSegment(headerB64);
  if (!header) return null;

  const payload = parseJsonObjectSegment(payloadB64);
  if (!payload) return null;

  // Check expiry
  if (typeof payload.exp === "number" && payload.exp < Date.now() / 1000) {
    return null;
  }

  if (!matchesExpectedTokenType(payload.tokenType, expectedType)) {
    return null;
  }

  const userId = payload.userId ?? payload.sub;
  if (userId == null) return null;

  return payload as TokenPayload;
}

/**
 * Validate a decoded `tokenType` claim against the expected token type.
 *
 * - `"any"`: always returns `true`.
 * - `"access"`: accepts `"access"` or absent (`undefined`, for legacy/custom
 *   tokens); rejects `"refresh"` or any other value.
 * - `"refresh"`: requires `tokenType === "refresh"`.
 *
 * @internal
 */
function matchesExpectedTokenType(
  tokenType: unknown,
  expectedType: TokenType | "any",
): boolean {
  if (expectedType === "any") return true;
  if (expectedType === "refresh") return tokenType === "refresh";
  // expectedType === "access"
  return tokenType === undefined || tokenType === "access";
}

// =============================================================================
// Internal JWT primitives (shared with @alexi/restframework)
// =============================================================================

/**
 * Sign a payload as a compact HS256 JWT.
 *
 * Requires a non-empty `secretKey`; throws {@link ImproperlyConfigured} when
 * missing or empty so unsigned tokens are never minted.
 *
 * @param payload - JSON-serialisable claims object.
 * @param secretKey - Non-empty HMAC-SHA256 secret.
 * @returns The compact serialisation `header.payload.signature`.
 * @throws {ImproperlyConfigured} When `secretKey` is empty or whitespace-only.
 *
 * @internal
 */
export async function signJWT(
  payload: Record<string, unknown>,
  secretKey: string,
): Promise<string> {
  if (typeof secretKey !== "string" || secretKey.trim().length === 0) {
    throw new ImproperlyConfigured(
      "signJWT requires a non-empty SECRET_KEY. Configure SECRET_KEY in settings or pass secretKey explicitly.",
    );
  }

  const header = { alg: "HS256", typ: "JWT" };

  const headerB64 = base64UrlEncode(JSON.stringify(header));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${headerB64}.${payloadB64}`;

  const signatureB64 = await signHmacSha256(signingInput, secretKey);
  return `${signingInput}.${signatureB64}`;
}

/**
 * Verify an HS256-signed JWT token and return its raw payload object.
 *
 * Fails closed: always rejects tokens when `secretKey` is empty/missing, when
 * the token is unsigned (`"alg":"none"` or missing `alg`), when the signature
 * is empty or invalid, or when an unsupported algorithm is specified.
 *
 * @param token - The JWT compact serialisation to verify.
 * @param secretKey - Non-empty HMAC-SHA256 secret used for signature verification.
 * @returns Decoded payload claims, or `null` if invalid / expired / unsigned.
 *
 * @internal
 */
export async function verifyJWT(
  token: string,
  secretKey: string,
): Promise<Record<string, unknown> | null> {
  if (typeof secretKey !== "string" || secretKey.trim().length === 0) {
    return null;
  }

  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, signatureB64] = parts;
  if (!headerB64 || !payloadB64 || !signatureB64) return null;

  // Decode header and ensure it is a plain non-null, non-array JSON object
  const header = parseJsonObjectSegment(headerB64);
  if (!header) return null;

  // Strictly enforce HS256 — reject alg: "none", missing alg, or any other alg
  if (header.alg !== "HS256") {
    return null;
  }

  // Decode payload and ensure it is a plain non-null, non-array JSON object
  const payload = parseJsonObjectSegment(payloadB64);
  if (!payload) return null;

  // Check expiry
  if (typeof payload.exp === "number" && payload.exp < Date.now() / 1000) {
    return null;
  }

  const valid = await verifyHmacSha256(
    `${headerB64}.${payloadB64}`,
    signatureB64,
    secretKey,
  );
  if (!valid) return null;

  return payload;
}

/**
 * Parse a base64url-encoded JSON JWT segment and ensure the result is a plain,
 * non-null, non-array JSON object.
 *
 * @internal
 */
function parseJsonObjectSegment(
  segmentB64: string,
): Record<string, unknown> | null {
  if (!segmentB64) return null;
  try {
    const parsed: unknown = JSON.parse(base64UrlDecode(segmentB64));
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

// =============================================================================
// Crypto helpers
// =============================================================================

/**
 * Produce an HMAC-SHA256 signature over `data` encoded as base64url.
 *
 * @internal
 */
async function signHmacSha256(
  data: string,
  secretKey: string,
): Promise<string> {
  const encoder = new TextEncoder();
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
    encoder.encode(data),
  );
  return bytesToBase64Url(new Uint8Array(signatureBuffer));
}

/**
 * Verify an HMAC-SHA256 signature.
 *
 * @internal
 */
async function verifyHmacSha256(
  data: string,
  signatureB64: string,
  secretKey: string,
): Promise<boolean> {
  try {
    const encoder = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secretKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const signatureBytes = base64UrlToBytes(signatureB64);
    return await crypto.subtle.verify(
      "HMAC",
      keyMaterial,
      signatureBytes.buffer as ArrayBuffer,
      encoder.encode(data),
    );
  } catch {
    return false;
  }
}

/**
 * Encode a UTF-8 string as base64url (no padding).
 *
 * @internal
 */
function base64UrlEncode(input: string): string {
  return bytesToBase64Url(new TextEncoder().encode(input));
}

/**
 * Decode a base64url string to a UTF-8 string.
 *
 * @internal
 */
function base64UrlDecode(input: string): string {
  return new TextDecoder().decode(base64UrlToBytes(input));
}

/**
 * Decode a base64url string to a `Uint8Array`.
 *
 * @internal
 */
function base64UrlToBytes(input: string): Uint8Array {
  const base64 = input
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(input.length + (4 - (input.length % 4)) % 4, "=");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Encode a `Uint8Array` as a base64url string (no padding).
 *
 * @internal
 */
function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
