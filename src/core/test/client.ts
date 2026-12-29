/**
 * Django-style `TestClient` and `TestResponse` for `@alexi/core/test`.
 *
 * Wraps an Alexi {@link Application} (or settings object) so tests can invoke
 * the full middleware + routing + view stack directly in-process with:
 * - Ergonomic HTTP methods (`get`, `post`, `put`, `patch`, `delete`, `head`, `options`)
 * - JSON, form-urlencoded, multipart/form-data, raw bodies, and query params
 * - Persistent cookie jar across requests
 * - Automatic CSRF cookie + header management (with opt-in `enforceCsrfChecks`)
 * - Redirect following (`follow: true`) with `response.redirectChain`
 * - Auth helpers: `forceLogin(user)`, `forceAuthenticate(token)`, `logout()`
 *
 * 100% pure TypeScript — zero FFI/npm deps, zero top-level `await`.
 *
 * @module @alexi/core/test/client
 */

import { Application } from "../application.ts";
import type { Handler } from "../application.ts";
import type { AuthenticatedUser } from "../auth/decorators.ts";
import { getSecretKey, signJWT } from "../auth/jwt.ts";
import { AuthenticationMiddleware } from "../auth/middleware.ts";
import { conf, isSettingsConfigured } from "../conf.ts";
import { setRequestContext } from "../context.ts";
import { ImproperlyConfigured } from "../exceptions/mod.ts";
import { getHttpApplication } from "../get_application.ts";
import type { GetApplicationSettings } from "../get_application.ts";
import {
  CSRF_COOKIE_NAME,
  CSRF_FIELD_NAME,
  CSRF_HEADER_NAME,
  generateCsrfToken,
} from "../middleware/csrf.ts";
import {
  computeSessionAuthHash,
  DEFAULT_SESSION_COOKIE_NAME,
  resolveSessionStore,
  Session,
  SESSION_AUTH_USER_ADMIN_KEY,
  SESSION_AUTH_USER_EMAIL_KEY,
  SESSION_AUTH_USER_HASH_KEY,
  SESSION_AUTH_USER_ID_KEY,
  SessionMiddleware,
} from "../sessions/mod.ts";
import type {
  SessionAuthModelLike,
  SessionLoginUser,
  SessionStore,
} from "../sessions/mod.ts";
import { cacheResponseText } from "./assertions.ts";
import type { RedirectStep } from "./assertions.ts";
import { CookieJar } from "./cookies.ts";

// =============================================================================
// Constants
// =============================================================================

const DEFAULT_BASE_URL = "http://testserver";
const DEFAULT_MAX_REDIRECTS = 10;
const SAFE_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
  "TRACE",
]);
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301,
  302,
  303,
  307,
  308,
]);
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

const CLIENT_OPTION_KEYS: ReadonlySet<string> = new Set([
  "baseUrl",
  "headers",
  "enforceCsrfChecks",
  "csrfCookieName",
  "csrfHeaderName",
  "csrfFieldName",
  "maxRedirects",
]);

// =============================================================================
// Types
// =============================================================================

/**
 * Target wrapped by {@link TestClient}:
 * - An existing {@link Application} instance
 * - Any handler object `{ handler: (request: Request) => Promise<Response> | Response }`
 * - A {@link GetApplicationSettings} object (lazily initialized via `getHttpApplication(settings)`)
 */
export type TestClientTarget =
  | Application
  | { handler: Handler }
  | GetApplicationSettings;

/**
 * Configuration options for {@link TestClient}.
 */
export interface TestClientOptions {
  /**
   * Base URL used to resolve relative paths such as `"/posts/"`.
   * @default "http://testserver"
   */
  baseUrl?: string;

  /**
   * Default HTTP headers sent on every request made by this client.
   * Per-request headers override defaults of the same name.
   */
  headers?: HeadersInit;

  /**
   * When `false` (default, matching Django's `Client(enforce_csrf_checks=False)`),
   * the client automatically maintains a CSRF cookie and attaches the matching
   * `X-CSRFToken` header on unsafe methods (`POST`, `PUT`, `PATCH`, `DELETE`)
   * unless the caller explicitly sets a CSRF header or form field.
   *
   * When `true`, automatic CSRF injection is disabled so tests can strictly
   * verify CSRF rejection (`403 Forbidden`) and manual token submission.
   *
   * @default false
   */
  enforceCsrfChecks?: boolean;

  /**
   * CSRF cookie name managed by the client.
   * @default "csrftoken"
   */
  csrfCookieName?: string;

