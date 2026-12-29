/**
 * Web Crypto HMAC-SHA256 signing & RFC 6265 cookie utilities for Alexi.
 *
 * Shared by `@alexi/core/sessions` and `@alexi/core/messages`.
 * 100% pure TypeScript using standard Web Crypto (`crypto.subtle`,
 * `crypto.getRandomValues`) — works across Deno, Deno Deploy, and Service
 * Workers.
 *
 * @module @alexi/core/sessions/signing
 */

import { getSecretKey } from "../auth/jwt.ts";
import { ImproperlyConfigured } from "../exceptions/mod.ts";

// =============================================================================
// Base64URL Helpers (UTF-8 safe, zero Node/Deno-specific APIs)
// =============================================================================

/**
 * Encode a `Uint8Array` as a base64url string (without padding).
 */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Decode a base64url string into a `Uint8Array`.
 */
export function base64UrlToBytes(input: string): Uint8Array {
  const base64 = input
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(input.length + ((4 - (input.length % 4)) % 4), "=");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Encode a UTF-8 string as base64url.
 */
export function base64UrlEncode(input: string): string {
  return bytesToBase64Url(new TextEncoder().encode(input));
}

/**
 * Decode a base64url string to UTF-8.
 */
export function base64UrlDecode(input: string): string {
  return new TextDecoder().decode(base64UrlToBytes(input));
}

// =============================================================================
// Random Key Generation
// =============================================================================

/**
 * Generate a cryptographically random session key (32 bytes / 256 bits of
 * entropy, encoded as base64url).
 */
export function generateSessionKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

// =============================================================================
// HMAC-SHA256 Signing & Verification (with domain separation salt)
// =============================================================================

/**
 * Resolve the signing secret key, throwing {@link ImproperlyConfigured} when
 * no secret key is configured.
 */
export function requireSecretKey(
  override?: string,
  caller = "Signed cookie",
): string {
  const key = getSecretKey(override);
  if (!key) {
    throw new ImproperlyConfigured(
      `${caller} requires a non-empty SECRET_KEY. Configure SECRET_KEY in settings or pass secretKey explicitly.`,
    );
  }
  return key;
}

/**
 * Produce a base64url-encoded HMAC-SHA256 signature over `${salt}:${data}`.
 */
export async function signHmac(
  data: string,
  secretKey: string,
  salt: string,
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
    encoder.encode(`${salt}:${data}`),
  );
  return bytesToBase64Url(new Uint8Array(signatureBuffer));
}

/**
 * Verify a base64url-encoded HMAC-SHA256 signature over `${salt}:${data}` using
 * constant-time Web Crypto verification.
 */
export async function verifyHmac(
  data: string,
  signatureB64: string,
  secretKey: string,
  salt: string,
): Promise<boolean> {
  if (!secretKey || !signatureB64) return false;
  try {
    const encoder = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secretKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const sigBytes = base64UrlToBytes(signatureB64);
    // Reject non-canonical base64url signatures (e.g. altered unused trailing bits)
    if (bytesToBase64Url(sigBytes) !== signatureB64) return false;
    return await crypto.subtle.verify(
      "HMAC",
      keyMaterial,
      sigBytes.buffer as ArrayBuffer,
      encoder.encode(`${salt}:${data}`),
    );
  } catch {
    return false;
  }
}

/**
 * Encode a JSON-serializable value and sign it as `<payloadB64>.<signatureB64>`
 * using HMAC-SHA256 with domain separation `salt`.
 */
export async function signJsonPayload(
  payload: unknown,
  secretKey: string,
  salt: string,
): Promise<string> {
  const key = requireSecretKey(secretKey, "signJsonPayload");
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const signature = await signHmac(payloadB64, key, salt);
  return `${payloadB64}.${signature}`;
}

/**
 * Verify and decode a `<payloadB64>.<signatureB64>` token signed with
 * {@link signJsonPayload}.
 *
 * Returns `null` when the token is malformed, the secret key is missing/wrong,
 * or the signature fails verification.
 */
