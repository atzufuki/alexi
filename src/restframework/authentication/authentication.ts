/**
 * Authentication classes for Alexi REST Framework
 *
 * Provides DRF-style authentication classes for ViewSet-level user identification.
 * Authentication runs before permission checks and populates context.user.
 *
 * @module @alexi/restframework/authentication/authentication
 */

import type { UserModelClass } from "@alexi/core/auth";
import { getSecretKey, verifyJWT } from "@alexi/core/auth/jwt";
import { conf, isSettingsConfigured } from "@alexi/core/conf";
import {
  type DatabaseBackend,
  getBackend,
  isInitialized,
} from "@alexi/core/db";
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

  /**
   * Optional user model class used for live ORM account & privilege lookups
   * (`isActive`, `isAdmin`, `isStaff`, `isSuperuser`, `email`).
   *
   * Defaults to `conf.AUTH_USER_MODEL` when configured.
   */
  userModel?: UserModelClass;

  /** Attempt JWT bearer authentication for the current request. */
  async authenticate(
    context: ViewSetContext,
  ): Promise<AuthenticatedUser | null> {
    const authHeader = context.request.headers.get("Authorization");
    if (!authHeader) return null;

    const [scheme, token] = authHeader.split(" ");
    if (scheme?.toLowerCase() !== "bearer" || !token) return null;

    const existingCtx = getRequestContext(context.request);
    const defaultSecretKey = getSecretKey();
    const hasCustomSecretKey = this.secretKey !== defaultSecretKey;

    if (!hasCustomSecretKey) {
      if (existingCtx.authRejected) return null;

      // Reuse the user already verified and refreshed from the live ORM record
      // by AuthenticationMiddleware when present on RequestContext.
      if (existingCtx.user && existingCtx.authScheme !== "session") {
        if (existingCtx.user.isActive === false) return null;
        const rawId = existingCtx.user.id ?? existingCtx.user.userId;
        if (rawId == null) return null;

        const baseUser: AuthenticatedUser = {
          ...existingCtx.user,
          id: rawId,
          email: typeof existingCtx.user.email === "string"
            ? existingCtx.user.email
            : undefined,
          isAdmin: existingCtx.user.isAdmin === true,
        };

        // If middleware did not resolve a live ORM instance (or this
        // authenticator explicitly configured its own userModel), still
        // refresh live flags from the configured ORM user model.
        if (existingCtx.userInstance == null || this.userModel !== undefined) {
          return await this._refreshFromLiveUserModel(baseUser);
        }

        return baseUser;
      }

      if (existingCtx.authChecked) return null;
    } else if (
      existingCtx.authRejected &&
      existingCtx.authRejectReason !== "invalid_token"
    ) {
      return null;
    }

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

      const normalizedId = normalizeUserId(userId);

      let user: AuthenticatedUser = {
        ...payload,
        id: normalizedId,
        email: typeof payload.email === "string" ? payload.email : undefined,
        isAdmin: payload.isAdmin === true,
      };

      // When RequestContext already holds a refreshed bearer user for this
      // exact verified userId, preserve its refreshed flags and inactive check.
      if (existingCtx.user && existingCtx.authScheme !== "session") {
        const ctxRawId = existingCtx.user.id ?? existingCtx.user.userId;
        if (ctxRawId != null && String(ctxRawId) === String(normalizedId)) {
          if (existingCtx.user.isActive === false) return null;
          user = {
            ...user,
            ...existingCtx.user,
            id: ctxRawId,
            email: typeof existingCtx.user.email === "string"
              ? existingCtx.user.email
              : user.email,
            isAdmin: existingCtx.user.isAdmin === true,
          };
          if (
            existingCtx.userInstance != null && this.userModel === undefined
          ) {
            return user;
          }
        }
      }

      return await this._refreshFromLiveUserModel(user);
    } catch {
      return null;
    }
  }

  /**
   * Look up the live ORM user record when a user model is configured (via
   * `this.userModel` or `conf.AUTH_USER_MODEL`), refresh privilege flags, and
   * reject inactive or deleted accounts.
   */
  private async _refreshFromLiveUserModel(
    user: AuthenticatedUser,
  ): Promise<AuthenticatedUser | null> {
    try {
      const lookup = await lookupLiveUser(user.id, this.userModel);
      if (!lookup.checked) {
        return user;
      }
      if (lookup.instance == null) {
        return null;
      }
      const refreshed = refreshAuthUserFromInstance(user, lookup.instance);
      if (!refreshed.isActive) {
        return null;
      }
      return refreshed.user;
    } catch {
      return null;
    }
  }
}