  /**
   * CSRF HTTP header name injected by the client when `enforceCsrfChecks` is `false`.
   * @default "X-CSRFToken"
   */
  csrfHeaderName?: string;

  /**
   * CSRF form field name inspected before auto-injecting the CSRF header.
   * @default "csrfmiddlewaretoken"
   */
  csrfFieldName?: string;

  /**
   * Maximum number of redirects followed when `follow: true`.
   * @default 10
   */
  maxRedirects?: number;
}

/**
 * Query parameter value types accepted in {@link TestRequestOptions.params}.
 */
export type QueryParamValue =
  | string
  | number
  | boolean
  | Array<string | number | boolean>
  | undefined;

/**
 * Form field value types accepted in {@link TestRequestOptions.form}.
 */
export type FormFieldValue =
  | string
  | number
  | boolean
  | Array<string | number | boolean>
  | undefined;

/**
 * Multipart field value types accepted in {@link TestRequestOptions.multipart}.
 */
export type MultipartFieldValue =
  | string
  | number
  | boolean
  | Blob
  | File
  | Array<string | number | boolean | Blob | File>
  | undefined;

/**
 * Per-request options accepted by {@link TestClient} HTTP methods (`get`,
 * `post`, `put`, `patch`, `delete`, `head`, `options`, and `request`).
 */
export interface TestRequestOptions {
  /**
   * Query string parameters appended to the request URL.
   * Preserves any query parameters already present in `path`.
   */
  params?: URLSearchParams | Record<string, QueryParamValue>;

  /**
   * Extra HTTP headers for this request (merged on top of client default headers).
   */
  headers?: HeadersInit;

  /**
   * JSON payload. Serialized with `JSON.stringify()` and sets
   * `Content-Type: application/json` unless already specified in `headers`.
   */
  json?: unknown;

  /**
   * URL-encoded form payload (`application/x-www-form-urlencoded`).
   */
  form?: URLSearchParams | Record<string, FormFieldValue>;

  /**
   * Multipart form payload (`multipart/form-data`), supporting `File` and
   * `Blob` uploads alongside text fields.
   */
  multipart?: FormData | Record<string, MultipartFieldValue>;

  /**
   * Django-style polymorphic payload shorthand:
   * - `FormData` → `multipart/form-data`
   * - `URLSearchParams` → `application/x-www-form-urlencoded`
   * - Plain object → JSON if `contentType` contains `"application/json"`,
   *   `multipart/form-data` if any value is a `Blob`/`File`, otherwise
   *   `application/x-www-form-urlencoded`
   * - String / binary (`BodyInit`) → sent directly
   */
  data?: BodyInit | Record<string, unknown> | null;

  /**
   * Raw Fetch `BodyInit` payload.
   */
  body?: BodyInit | null;

  /**
   * Explicit `Content-Type` header shorthand.
   */
  contentType?: string;

  /**
   * When `true`, automatically follows `301`, `302`, `303`, `307`, and `308`
   * redirects and records each hop in `response.redirectChain`.
   *
   * @default false
   */
  follow?: boolean;

  /**
   * Maximum number of redirects to follow for this request.
   * Overrides {@link TestClientOptions.maxRedirects}.
   */
  maxRedirects?: number;
}

/**
 * User accepted by {@link TestClient.forceLogin} — either a plain
 * {@link AuthenticatedUser} object or an ORM `AbstractUser` / `Model` instance.
 */
export type ForceLoginUser = SessionLoginUser;

/**
 * Options for {@link TestClient.forceLogin}.
 */
export interface ForceLoginOptions {
  /**
   * Explicit {@link SessionStore} to persist the forced session into.
   * When omitted, {@link TestClient} automatically inspects the wrapped
   * {@link Application}'s {@link SessionMiddleware} instance or falls back to
   * `resolveSessionStore()`.
   */
  sessionStore?: SessionStore;

  /**
   * Explicit session cookie name override.
   * Defaults to the wrapped `SessionMiddleware`'s cookie name,
   * `conf.SESSION_COOKIE_NAME`, or `"sessionid"`.
   */
  sessionCookieName?: string;

  /**
   * Authentication mechanism used by `forceLogin()`:
   * - `"auto"` (default): uses a real session cookie if the app has
   *   `SessionMiddleware` (or `sessionStore` was passed); otherwise issues a
   *   valid access JWT + populates `RequestContext.user` / `request.user`.
   * - `"session"`: forces session cookie creation via `SessionStore`.
   * - `"jwt"`: forces JWT `Authorization: Bearer` header + `RequestContext`.
   * - `"both"`: creates both a session cookie and a JWT `Authorization: Bearer`
   *   header.
   *
   * @default "auto"
   */
  mode?: "auto" | "session" | "jwt" | "both";
}

