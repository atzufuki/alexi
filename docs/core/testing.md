# Testing & `TestClient` (`@alexi/core/test`)

Alexi provides a Django-aligned testing toolkit (`django.test` equivalent) in
`@alexi/core/test`. It lets you write concise, fast, in-process integration
tests against your `Application` (full middleware stack, URL routing, sessions,
CSRF, views, templates, and REST APIs) without binding a TCP socket or manually
assembling `Request` objects, cookies, or CSRF headers.

100% pure TypeScript with zero FFI/npm dependencies — works identically in Deno,
Deno Deploy, and Service Worker test environments.

## Quick Start

```ts
import { Application } from "@alexi/core";
import { path } from "@alexi/core/urls";
import {
  assertContains,
  assertRedirects,
  assertStatus,
  TestClient,
} from "@alexi/core/test";

const app = new Application({
  urls: [
    path("hello/", () => new Response("<h1>Hello, Alexi!</h1>")),
    path("old/", () => Response.redirect("http://testserver/hello/", 302)),
  ],
});

Deno.test("greeting and redirect", async () => {
  const client = new TestClient(app);

  const res = await client.get("/hello/");
  assertStatus(res, 200);
  await assertContains(res, "Hello, Alexi!");

  const redir = await client.get("/old/");
  assertRedirects(redir, "/hello/");
});
```

## Creating a `TestClient`

`TestClient` can wrap an `Application` instance, a settings object
(`GetApplicationSettings`), or the active `@alexi/core/conf` settings:

```ts
import { TestClient } from "@alexi/core/test";
import * as settings from "../project/settings.ts";

// 1. Wrap an existing Application instance
const client = new TestClient(app);

// 2. Wrap a settings module/object (lazily builds the Application via getHttpApplication)
const settingsClient = new TestClient(settings);

// 3. Use already-configured global conf settings with client options
const configuredClient = new TestClient({
  baseUrl: "https://example.com",
  headers: { Accept: "application/json" },
});
```

### `TestClientOptions`

| Option              | Default                 | Description                                                                   |
| ------------------- | ----------------------- | ----------------------------------------------------------------------------- |
| `baseUrl`           | `"http://testserver"`   | Origin used to resolve relative request paths                                 |
| `headers`           | `{}`                    | Default headers sent on every request (overridable per request)               |
| `enforceCsrfChecks` | `false`                 | Disable auto CSRF cookie/header injection so strict CSRF checks can be tested |
| `csrfCookieName`    | `"csrftoken"`           | Name of the CSRF cookie managed by the client                                 |
| `csrfHeaderName`    | `"X-CSRFToken"`         | Name of the CSRF header injected on unsafe methods                            |
| `csrfFieldName`     | `"csrfmiddlewaretoken"` | Form field name checked before auto-injecting the CSRF header                 |
| `maxRedirects`      | `10`                    | Maximum redirects followed when `follow: true`                                |

## Making HTTP Requests

`TestClient` provides convenience methods for all standard HTTP verbs:

- `client.get(path, options?)`
- `client.post(path, options?)`
- `client.put(path, options?)`
- `client.patch(path, options?)`
- `client.delete(path, options?)`
- `client.head(path, options?)`
- `client.options(path, options?)`
- `client.request(method, path, options?)`

### Query Params & Request Bodies

```ts
// Query parameters (merges with any query string already in `path`)
await client.get("/posts/?sort=asc", {
  params: { q: "alexi", page: 2, tag: ["deno", "django"] },
});

// JSON body (automatically sets Content-Type: application/json)
await client.post("/api/posts/", {
  json: { title: "Hello", published: true },
});

// URL-encoded form (sets Content-Type: application/x-www-form-urlencoded)
await client.post("/login/", {
  form: { username: "alice", password: "secret" },
});

// Multipart upload (sets multipart/form-data with automatic boundary)
const avatar = new File(["png-bytes"], "avatar.png", { type: "image/png" });
await client.post("/profile/avatar/", {
  multipart: { caption: "Me", file: avatar },
});

// Raw body + explicit Content-Type
await client.post("/webhooks/raw/", {
  body: "plain text payload",
  contentType: "text/plain",
});
```

### Following Redirects (`follow: true`)

Pass `{ follow: true }` to follow `301`, `302`, `303`, `307`, and `308`
redirects automatically. Cookies set during redirect hops (such as session
cookies on login or flash messages) are persisted across hops and every hop is
recorded in `response.redirectChain`:

```ts
const res = await client.post("/posts/new/", {
  form: { title: "First Post" },
  follow: true,
});

// Verify both the initial redirect status/destination and the final page status
assertRedirects(res, "/posts/", 302, 200);
console.log(res.redirectChain); // [["/posts/", 302]]
await assertContains(res, "Post created!");
```

## Persistent Cookies

Every `TestClient` maintains a `CookieJar` at `client.cookies` that
automatically parses `Set-Cookie` headers (including `Path`, `Domain`,
`Max-Age`, `Expires`, `Secure`, `HttpOnly`, and `SameSite`) and sends matching
cookies on subsequent requests:

```ts
await client.post("/preferences/", { form: { theme: "dark" } });
const theme = client.cookies.get("theme"); // "dark"

// Manually seed or clear cookies
client.cookies.set("ab_variant", "B", { path: "/" });
client.cookies.delete("ab_variant");
client.cookies.clear();
```

## CSRF Handling (`enforceCsrfChecks`)

Mirrors Django's `Client(enforce_csrf_checks=...)`:

- **Default (`enforceCsrfChecks: false`):** On unsafe methods (`POST`, `PUT`,
  `PATCH`, `DELETE`), `TestClient` automatically maintains a `csrftoken` cookie
  and injects a matching `X-CSRFToken` header unless your test explicitly
  supplies a CSRF header or `csrfmiddlewaretoken` form field.
- **Strict mode (`enforceCsrfChecks: true`):** Disables automatic CSRF injection
  so you can verify that `CsrfViewMiddleware` or `SessionAuthentication` rejects
  missing/invalid tokens with `403 Forbidden`:

```ts
const strictClient = new TestClient(app, { enforceCsrfChecks: true });

// Missing token -> 403 Forbidden
const blocked = await strictClient.post("/submit/", { form: { title: "Hi" } });
assertStatus(blocked, 403);

// Fetch CSRF cookie, then submit it explicitly
await strictClient.get("/form/");
const token = strictClient.cookies.get("csrftoken")!;

const ok = await strictClient.post("/submit/", {
  form: { title: "Hi", csrfmiddlewaretoken: token },
});
assertStatus(ok, 200);
```

## Authentication Helpers

### `forceLogin(user, options?)`

Simulate logging in as a user without calling a login view. Accepts either a
plain `AuthenticatedUser` object or an ORM `AbstractUser` / `Model` instance:

```ts
// Plain user object
await client.forceLogin({
  id: 1,
  email: "alice@example.com",
  isAdmin: true,
});

// Or an ORM UserModel instance
const user = await UserModel.objects.create({ email: "alice@example.com" });
await client.forceLogin(user);

const res = await client.get("/dashboard/");
assertStatus(res, 200);
```

- When your `Application` includes `SessionMiddleware`, `forceLogin()` creates a
  real session in the middleware's active `SessionStore` and stores the session
  cookie in `client.cookies` (works with `MemorySessionBackend`,
  `SignedCookieSessionBackend`, `DenoKVSessionBackend`, and
  `DatabaseSessionBackend`).
- When your `Application` uses JWT / decorators without `SessionMiddleware`,
  `forceLogin()` signs an access JWT, attaches `Authorization: Bearer <token>`,
  and populates `RequestContext.user` / `request.user`.
- Pass `{ mode: "session" | "jwt" | "both", sessionStore?, sessionCookieName? }`
  if you want to control the strategy explicitly.

### `forceAuthenticate(token, scheme?)`

Attach a persistent `Authorization` header (for JWT or API key testing):

```ts
import { createTokenPair } from "@alexi/core/auth";

const { accessToken } = await createTokenPair(1, "alice@example.com", false);
client.forceAuthenticate(accessToken); // sends "Authorization: Bearer <token>"

// Custom auth scheme
client.forceAuthenticate("secret-key", "Token"); // sends "Authorization: Token secret-key"

// Clear forced Authorization header
client.forceAuthenticate(null);
```

### `logout()`

Clears forced credentials, deletes any active forced session from its store, and
resets `client.cookies`:

```ts
await client.logout();
const res = await client.get("/dashboard/");
assertStatus(res, 401);
```

## Overriding Settings (`overrideSettings`)

Temporarily override keys in the active `@alexi/core/conf` registry for the
duration of a synchronous or asynchronous callback. The previous settings state
is always restored cleanly in `finally` — even if the callback throws or
rejects:

```ts
import settings from "@alexi/core/conf";
import { assertStatus, overrideSettings } from "@alexi/core/test";

await overrideSettings(
  {
    DEBUG: true,
    ALLOWED_HOSTS: ["testserver", "example.com"],
    EMAIL_BACKEND: "memory",
  },
  async () => {
    const res = await client.get("/contact/");
    assertStatus(res, 200);
  },
);
// Original settings are restored here
```

Nested `overrideSettings()` calls restore each layer independently. If settings
were not configured beforehand, `@alexi/core/conf` is reset back to unconfigured
when the callback finishes.

## Assertion Helpers

All assertion helpers throw `AssertionError` on failure and work on both
`TestResponse` and standard Web Fetch `Response` objects. Response bodies are
cached automatically so you can call `assertContains`, `assertNotContains`,
`await res.text()`, and `await res.json()` in any order without triggering
`"Body already consumed"` errors.

| Helper                                                                    | Description                                                                                     |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `assertStatus(response, code, message?)`                                  | Asserts `response.status === code`                                                              |
| `assertRedirects(response, expectedUrl, statusCode?, targetStatusCode?)`  | Asserts redirect status (default `302`) and target URL (supports both `follow: false` & `true`) |
| `await assertContains(response, text, { statusCode?, count?, message? })` | Asserts `text` appears in the response body (optionally checking exact occurrence count)        |
| `await assertNotContains(response, text, { statusCode?, message? })`      | Asserts `text` does **not** appear in the response body                                         |