// ============================================================================
// Live ORM User Helpers
// ============================================================================

function normalizeUserId(userId: unknown): number | string {
  if (typeof userId === "number") return userId;
  if (typeof userId === "string") {
    const trimmed = userId.trim();
    if (trimmed !== "" && !Number.isNaN(Number(trimmed))) {
      return Number(trimmed);
    }
    return userId;
  }
  return String(userId);
}

function resolveAuthUserModel(override?: UserModelClass): unknown {
  if (override !== undefined) {
    return override;
  }
  if (isSettingsConfigured()) {
    return conf.AUTH_USER_MODEL;
  }
  return undefined;
}

function resolveLiveBackend(): DatabaseBackend | undefined {
  if (isInitialized()) {
    return getBackend();
  }
  if (isSettingsConfigured()) {
    const confDefault = conf.DATABASES?.default;
    if (
      confDefault &&
      typeof confDefault === "object" &&
      "isConnected" in confDefault &&
      (confDefault as DatabaseBackend).isConnected
    ) {
      return confDefault as DatabaseBackend;
    }
  }
  return undefined;
}

function isBackendDisconnected(value: unknown): boolean {
  return (
    value != null &&
    typeof value === "object" &&
    "isConnected" in value &&
    (value as { isConnected?: unknown }).isConnected === false
  );
}

function resolveBoundBackend(objects: Record<string, unknown>): unknown {
  if ("backend" in objects && objects.backend != null) {
    return objects.backend;
  }
  if ("_backend" in objects && objects._backend != null) {
    return objects._backend;
  }
  return undefined;
}

async function lookupLiveUser(
  userId: number | string,
  userModelOverride?: UserModelClass,
): Promise<{ checked: boolean; instance: unknown }> {
  const userModel = resolveAuthUserModel(userModelOverride);
  if (
    userModel == null ||
    (typeof userModel !== "function" && typeof userModel !== "object")
  ) {
    return { checked: false, instance: null };
  }

  const objects = (userModel as { objects?: Record<string, unknown> }).objects;
  if (!objects || typeof objects !== "object") {
    return { checked: true, instance: null };
  }

  // Honor a backend explicitly bound to the manager itself (e.g. via
  // `manager.using(backend)`, `manager.setBackend(backend)`, or `_backend`)
  // even when global ORM initialization (`isInitialized()`) has not run.
  const boundBackend = resolveBoundBackend(objects);
  if (boundBackend !== undefined) {
    if (isBackendDisconnected(boundBackend)) {
      return { checked: true, instance: null };
    }
    if (
      typeof objects.filter === "function" &&
      (typeof objects.using !== "function" || objects.backend === boundBackend)
    ) {
      const instance = await (objects.filter as (
        q: Record<string, unknown>,
      ) => { first(): Promise<unknown> })({ id: userId }).first();
      return { checked: true, instance };
    }
    if (typeof objects.using === "function") {
      const qs = (objects.using as (b: DatabaseBackend) => {
        filter(q: Record<string, unknown>): { first(): Promise<unknown> };
      })(boundBackend as DatabaseBackend);
      const instance = await qs.filter({ id: userId }).first();
      return { checked: true, instance };
    }
    if (typeof objects.filter === "function") {
      const instance = await (objects.filter as (
        q: Record<string, unknown>,
      ) => { first(): Promise<unknown> })({ id: userId }).first();
      return { checked: true, instance };
    }
    return { checked: true, instance: null };
  }

  const resolvedBackend = resolveLiveBackend();

  if (resolvedBackend && typeof objects.using === "function") {
    const qs = (objects.using as (b: DatabaseBackend) => {
      filter(q: Record<string, unknown>): { first(): Promise<unknown> };
    })(resolvedBackend);
    const instance = await qs.filter({ id: userId }).first();
    return { checked: true, instance };
  }

  if (
    typeof objects.filter === "function" &&
    (typeof objects.using !== "function" || isInitialized())
  ) {
    const instance = await (objects.filter as (
      q: Record<string, unknown>,
    ) => { first(): Promise<unknown> })({ id: userId }).first();
    return { checked: true, instance };
  }

  // A userModel is explicitly configured (via `this.userModel` or
  // `conf.AUTH_USER_MODEL`), so never silently skip live verification and trust
  // stale JWT claims when no connected backend is available.
  return { checked: true, instance: null };
}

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