// =============================================================================
// TestResponse
// =============================================================================

/**
 * Enhanced `Response` subclass returned by {@link TestClient}.
 *
 * Fully compatible with standard Web Fetch `Response` (`status`, `headers`,
 * `ok`, `await response.text()`, `await response.json()`, etc.) while adding:
 * - `redirectChain`: array of `[url, statusCode]` hops when `follow: true`
 * - `requestUrl`: final resolved request URL
 * - `cookies`: cookies set by the server on this response
 * - `content`: buffered response bytes (`Uint8Array`)
 * - Reusable body caching so assertion helpers (`assertContains`,
 *   `assertNotContains`) never collide with `response.text()` / `response.json()`
 */
export class TestResponse extends Response {
  /** Sequence of `[url, statusCode]` redirects followed when `follow: true`. */
  readonly redirectChain: readonly RedirectStep[];

  /** Final resolved URL requested (after any redirects). */
  readonly requestUrl: string;

  /** Base URL of the {@link TestClient} that produced this response. */
  readonly baseUrl: string;

  /** Cookies set by the server on the final response (`Set-Cookie` headers). */
  readonly cookies: Readonly<Record<string, string>>;

  /** Raw buffered response bytes. */
  readonly content: Uint8Array;

  /** Reference to the {@link TestClient} that issued the request. */
  readonly client: TestClient;

  /** Create a buffered {@link TestResponse} from an executed test request. */
  constructor(
    bytes: Uint8Array,
    init: {
      status: number;
      statusText: string;
      headers: Headers;
      redirectChain: RedirectStep[];
      requestUrl: string;
      baseUrl: string;
      cookies: Record<string, string>;
      client: TestClient;
      nullBody: boolean;
    },
  ) {
    const bodyInit = init.nullBody ? null : new Uint8Array(bytes);
    super(bodyInit, {
      status: init.status,
      statusText: init.statusText,
      headers: init.headers,
    });

    this.redirectChain = Object.freeze([...init.redirectChain]);
    this.requestUrl = init.requestUrl;
    this.baseUrl = init.baseUrl;
    this.cookies = Object.freeze({ ...init.cookies });
    this.content = bytes;
    this.client = init.client;

    const decodedText = new TextDecoder().decode(bytes);
    cacheResponseText(this, decodedText);
  }
}

// =============================================================================
// Internal Helpers
// =============================================================================

function _isHandlerTarget(
  value: unknown,
): value is Application | { handler: Handler } {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { handler?: unknown }).handler === "function"
  );
}

function _isOptionsObject(value: unknown): value is TestClientOptions {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((k) => CLIENT_OPTION_KEYS.has(k));
}

function _isModelLike(user: ForceLoginUser): user is SessionAuthModelLike {
  return (
    user !== null &&
    typeof user === "object" &&
    "id" in user &&
    user.id !== null &&
    typeof user.id === "object" &&
    typeof (user.id as { get?: unknown }).get === "function"
  );
}

function _extractUserInfo(user: ForceLoginUser): {
  authUser: AuthenticatedUser;
  passwordHash?: string;
  modelInstance?: unknown;
} {
  if (_isModelLike(user)) {
    const id = user.id.get();
    if (id === null || id === undefined) {
      throw new ImproperlyConfigured(
        "Cannot forceLogin an unsaved user model without a primary key (id).",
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
      modelInstance: user,
    };
  }

  if (user.id === null || user.id === undefined) {
    throw new ImproperlyConfigured(
      "Cannot forceLogin a user object without an id.",
    );
  }

  return {
    authUser: {
      ...user,
      id: user.id,
      ...(user.email !== undefined ? { email: user.email } : {}),
      isAdmin: user.isAdmin === true,
    },
  };
}

function _isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function _containsBlob(obj: Record<string, unknown>): boolean {
  for (const val of Object.values(obj)) {
    if (val instanceof Blob) return true;
    if (Array.isArray(val) && val.some((item) => item instanceof Blob)) {
      return true;
    }
  }
  return false;
}

function _appendQueryParams(
  url: URL,
  params: URLSearchParams | Record<string, QueryParamValue>,
): void {
  if (params instanceof URLSearchParams) {
    for (const [key, value] of params.entries()) {
      url.searchParams.append(key, value);
    }
    return;
  }

  for (const [key, raw] of Object.entries(params)) {
    if (raw === undefined) continue;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        url.searchParams.append(key, String(item));
      }
    } else {
      url.searchParams.append(key, String(raw));
    }
  }
}