export async function verifyJsonPayload<T = unknown>(
  signedValue: string,
  secretKey: string,
  salt: string,
): Promise<T | null> {
  if (!signedValue || !secretKey) return null;
  const dotIdx = signedValue.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === signedValue.length - 1) {
    return null;
  }
  const payloadB64 = signedValue.slice(0, dotIdx);
  const signatureB64 = signedValue.slice(dotIdx + 1);
  // Reject tokens containing unexpected extra dots
  if (payloadB64.includes(".")) return null;

  const valid = await verifyHmac(payloadB64, signatureB64, secretKey, salt);
  if (!valid) return null;

  try {
    return JSON.parse(base64UrlDecode(payloadB64)) as T;
  } catch {
    return null;
  }
}

// =============================================================================
// Cookie Parsing & Serialization
// =============================================================================

/**
 * Options for building a `Set-Cookie` header value.
 */
export interface SerializeCookieOptions {
  /** Cookie `Path` attribute (defaults to `"/"`). */
  path?: string;
  /** Cookie `Domain` attribute. */
  domain?: string;
  /** Cookie `Max-Age` in seconds. Omitted when `undefined`. */
  maxAge?: number;
  /** Cookie `Expires` date. */
  expires?: Date;
  /** Set `HttpOnly` flag. */
  httpOnly?: boolean;
  /** Set `Secure` flag. */
  secure?: boolean;
  /** Set `SameSite` attribute. */
  sameSite?: "Strict" | "Lax" | "None";
}

/**
 * Parse a `Cookie` request header into a map of cookie names to values.
 */
export function parseCookieHeader(
  cookieHeader: string | null,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;

  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex === -1) continue;
    const name = part.slice(0, eqIndex).trim();
    if (!name) continue;
    const value = part.slice(eqIndex + 1).trim();
    result[name] = value;
  }
  return result;
}

/**
 * Read a single cookie value from a `Request`, or `null` if absent/empty.
 */
export function getCookieValue(
  request: Request,
  cookieName: string,
): string | null {
  const cookieHeader = request.headers.get("Cookie") ??
    request.headers.get("cookie");
  if (!cookieHeader) return null;

  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex === -1) continue;
    const name = part.slice(0, eqIndex).trim();
    if (name === cookieName) {
      const value = part.slice(eqIndex + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

/**
 * Build a `Set-Cookie` header value.
 */
export function serializeCookie(
  name: string,
  value: string,
  options: SerializeCookieOptions = {},
): string {
  const parts: string[] = [`${name}=${value}`];

  const path = options.path ?? "/";
  if (path) {
    parts.push(`Path=${path}`);
  }
  if (options.domain) {
    parts.push(`Domain=${options.domain}`);
  }
  if (options.maxAge !== undefined) {
    parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  }
  if (options.expires) {
    parts.push(`Expires=${options.expires.toUTCString()}`);
  }
  if (options.httpOnly) {
    parts.push("HttpOnly");
  }
  if (options.secure) {
    parts.push("Secure");
  }
  if (options.sameSite) {
    parts.push(`SameSite=${options.sameSite}`);
  }

  return parts.join("; ");
}

/**
 * Build a `Set-Cookie` header value that immediately deletes a cookie in the
 * client browser (`Max-Age=0` and epoch `Expires`).
 */
export function serializeDeleteCookie(
  name: string,
  options: Pick<
    SerializeCookieOptions,
    "path" | "domain" | "httpOnly" | "secure" | "sameSite"
  > = {},
): string {
  return serializeCookie(name, "", {
    ...options,
    maxAge: 0,
    expires: new Date(0),
  });
}

/**
 * Clone a `Response` with an additional `Set-Cookie` header and optional
 * `Vary` header patching (preserving existing `Set-Cookie` and `Vary` values).
 */
export function appendResponseHeaders(
  response: Response,
  updates: {
    setCookie?: string;
    vary?: string[];
  },
): Response {
  // Preserve 101 Switching Protocols (WebSocket upgrade) responses verbatim.
  if (response.status === 101) {
    return response;
  }

  const headers = new Headers(response.headers);

  if (updates.setCookie) {
    headers.append("Set-Cookie", updates.setCookie);
  }

  if (updates.vary && updates.vary.length > 0) {
    const existing = headers.get("Vary");
    const current = existing
      ? existing.split(",").map((v) => v.trim()).filter(Boolean)
      : [];
    const lowerSet = new Set(current.map((v) => v.toLowerCase()));
    for (const v of updates.vary) {
      if (!lowerSet.has(v.toLowerCase())) {
        current.push(v);
        lowerSet.add(v.toLowerCase());
      }
    }
    headers.set("Vary", current.join(", "));
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
