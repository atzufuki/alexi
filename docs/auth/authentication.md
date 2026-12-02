# Authentication

Alexi provides Django-aligned authentication across server and client layers:

- **`@alexi/core/auth`** — `AuthConfig`, `AbstractUser`,
  `AuthenticationMiddleware`, `loginRequired`, `permissionRequired`,
  `getRequestUser`, `getRequestUserInstance`, `login`, `logout`,
  `SessionAuthentication`
- **`@alexi/core/auth/jwt`** — Cryptographic HS256 JWT helpers
  (`createTokenPair`, `verifyToken`, `decodeToken`, `getSecretKey`)
- **`@alexi/core/http`** — Unified per-request context (`getRequestContext`,
  `setRequestContext`)
- **`@alexi/core/db/backends/rest`** — Client-side `RestBackend` JWT login,
  auto-refresh, and profile management

## 1. User Model (`AbstractUser`)

Extend `AbstractUser` from `@alexi/core/auth` (or `@alexi/core/auth/models`) to
define your project's user model, and register it in `AUTH_USER_MODEL`:

```typescript
// src/accounts/models.ts
import { AbstractUser } from "@alexi/core/auth";
import { CharField, Manager } from "@alexi/core/db";

export class UserModel extends AbstractUser {
  firstName = new CharField({ maxLength: 100, blank: true, default: "" });
  lastName = new CharField({ maxLength: 100, blank: true, default: "" });

  static objects = new Manager(UserModel);
  static override meta = {
    dbTable: "users",
  };
}
```

```typescript
// project/settings.ts
import { AuthConfig, AuthenticationMiddleware } from "@alexi/core/auth";
import { SessionMiddleware, SessionsConfig } from "@alexi/core/sessions";
import { CsrfViewMiddleware } from "@alexi/core/middleware";
import { UserModel } from "@accounts/models.ts";

export const SECRET_KEY = Deno.env.get("SECRET_KEY") ?? "dev-secret-change-me";
export const AUTH_USER_MODEL = UserModel;

export const INSTALLED_APPS = [
  SessionsConfig,
  AuthConfig,
  // ... your apps
];

export const MIDDLEWARE = [
  SessionMiddleware,
  CsrfViewMiddleware,
  AuthenticationMiddleware.configure({ userModel: UserModel }),
];
```

`AbstractUser` provides PBKDF2 password hashing via
`await user.setPassword(...)` and `await user.verifyPassword(...)`, plus
`email`, `password`, `isActive`, `isStaff`, `isAdmin`, `dateJoined`, and
`lastLogin`.

## 2. Cryptographic JWT Utilities (`@alexi/core/auth/jwt`)

Issue and verify signed HS256 access and refresh tokens using
`@alexi/core/auth/jwt` (also re-exported from `@alexi/core/auth`):

```typescript
import {
  createTokenPair,
  getSecretKey,
  verifyToken,
} from "@alexi/core/auth/jwt";

// Issue a signed access + refresh token pair.
// Automatically stamps tokenType: "access" | "refresh" and reads SECRET_KEY
// from @alexi/core/conf (falling back to Deno.env.get("SECRET_KEY")).
const tokens = await createTokenPair(
  user.id.get(),
  user.email.get(),
  user.isAdmin.get(),
);
// → { accessToken, refreshToken, expiresAt }

// Verify an access token cryptographically (rejects invalid signatures,
// expired tokens, and refresh tokens).
const payload = await verifyToken(tokens.accessToken);
if (!payload) {
  return Response.json({ error: "Unauthorized" }, { status: 401 });
}
```

### Security Guarantee: No Unverified Fallback on Servers

On the server, `verifyToken()`, `AuthenticationMiddleware`, `loginRequired()`,
and `permissionRequired()` **always verify JWT signatures cryptographically**
using `SECRET_KEY`. There is no silent fallback to unverified decoding.

#### Service Worker / Browser-Only `decodeOnly` Opt-In

In a browser Service Worker where `SECRET_KEY` is intentionally absent and the
worker only reads claims locally for offline UX, you must opt in explicitly with
`decodeOnly: true`:

```typescript
// Service Worker settings ONLY — never enable decodeOnly on a server
import { AuthenticationMiddleware } from "@alexi/core/auth";
import { UserModel } from "@accounts/models.ts";

export const MIDDLEWARE = [
  AuthenticationMiddleware.configure({
    userModel: UserModel,
    fromJWT: (payload) => UserModel.fromJWT(payload),
    decodeOnly: true,
  }),
];
```

## 3. Unified `RequestContext` & `AuthenticationMiddleware`