function _buildFormUrlEncoded(
  form: URLSearchParams | Record<string, FormFieldValue>,
): URLSearchParams {
  if (form instanceof URLSearchParams) {
    return new URLSearchParams(form);
  }
  const params = new URLSearchParams();
  for (const [key, raw] of Object.entries(form)) {
    if (raw === undefined) continue;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        params.append(key, String(item));
      }
    } else {
      params.append(key, String(raw));
    }
  }
  return params;
}

function _buildFormData(
  multipart: FormData | Record<string, MultipartFieldValue>,
): FormData {
  if (multipart instanceof FormData) {
    return multipart;
  }
  const fd = new FormData();
  for (const [key, raw] of Object.entries(multipart)) {
    if (raw === undefined) continue;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item instanceof Blob) {
          fd.append(key, item);
        } else {
          fd.append(key, String(item));
        }
      }
    } else if (raw instanceof Blob) {
      fd.append(key, raw);
    } else {
      fd.append(key, String(raw));
    }
  }
  return fd;
}

interface PreparedBody {
  body: BodyInit | null;
  defaultContentType?: string;
  hasCsrfField: boolean;
}

function _prepareBody(
  options: TestRequestOptions,
  csrfFieldName: string,
): PreparedBody {
  if (options.json !== undefined) {
    return {
      body: JSON.stringify(options.json),
      defaultContentType: "application/json",
      hasCsrfField: false,
    };
  }

  if (options.form !== undefined) {
    const params = _buildFormUrlEncoded(options.form);
    return {
      body: params.toString(),
      defaultContentType: "application/x-www-form-urlencoded",
      hasCsrfField: params.has(csrfFieldName),
    };
  }

  if (options.multipart !== undefined) {
    const fd = _buildFormData(options.multipart);
    return {
      body: fd,
      // Do NOT set default Content-Type for FormData so Request generates the
      // multipart boundary header automatically.
      hasCsrfField: fd.has(csrfFieldName),
    };
  }

  if (options.data !== undefined && options.data !== null) {
    const data = options.data;
    if (data instanceof FormData) {
      return {
        body: data,
        hasCsrfField: data.has(csrfFieldName),
      };
    }
    if (data instanceof URLSearchParams) {
      return {
        body: data.toString(),
        defaultContentType: "application/x-www-form-urlencoded",
        hasCsrfField: data.has(csrfFieldName),
      };
    }
    if (_isPlainObject(data)) {
      const explicitCt = (options.contentType ?? "").toLowerCase();
      if (explicitCt.includes("application/json")) {
        return {
          body: JSON.stringify(data),
          defaultContentType: "application/json",
          hasCsrfField: false,
        };
      }
      if (_containsBlob(data)) {
        const fd = _buildFormData(data as Record<string, MultipartFieldValue>);
        return {
          body: fd,
          hasCsrfField: fd.has(csrfFieldName),
        };
      }
      const params = _buildFormUrlEncoded(
        data as Record<string, FormFieldValue>,
      );
      return {
        body: params.toString(),
        defaultContentType: "application/x-www-form-urlencoded",
        hasCsrfField: params.has(csrfFieldName),
      };
    }
    return {
      body: data as BodyInit,
      hasCsrfField: false,
    };
  }

  if (options.body !== undefined && options.body !== null) {
    const body = options.body;
    if (body instanceof FormData) {
      return { body, hasCsrfField: body.has(csrfFieldName) };
    }
    if (body instanceof URLSearchParams) {
      return {
        body: body.toString(),
        defaultContentType: "application/x-www-form-urlencoded",
        hasCsrfField: body.has(csrfFieldName),
      };
    }
    return { body, hasCsrfField: false };
  }

  return { body: null, hasCsrfField: false };
}

function _formatRedirectLocation(nextUrl: URL, baseUrl: URL): string {
  if (nextUrl.origin === baseUrl.origin) {
    return `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`;
  }
  return nextUrl.href;
}

// =============================================================================
// TestClient
// =============================================================================

/**
 * Django-style HTTP test client for Alexi applications.
 *
 * Wraps an {@link Application} instance or a {@link GetApplicationSettings}
 * object and executes requests directly against the application's handler
 * without binding a TCP socket.
 *
 * @example Testing an Application instance
 * ```ts
 * import { Application } from "@alexi/core";
 * import { path } from "@alexi/core/urls";
 * import { TestClient, assertContains, assertStatus } from "@alexi/core/test";
 *
 * const app = new Application({
 *   urls: [path("hello/", () => new Response("Hello, Alexi!"))],
 * });
 *
 * const client = new TestClient(app);
 * const res = await client.get("/hello/");
 * assertStatus(res, 200);
 * await assertContains(res, "Hello, Alexi!");
 * ```
 */
