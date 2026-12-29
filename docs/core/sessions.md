# Sessions (`@alexi/core/sessions`)

Alexi provides a Django-aligned session framework (`django.contrib.sessions`
equivalent) for SSR/MPA, HTMX, and cookie-authenticated APIs. It is 100% pure
TypeScript with zero FFI/npm dependencies and works across Deno, Deno Deploy,
and Service Workers.

## Quick Start

Add `SessionMiddleware` to `MIDDLEWARE` in `project/settings.ts`:

```ts
// project/settings.ts
import { SessionMiddleware, SessionsConfig } from "@alexi/core/sessions";
import { AuthenticationMiddleware } from "@alexi/core/auth";

export const SECRET_KEY = Deno.env.get("SECRET_KEY") ?? "change-me-in-prod";

export const INSTALLED_APPS = [
  SessionsConfig,
  // ...
];

export const SESSION_ENGINE = "signed_cookie"; // or "denokv" | "database" | "memory" | SessionStore instance
export const SESSION_COOKIE_SECURE = true;
export const SESSION_COOKIE_SAMESITE = "Lax";

export const MIDDLEWARE = [
  SessionMiddleware,
  AuthenticationMiddleware,
];
```

Access the session inside any view via `getSession(request)`:

```ts
import { getSession } from "@alexi/core/sessions";

export async function counterView(request: Request): Promise<Response> {
  const session = getSession(request)!;
  const views = (session.get<number>("views") ?? 0) + 1;
  session.set("views", views);
  return Response.json({ views });
}
```

## Session Backends (`SessionStore`)

All backends implement the `SessionStore` interface (`load`, `save`, `delete`,
`exists`, optional `clearExpired`):

| Backend                      | Key (`SESSION_ENGINE`)      | Storage                                                    | Best For                                |
| ---------------------------- | --------------------------- | ---------------------------------------------------------- | --------------------------------------- |
| `SignedCookieSessionBackend` | `"signed_cookie"` (default) | HMAC-SHA256 signed HTTP cookie (Web Crypto + `SECRET_KEY`) | Stateless edge / Deno Deploy apps       |
| `DenoKVSessionBackend`       | `"denokv"`                  | Deno built-in KV (`Deno.openKv`, automatic `expireIn`)     | Deno / Deno Deploy server-side sessions |
| `DatabaseSessionBackend`     | `"database"`                | Alexi ORM `SessionModel` (`alexi_sessions` table)          | SQLite / PostgreSQL / DenoKV ORM apps   |
| `MemorySessionBackend`       | `"memory"`                  | In-process `Map`                                           | Local development & unit tests          |

You can also pass a pre-constructed backend instance directly:

```ts
import { DenoKVSessionBackend, SessionMiddleware } from "@alexi/core/sessions";

export const MIDDLEWARE = [
  SessionMiddleware.configure({
    store: new DenoKVSessionBackend({ path: "./data/sessions.kv" }),
    cookieSecure: true,
    cookieHttpOnly: true,
    cookieSameSite: "Lax",
  }),
];
```

## Session Lifecycle & Security

- **Instantiated once at startup** following Alexi's `BaseMiddleware` contract.
- **Zero I/O on untouched requests:** `Set-Cookie` is only emitted when the
  session is modified (or `SESSION_SAVE_EVERY_REQUEST = true`).
- **`Vary: Cookie`:** automatically patched onto responses whenever the session
  is accessed.
- **Session rotation (`await session.cycleKey()`):** generates a new session
  key, deletes the old key from the store, and preserves session data.
- **Session flush (`await session.flush()`):** deletes session data from the
  store and clears the browser cookie (`Max-Age=0`).
- **Custom expiry (`session.setExpiry(value)`):** accepts seconds (`number`),
  `0` (expire at browser close), a `Date`, or `null` (reset to
  `SESSION_COOKIE_AGE`).

## Session-Backed Authentication

Use `login(request, user)` and `logout(request)` (exported from both
`@alexi/core/sessions` and `@alexi/core/auth`):

```ts
import { login, logout } from "@alexi/core/sessions";

export async function loginView(request: Request): Promise<Response> {
  const user = await authenticateUser(request); // AbstractUser or AuthenticatedUser
  if (!user) {
    return Response.json({ detail: "Invalid credentials" }, { status: 401 });
  }

  // Rotates session key (prevents session fixation) and populates RequestContext.user
  await login(request, user);
  return Response.redirect("/dashboard/", 302);
}

export async function logoutView(request: Request): Promise<Response> {
  await logout(request); // Flushes session and clears cookie
  return Response.redirect("/", 302);
}
```

- `AuthenticationMiddleware` automatically resolves session-authenticated users
  (and validates password-change hashes when configured with `userModel`).
- `loginRequired`, `permissionRequired`, `getRequestUser`, and
  `authContextProcessor` all work automatically with session auth.
- For REST APIs, use `SessionAuthentication` (exported from both
  `@alexi/core/sessions` and `@alexi/restframework`), which authenticates
  session cookies and enforces CSRF verification on unsafe HTTP methods (`POST`,
  `PUT`, `PATCH`, `DELETE`):

```ts
import {
  APIView,
  IsAuthenticated,
  JWTAuthentication,
  SessionAuthentication,
} from "@alexi/restframework";

export class AccountView extends APIView {
  override authenticationClasses = [SessionAuthentication, JWTAuthentication];
  override permissionClasses = [IsAuthenticated];
}
```

## Settings Reference

| Setting                           | Default           | Description                              |
| --------------------------------- | ----------------- | ---------------------------------------- |
| `SESSION_ENGINE`                  | `"signed_cookie"` | Backend key or `SessionStore` instance   |
| `SESSION_COOKIE_NAME`             | `"sessionid"`     | Cookie name                              |
| `SESSION_COOKIE_AGE`              | `1209600`         | Lifetime in seconds (2 weeks)            |
| `SESSION_COOKIE_PATH`             | `"/"`             | Cookie `Path`                            |
| `SESSION_COOKIE_DOMAIN`           | `undefined`       | Cookie `Domain`                          |
| `SESSION_COOKIE_SECURE`           | `false`           | Set `Secure` attribute                   |
| `SESSION_COOKIE_HTTPONLY`         | `true`            | Set `HttpOnly` attribute                 |
| `SESSION_COOKIE_SAMESITE`         | `"Lax"`           | `"Strict"`, `"Lax"`, or `"None"`         |
| `SESSION_EXPIRE_AT_BROWSER_CLOSE` | `false`           | Omit `Max-Age` / `Expires`               |
| `SESSION_SAVE_EVERY_REQUEST`      | `false`           | Rolling session refresh on every request |