All per-request state (`user`, `userInstance`, `session`, `messages`, and custom
metadata) is stored in a single unified `WeakMap<Request, RequestContext>` in
`@alexi/core/http`.

`AuthenticationMiddleware` runs on every request, checks session authentication
and `Authorization: Bearer <token>` headers, and populates `RequestContext`
without rejecting anonymous requests:

```typescript
import { getRequestContext, setRequestContext } from "@alexi/core/http";
import {
  getRequestUser,
  getRequestUserInstance,
  loginRequired,
  permissionRequired,
} from "@alexi/core/auth";
import type { UserModel } from "@accounts/models.ts";

// Protect a view — requires an authenticated user
export const profileView = loginRequired(async (request, _params) => {
  const user = getRequestUser(request)!;
  const ormUser = getRequestUserInstance<UserModel>(request);
  const ctx = getRequestContext(request);

  return Response.json({
    id: user.id,
    email: user.email,
    firstName: ormUser?.firstName.get(),
    tenantId: ctx.tenantId,
  });
});

// Protect an admin-only view
export const adminStatsView = permissionRequired(
  (user) => user.isAdmin === true,
  async (_request, _params) => {
    return Response.json({ status: "ok" });
  },
);
```

## 4. Session Authentication (`login`, `logout`, `SessionAuthentication`)

For browser-facing HTML views and Django-style cookie sessions, use `login()`,
`logout()`, and `SessionAuthentication` from `@alexi/core/auth` (backed by
`@alexi/core/sessions` — see [Sessions](./../core/sessions.md)):

```typescript
import { login, logout, SessionAuthentication } from "@alexi/core/auth";
import { UserModel } from "@accounts/models.ts";

export async function loginView(request: Request): Promise<Response> {
  const form = await request.formData();
  const email = String(form.get("email") ?? "");
  const password = String(form.get("password") ?? "");

  const user = await UserModel.objects.filter({ email }).first();
  if (!user || !(await user.verifyPassword(password))) {
    return new Response("Invalid credentials", { status: 401 });
  }

  // Rotates session key (session-fixation protection), stores auth hash,
  // and immediately populates RequestContext.user.
  await login(request, user);
  return Response.redirect(new URL("/dashboard/", request.url), 302);
}

export async function logoutView(request: Request): Promise<Response> {
  // Flushes session and clears RequestContext.user
  await logout(request);
  return Response.redirect(new URL("/", request.url), 302);
}
```

`SessionAuthentication` integrates directly with `@alexi/restframework` ViewSets
and automatically enforces CSRF validation on unsafe HTTP methods (`POST`,
`PUT`, `PATCH`, `DELETE`):

```typescript
import {
  IsAuthenticated,
  JWTAuthentication,
  ModelViewSet,
  SessionAuthentication,
} from "@alexi/restframework";
import { ArticleModel } from "./models.ts";
import { ArticleSerializer } from "./serializers.ts";

export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;
  override authenticationClasses = [SessionAuthentication, JWTAuthentication];
  override permissionClasses = [IsAuthenticated];
}
```

## 5. Server-Side JWT Auth ViewSet Example

```typescript
// src/accounts/viewsets.ts
import {
  action,
  AllowAny,
  IsAuthenticated,
  JWTAuthentication,
  status,
  ViewSet,
} from "@alexi/restframework";
import type { ViewSetContext } from "@alexi/restframework";
import { createTokenPair, getRequestUser } from "@alexi/core/auth";
import { UserModel } from "./models.ts";

export class AuthViewSet extends ViewSet {
  override authenticationClasses = [JWTAuthentication];
  override permissionClasses = [AllowAny];

  @action({ detail: false, methods: ["POST"] })
  async login(context: ViewSetContext): Promise<Response> {
    const { email, password } = await context.request.json();

    const user = await UserModel.objects.filter({ email }).first();
    if (!user || !(await user.verifyPassword(password))) {
      return Response.json(
        { detail: "Invalid credentials" },
        { status: status.HTTP_401_UNAUTHORIZED },
      );
    }

    const tokens = await createTokenPair(
      user.id.get(),
      user.email.get(),
      user.isAdmin.get(),
    );

    return Response.json({
      user: {
        id: user.id.get(),
        email: user.email.get(),
        firstName: user.firstName.get(),
        lastName: user.lastName.get(),
      },
      tokens,
    });
  }

  @action({ detail: false, methods: ["POST"] })
  async register(context: ViewSetContext): Promise<Response> {
    const data = await context.request.json();

    const user = new UserModel();
    user.email.set(data.email);
    user.firstName.set(data.firstName ?? "");
    user.lastName.set(data.lastName ?? "");
    await user.setPassword(data.password);
    await user.save();

    const tokens = await createTokenPair(
      user.id.get(),
      user.email.get(),
      user.isAdmin.get(),
    );

    return Response.json(
      {
        user: {
          id: user.id.get(),
          email: user.email.get(),
          firstName: user.firstName.get(),
          lastName: user.lastName.get(),
        },
        tokens,
      },
      { status: status.HTTP_201_CREATED },
    );
  }

  @action({
    detail: false,
    methods: ["GET"],
    permissionClasses: [IsAuthenticated],
  })
  async me(context: ViewSetContext): Promise<Response> {
    const authUser = getRequestUser(context.request);
    if (!authUser) {
      return Response.json(
        { detail: "Not authenticated" },
        { status: status.HTTP_401_UNAUTHORIZED },
      );
    }

    const user = await UserModel.objects.filter({ id: authUser.id }).first();
    if (!user) {
      return Response.json(
        { detail: "User not found" },
        { status: status.HTTP_404_NOT_FOUND },
      );
    }

    return Response.json({
      id: user.id.get(),
      email: user.email.get(),
      firstName: user.firstName.get(),
      lastName: user.lastName.get(),
    });
  }
}
```