export class TestClient {
  /** Persistent cookie jar shared across requests made by this client. */
  readonly cookies: CookieJar = new CookieJar();

  private readonly _baseUrl: URL;
  private readonly _defaultHeaders: Headers;
  private readonly _enforceCsrfChecks: boolean;
  private readonly _csrfCookieName: string;
  private readonly _csrfHeaderName: string;
  private readonly _csrfFieldName: string;
  private readonly _maxRedirects: number;

  private _resolvedTarget: Application | { handler: Handler } | null = null;
  private _targetPromise: Promise<Application | { handler: Handler }> | null =
    null;
  private _settingsTarget: GetApplicationSettings | undefined;

  private _authHeader: string | null = null;
  private _forcedUser: {
    authUser: AuthenticatedUser;
    modelInstance?: unknown;
    sessionBacked: boolean;
    sessionCookieName?: string;
  } | null = null;
  private _activeSession: {
    store: SessionStore;
    sessionKey: string;
    cookieName: string;
  } | null = null;

  /**
   * Create a new {@link TestClient}.
   *
   * - `new TestClient(app, options?)` — wraps an {@link Application} (or `{ handler }`).
   * - `new TestClient(settings, options?)` — lazily builds an `Application` via
   *   `getHttpApplication(settings)`.
   * - `new TestClient(options?)` — lazily builds an `Application` via
   *   `getHttpApplication()` from active `@alexi/core/conf` settings.
   */
  constructor(
    target?: TestClientTarget | TestClientOptions,
    options?: TestClientOptions,
  ) {
    let resolvedOptions: TestClientOptions;

    if (options === undefined && _isOptionsObject(target)) {
      resolvedOptions = target;
      this._settingsTarget = undefined;
    } else if (_isHandlerTarget(target)) {
      this._resolvedTarget = target;
      resolvedOptions = options ?? {};
    } else {
      this._settingsTarget = target as GetApplicationSettings | undefined;
      resolvedOptions = options ?? {};
    }

    this._baseUrl = new URL(resolvedOptions.baseUrl ?? DEFAULT_BASE_URL);
    this._defaultHeaders = new Headers(resolvedOptions.headers);
    this._enforceCsrfChecks = resolvedOptions.enforceCsrfChecks ?? false;
    this._csrfCookieName = resolvedOptions.csrfCookieName ?? CSRF_COOKIE_NAME;
    this._csrfHeaderName = resolvedOptions.csrfHeaderName ?? CSRF_HEADER_NAME;
    this._csrfFieldName = resolvedOptions.csrfFieldName ?? CSRF_FIELD_NAME;
    this._maxRedirects = resolvedOptions.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  }

  /**
   * Base URL used to resolve relative paths.
   */
  get baseUrl(): string {
    return this._baseUrl.origin;
  }

  /**
   * Whether strict CSRF enforcement is enabled on this client.
   */
  get enforceCsrfChecks(): boolean {
    return this._enforceCsrfChecks;
  }

  /**
   * Resolve (and cache) the underlying {@link Application} or handler target.
   */
  async getApplication(): Promise<Application | { handler: Handler }> {
    if (this._resolvedTarget) {
      return this._resolvedTarget;
    }
    if (!this._targetPromise) {
      this._targetPromise = getHttpApplication(this._settingsTarget).then(
        (app) => {
          this._resolvedTarget = app;
          return app;
        },
      );
    }
    return await this._targetPromise;
  }

  // ===========================================================================
  // Authentication Helpers
  // ===========================================================================

  /**
   * Simulate logging in as `user` without going through a login endpoint.
   *
   * Mirrors Django's `Client.force_login(user)`:
   * - When the wrapped {@link Application} includes {@link SessionMiddleware}
   *   (or `options.sessionStore` / `mode: "session"` is specified), creates a
   *   real persisted {@link Session} in the active store and saves the session
   *   cookie in `this.cookies`.
   * - For JWT / decorator / stateless apps without `SessionMiddleware` (or when
   *   `mode: "jwt"` / `"both"`), issues a signed access JWT attached via
   *   `Authorization: Bearer <token>` and populates `RequestContext.user` and
   *   `request.user`.
   *
   * Accepts both plain {@link AuthenticatedUser} objects and ORM
   * `AbstractUser` / `Model` instances.
   *
   * @param user - User object or ORM model instance to log in as.
   * @param options - Optional session store, cookie name, or mode overrides.
   */
  async forceLogin(
    user: ForceLoginUser,
    options: ForceLoginOptions = {},
  ): Promise<void> {
    const { authUser, passwordHash, modelInstance } = _extractUserInfo(user);
    const target = await this.getApplication();

    const sessionMw = target instanceof Application
      ? target.middlewareInstances.find(
        (mw): mw is SessionMiddleware => mw instanceof SessionMiddleware,
      )
      : undefined;

    const mode = options.mode ?? "auto";
    const useSession = mode === "session" ||
      mode === "both" ||
      (mode === "auto" &&
        (options.sessionStore !== undefined || sessionMw !== undefined));
    const useJwt = mode === "jwt" ||
      mode === "both" ||
      (mode === "auto" && !useSession);

    // Clear previous auth state before establishing the new identity
    this._authHeader = null;
    this._forcedUser = null;
    if (this._activeSession) {
      await this._activeSession.store.delete(this._activeSession.sessionKey);
      this.cookies.delete(this._activeSession.cookieName);
      this._activeSession = null;
    }

    let sessionCookieName: string | undefined;

    if (useSession) {
      const store = options.sessionStore ??
        sessionMw?.getStore() ??
        resolveSessionStore();
      sessionCookieName = options.sessionCookieName ??
        sessionMw?.getCookieName() ??
        (isSettingsConfigured() &&
            typeof conf.SESSION_COOKIE_NAME === "string"
          ? conf.SESSION_COOKIE_NAME
          : DEFAULT_SESSION_COOKIE_NAME);

      const session = new Session({ store });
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

      const cookieValue = await session.save();
      this.cookies.set(sessionCookieName, cookieValue, { path: "/" });
      this._activeSession = {
        store,
        sessionKey: session.sessionKey ?? cookieValue,
        cookieName: sessionCookieName,
      };
    }

    const hasAuthMiddleware = target instanceof Application &&
      target.middlewareInstances.some(
        (mw) => mw instanceof AuthenticationMiddleware,
      );

    if (useJwt) {
      const secretKey = getSecretKey();
      const explicitlyRequestedJwt = mode === "jwt" || mode === "both" ||
        hasAuthMiddleware;
      if (secretKey || explicitlyRequestedJwt) {
        const now = Math.floor(Date.now() / 1000);
        const { id, email, isAdmin, ...extra } = authUser;
        const jwtPayload: Record<string, unknown> = {
          ...extra,
          userId: id,
          ...(email !== undefined ? { email } : {}),
          isAdmin: isAdmin === true,
          tokenType: "access",
          iat: now,
          exp: now + 3600,
        };
        const token = await signJWT(jwtPayload, secretKey);
        this._authHeader = `Bearer ${token}`;
      }
    }

    // Populate RequestContext directly when AuthenticationMiddleware is not
    // handling it (or in non-session mode so modelInstance is also preserved).
    if (!useSession || !hasAuthMiddleware) {
      this._forcedUser = {
        authUser,
        modelInstance,
        sessionBacked: useSession,
        sessionCookieName,
      };
    }
  }

  /**
   * Attach an `Authorization` credential header to all subsequent requests
   * made by this client (e.g. a JWT bearer token or API key).
   *
   * - If `token` is `null` or `""`, clears the forced `Authorization` header.
   * - If `scheme` is provided (e.g. `"Token"`), sends `Authorization: ${scheme} ${token}`.
   * - Otherwise, if `token` already includes a scheme prefix (e.g. `"Bearer eyJ..."`
   *   or `"Basic ..."`), uses `token` as-is; otherwise prefixes with `"Bearer "`.
   *
   * @param token - Token string (or `null` to clear authentication).
   * @param scheme - Optional authorization scheme prefix (defaults to `"Bearer"`).
   */
  forceAuthenticate(token: string | null, scheme?: string): void {
    this._forcedUser = null;

    if (!token) {
      this._authHeader = null;
      return;
    }

    if (scheme) {
      this._authHeader = `${scheme} ${token}`;
    } else if (/^[A-Za-z][A-Za-z0-9+.-]*\s+\S+/.test(token)) {
      this._authHeader = token;
    } else {
      this._authHeader = `Bearer ${token}`;
    }
  }

  /**
   * Log out the current client, clearing forced authentication credentials,
   * deleting any active forced session from its store, and resetting the cookie
   * jar.
   *
   * Mirrors Django's `Client.logout()`.
   */
  async logout(): Promise<void> {
    this._forcedUser = null;
    this._authHeader = null;
    const activeSession = this._activeSession;
    this._activeSession = null;
    this.cookies.clear();

    if (activeSession) {
      await activeSession.store.delete(activeSession.sessionKey);
    }
  }