## 6. Client-Side JWT Auth with `RestBackend`

When using `RestBackend` in browser or Service Worker code to talk to an Alexi
API, `RestBackend` manages access/refresh tokens, automatic token refresh, and
auth endpoints out of the box.

### Backend Configuration

```typescript
import { RestBackend } from "@alexi/core/db/backends/rest";

const backend = new RestBackend({
  apiUrl: "http://localhost:8000/api",
  tokenStorageKey: "myapp_auth_tokens",
  authEndpoints: {
    login: "/auth/login/",
    register: "/auth/register/",
    refresh: "/auth/refresh/",
    logout: "/auth/logout/",
    me: "/auth/me/",
    changePassword: "/auth/change-password/",
  },
});
```

### Default Endpoints

| Endpoint         | Default Path             |
| ---------------- | ------------------------ |
| `login`          | `/auth/login/`           |
| `register`       | `/auth/register/`        |
| `refresh`        | `/auth/refresh/`         |
| `logout`         | `/auth/logout/`          |
| `me`             | `/auth/me/`              |
| `changePassword` | `/auth/change-password/` |

### Login, Register, Logout & Profile

```typescript
import { getBackendByName } from "@alexi/core/db";
import {
  clearAuthTokens,
  RestApiError,
  type RestBackend,
} from "@alexi/core/db/backends/rest";

const backend = getBackendByName("api") as RestBackend;

// Login
try {
  const { user, tokens } = await backend.login({
    email: "user@example.com",
    password: "secretpassword",
  });
  console.log("Logged in as:", user.email, "expires:", tokens.expiresAt);
} catch (error) {
  if (error instanceof RestApiError && error.status === 401) {
    console.error("Invalid credentials");
  }
}

// Check status & fetch profile
if (backend.isAuthenticated()) {
  const me = await backend.getMe();
  await backend.updateMe({ firstName: "Jane", lastName: "Smith" });
  await backend.changePassword("currentPassword", "newPassword");
}

// All subsequent ORM queries through this backend include Authorization: Bearer <accessToken>
const todos = await TodoModel.objects.using("api").all().fetch();

// Reload tokens updated in another tab
backend.reloadTokens();

// Logout (or clear local tokens directly)
await backend.logout();
clearAuthTokens("myapp_auth_tokens");
```

## Best Practices

1. **Always set `SECRET_KEY` in production** — Cryptographic HS256 JWT signing
   and session/CSRF HMACs depend on a strong `SECRET_KEY`.
2. **Never enable `decodeOnly: true` on a server** — Only use `decodeOnly`
   inside browser Service Workers that intentionally read claims offline.
3. **Prefer `SessionMiddleware` + `CsrfViewMiddleware` for browser HTML apps** —
   Use `HttpOnly` session cookies rather than storing sensitive tokens in
   `localStorage`.
4. **Use `AuthenticationMiddleware` + `getRequestContext()`** — Keep all
   per-request user and session state in `@alexi/core/http`'s unified
   `RequestContext`.
5. **Use short-lived access tokens** — Configure `ACCESS_TOKEN_LIFETIME` (e.g.
   15–60 minutes) paired with refresh tokens.
6. **Run `manage.ts check --deploy`** — Verifies `SECRET_KEY`, cookie security
   flags, CSRF settings, and `DEBUG` before deploying.