  // ===========================================================================
  // HTTP Convenience Methods
  // ===========================================================================

  /** Send an HTTP `GET` request. */
  get(path: string, options: TestRequestOptions = {}): Promise<TestResponse> {
    return this.request("GET", path, options);
  }

  /** Send an HTTP `POST` request. */
  post(path: string, options: TestRequestOptions = {}): Promise<TestResponse> {
    return this.request("POST", path, options);
  }

  /** Send an HTTP `PUT` request. */
  put(path: string, options: TestRequestOptions = {}): Promise<TestResponse> {
    return this.request("PUT", path, options);
  }

  /** Send an HTTP `PATCH` request. */
  patch(path: string, options: TestRequestOptions = {}): Promise<TestResponse> {
    return this.request("PATCH", path, options);
  }

  /** Send an HTTP `DELETE` request. */
  delete(
    path: string,
    options: TestRequestOptions = {},
  ): Promise<TestResponse> {
    return this.request("DELETE", path, options);
  }

  /** Send an HTTP `HEAD` request. */
  head(path: string, options: TestRequestOptions = {}): Promise<TestResponse> {
    return this.request("HEAD", path, options);
  }

  /** Send an HTTP `OPTIONS` request. */
  options(
    path: string,
    options: TestRequestOptions = {},
  ): Promise<TestResponse> {
    return this.request("OPTIONS", path, options);
  }

  // ===========================================================================
  // Core Request Execution
  // ===========================================================================

  /**
   * Execute an HTTP request against the wrapped application.
   *
   * Handles URL resolution, query parameter merging, body serialization,
   * persistent cookies, automatic CSRF token management (unless
   * `enforceCsrfChecks` is `true`), forced authentication, and optional
   * redirect following (`follow: true`).
   */
  async request(
    method: string,
    path: string,
    options: TestRequestOptions = {},
  ): Promise<TestResponse> {
    const target = await this.getApplication();
    const upperMethod = method.toUpperCase();

    const url = new URL(path, this._baseUrl);
    if (options.params) {
      _appendQueryParams(url, options.params);
    }

    const prepared = _prepareBody(options, this._csrfFieldName);

    const follow = options.follow === true;
    const maxRedirects = options.maxRedirects ?? this._maxRedirects;
    const redirectChain: RedirectStep[] = [];

    let currentMethod = upperMethod;
    let currentUrl = url;
    let currentBody: BodyInit | null = prepared.body;
    let currentDefaultCt: string | undefined = prepared.defaultContentType;
    let currentHasCsrfField = prepared.hasCsrfField;
    let currentExplicitCt = options.contentType;
    let currentExtraHeaders: HeadersInit | undefined = options.headers;

    while (true) {
      const headers = this._buildHeaders({
        method: currentMethod,
        url: currentUrl,
        extraHeaders: currentExtraHeaders,
        defaultContentType: currentDefaultCt,
        explicitContentType: currentExplicitCt,
        hasCsrfField: currentHasCsrfField,
      });

      const canHaveBody = currentMethod !== "GET" && currentMethod !== "HEAD";
      const reqInit: RequestInit = {
        method: currentMethod,
        headers,
      };
      if (canHaveBody && currentBody !== null) {
        reqInit.body = currentBody;
      }

      const req = new Request(currentUrl.href, reqInit);

      // Attach forced user context when applicable
      this._applyForcedUserContext(req);

      const rawResponse = await target.handler(req);
      const responseCookies = this.cookies.updateFromResponse(rawResponse);

      if (
        follow &&
        REDIRECT_STATUSES.has(rawResponse.status) &&
        rawResponse.headers.has("Location")
      ) {
        // Cancel unconsumed body on intermediate redirect responses to avoid
        // leaked stream resources in Deno tests.
        if (rawResponse.body) {
          try {
            await rawResponse.body.cancel();
          } catch {
            // ignore already-closed body
          }
        }

        if (redirectChain.length >= maxRedirects) {
          throw new Error(
            `Too many redirects (exceeded maxRedirects=${maxRedirects}) while requesting "${path}".`,
          );
        }

        const location = rawResponse.headers.get("Location")!;
        const nextUrl = new URL(location, currentUrl);
        redirectChain.push([
          _formatRedirectLocation(nextUrl, this._baseUrl),
          rawResponse.status,
        ]);

        // RFC 9110 redirect method/body rules:
        // - 303 always becomes GET (HEAD stays HEAD) and drops body
        // - 301/302 convert POST to GET and drop body
        // - 307/308 preserve method and body
        const shouldSwitchToGet =
          (rawResponse.status === 303 && currentMethod !== "HEAD") ||
          ((rawResponse.status === 301 || rawResponse.status === 302) &&
            currentMethod === "POST");

        if (shouldSwitchToGet) {
          currentMethod = "GET";
          currentBody = null;
          currentDefaultCt = undefined;
          currentExplicitCt = undefined;
          currentHasCsrfField = false;
          // Strip body-specific headers on the follow-up GET
          if (currentExtraHeaders) {
            const stripped = new Headers(currentExtraHeaders);
            stripped.delete("content-type");
            stripped.delete("content-length");
            currentExtraHeaders = stripped;
          }
        }

        currentUrl = nextUrl;
        continue;
      }

      const isNullBody = NULL_BODY_STATUSES.has(rawResponse.status) ||
        currentMethod === "HEAD";

      let bytes: Uint8Array;
      if (isNullBody) {
        if (rawResponse.body) {
          try {
            await rawResponse.body.cancel();
          } catch {
            // ignore
          }
        }
        bytes = new Uint8Array(0);
      } else {
        bytes = new Uint8Array(await rawResponse.arrayBuffer());
      }

      return new TestResponse(bytes, {
        status: rawResponse.status,
        statusText: rawResponse.statusText,
        headers: new Headers(rawResponse.headers),
        redirectChain,
        requestUrl: currentUrl.href,
        baseUrl: this._baseUrl.origin,
        cookies: responseCookies,
        client: this,
        nullBody: isNullBody,
      });
    }
  }

  // ===========================================================================
  // Internal Helpers
  // ===========================================================================

  /** Build final request headers including auth, CSRF, and Cookie headers. */
  private _buildHeaders(params: {
    method: string;
    url: URL;
    extraHeaders?: HeadersInit;
    defaultContentType?: string;
    explicitContentType?: string;
    hasCsrfField: boolean;
  }): Headers {
    const headers = new Headers(this._defaultHeaders);

    // Apply forced Authorization header if caller didn't override it
    if (this._authHeader && !headers.has("Authorization")) {
      headers.set("Authorization", this._authHeader);
    }

    let explicitCookieHeader: string | null = headers.get("Cookie");

    if (params.extraHeaders) {
      const extra = new Headers(params.extraHeaders);
      for (const [key, value] of extra.entries()) {
        if (key.toLowerCase() === "cookie") {
          explicitCookieHeader = explicitCookieHeader
            ? `${explicitCookieHeader}; ${value}`
            : value;
        } else {
          headers.set(key, value);
        }
      }
    }

    if (params.explicitContentType) {
      headers.set("Content-Type", params.explicitContentType);
    } else if (params.defaultContentType && !headers.has("Content-Type")) {
      headers.set("Content-Type", params.defaultContentType);
    }

    // Automatic CSRF cookie + header management when enforceCsrfChecks is false
    if (!this._enforceCsrfChecks && !SAFE_METHODS.has(params.method)) {
      let csrfToken = this.cookies.get(this._csrfCookieName);
      if (!csrfToken) {
        csrfToken = generateCsrfToken();
        this.cookies.set(this._csrfCookieName, csrfToken, { path: "/" });
      }
      if (!headers.has(this._csrfHeaderName) && !params.hasCsrfField) {
        headers.set(this._csrfHeaderName, csrfToken);
      }
    }

    // Build combined Cookie header from CookieJar + any explicit request cookies
    const cookieHeader = this.cookies.buildCookieHeader(
      params.url,
      explicitCookieHeader,
    );
    if (cookieHeader) {
      headers.set("Cookie", cookieHeader);
    } else {
      headers.delete("Cookie");
    }

    return headers;
  }

  /** Attach forced user context to the outgoing Request when configured. */
  private _applyForcedUserContext(request: Request): void {
    const forced = this._forcedUser;
    if (!forced) return;

    // If the forced login was session-backed and a view subsequently logged
    // out (deleting the session cookie), stop injecting the forced user.
    if (
      forced.sessionBacked &&
      forced.sessionCookieName &&
      !this.cookies.has(forced.sessionCookieName)
    ) {
      this._forcedUser = null;
      return;
    }

    setRequestContext(request, {
      user: forced.authUser,
      ...(forced.modelInstance !== undefined
        ? { userInstance: forced.modelInstance }
        : {}),
    });
    (request as unknown as Record<string, unknown>)["user"] =
      forced.modelInstance ?? forced.authUser;
  }
}
