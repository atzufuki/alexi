# Middleware

Alexi provides a Django-aligned class-based middleware system in
`@alexi/core/middleware` that processes requests and responses globally across
server and Service Worker runtimes.

## Overview

Middleware in Alexi extends `BaseMiddleware` and strictly follows Django's
middleware contract:

1. **Instantiated once at startup** — The constructor receives `getResponse`
   once when the application boots (never per request). Do not store per-request
   mutable state on `this`; use `setRequestContext(request, ...)` from
   `@alexi/core/http` instead.
2. **Modified `Request` propagation** — Pass a modified `Request` to
   `await this.getResponse(modifiedRequest)` and every downstream middleware and
   view receives it.
3. **Lifecycle hooks** — Optionally implement
   `processView(request, view, params)` (called just before the matched view
   executes) and `processException(request, exception)` (called if the view
   throws).

```ts
import { BaseMiddleware } from "@alexi/core/middleware";

export class TimingMiddleware extends BaseMiddleware {
  override async call(request: Request): Promise<Response> {
    const start = performance.now();

    // Forward request (or a modified Request) to the next middleware/view
    const response = await this.getResponse(request);

    const duration = performance.now() - start;
    const headers = new Headers(response.headers);
    headers.set("X-Response-Time", `${duration.toFixed(2)}ms`);

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}
```

## Configuring `MIDDLEWARE`

Register middleware classes in outer-first order via `MIDDLEWARE` in
`project/settings.ts`:

```ts
// project/settings.ts
import {
  CommonMiddleware,
  corsMiddleware,
  CsrfViewMiddleware,
  errorHandlerMiddleware,
  loggingMiddleware,
  SecurityMiddleware,
} from "@alexi/core/middleware";
import { SessionMiddleware } from "@alexi/core/sessions";
import { MessageMiddleware } from "@alexi/core/messages";
import { AuthenticationMiddleware } from "@alexi/core/auth";
import { UserModel } from "@myapp/models.ts";

export const MIDDLEWARE = [
  SecurityMiddleware,
  loggingMiddleware(),
  corsMiddleware({ origins: ["http://localhost:5173"], credentials: true }),
  SessionMiddleware,
  CommonMiddleware,
  CsrfViewMiddleware,
  AuthenticationMiddleware.configure({ userModel: UserModel }),
  MessageMiddleware,
  TimingMiddleware,
  errorHandlerMiddleware({ includeStack: DEBUG }),
];
```

**Middleware execution order matters:**

1. Requests flow **down** through `MIDDLEWARE` (first to last)
2. `processView()` hooks run in forward order just before the matched view
3. `processException()` hooks run in reverse order if the view throws
4. Responses flow **up** through `MIDDLEWARE` (last to first)

---

## Built-in Middleware

### `SecurityMiddleware`

Enforces `ALLOWED_HOSTS` host-header validation and adds Django-style security
headers (`Strict-Transport-Security`, `X-Content-Type-Options`,
`Referrer-Policy`, HTTPS redirect via `SECURE_SSL_REDIRECT`, etc.):

```ts
import { SecurityMiddleware, securityMiddleware } from "@alexi/core/middleware";

// Reads ALLOWED_HOSTS and SECURE_* settings from @alexi/core/conf
export const MIDDLEWARE = [SecurityMiddleware];

// Or pass explicit options:
export const MIDDLEWARE_CUSTOM = [
  securityMiddleware({
    allowedHosts: ["example.com", ".example.com"],
    sslRedirect: true,
    hstsSeconds: 31536000,
  }),
];
```

### `CommonMiddleware`

Implements Django's `APPEND_SLASH` redirect behavior for URLs that match a
trailing-slash route:

```ts
import { CommonMiddleware, commonMiddleware } from "@alexi/core/middleware";

export const MIDDLEWARE = [CommonMiddleware];
```

### `CsrfViewMiddleware` & `csrfExempt()`

Protects unsafe HTTP methods (`POST`, `PUT`, `PATCH`, `DELETE`) using
double-submit CSRF cookie/token validation (paired with `{% csrf_token %}` in
DTL templates and `csrfContextProcessor` in `TEMPLATES`):

```ts
import { csrfExempt, CsrfViewMiddleware } from "@alexi/core/middleware";

// Add to MIDDLEWARE
export const MIDDLEWARE = [CsrfViewMiddleware];

// Exempt a webhook or token-only endpoint
export const webhookView = csrfExempt(async (request: Request) => {
  const body = await request.json();
  return Response.json({ received: true, id: body.id });
});
```

### `CorsMiddleware` / `corsMiddleware()`

Handles Cross-Origin Resource Sharing (CORS) headers and `OPTIONS` preflight
requests:

```ts
import {
  AllowAllOriginsCorsMiddleware,
  corsMiddleware,
} from "@alexi/core/middleware";

// Specific origins with credentials
corsMiddleware({
  origins: ["http://localhost:5173", "https://myapp.com"],
  credentials: true,
});

// Dynamic origin predicate
corsMiddleware({
  origins: (origin) => origin.endsWith(".myapp.com"),
  credentials: true,
});
```

| Option              | Type                                                | Default                                                 | Description                               |
| ------------------- | --------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------- |
| `origins`           | `string \| string[] \| (origin: string) => boolean` | `"*"`                                                   | Allowed origins                           |
| `methods`           | `string[]`                                          | `["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]`  | Allowed HTTP methods                      |
| `allowedHeaders`    | `string[]`                                          | `["Content-Type", "Authorization", "X-Requested-With"]` | Allowed request headers                   |
| `exposedHeaders`    | `string[]`                                          | `[]`                                                    | Headers exposed to the browser            |
| `credentials`       | `boolean`                                           | `false`                                                 | Allow credentials (cookies, auth headers) |
| `maxAge`            | `number`                                            | `86400`                                                 | Preflight cache duration (seconds)        |
| `preflightContinue` | `boolean`                                           | `false`                                                 | Continue to next handler after preflight  |

> **Warning:** Using `origins: "*"` with `credentials: true` is rejected by
> browsers. List explicit origins when credentials are enabled.

### `LoggingMiddleware` / `loggingMiddleware()`

Logs incoming requests and outgoing responses with timing information:

```ts
import { LoggingMiddleware, loggingMiddleware } from "@alexi/core/middleware";

// Default options
loggingMiddleware();

// Custom options
loggingMiddleware({
  colors: true,
  logHeaders: false,
  skip: (req) => new URL(req.url).pathname === "/health/",
});
```

| Option       | Type                            | Default       | Description                     |
| ------------ | ------------------------------- | ------------- | ------------------------------- |
| `colors`     | `boolean`                       | `true`        | Enable colored terminal output  |
| `logHeaders` | `boolean`                       | `false`       | Log request headers             |
| `logger`     | `(message: string) => void`     | `console.log` | Custom log function             |
| `skip`       | `(request: Request) => boolean` | `undefined`   | Skip logging for matching paths |

### `ErrorHandlerMiddleware` / `errorHandlerMiddleware()`

Catches uncaught errors (including `HttpError` subclasses and `Http404`) and
formats JSON error responses:

```ts
import {
  BadRequestError, // 400
  ConflictError, // 409
  errorHandlerMiddleware,
  ForbiddenError, // 403
  HttpError, // Base class (custom status)
  InternalServerError, // 500
  MethodNotAllowedError, // 405
  NotFoundError, // 404
  UnauthorizedError, // 401
  ValidationError, // 422
} from "@alexi/core/middleware";

// In settings.ts
errorHandlerMiddleware({ includeStack: DEBUG });
```

**Using HTTP error classes in views:**

```ts
import { NotFoundError, ValidationError } from "@alexi/core/middleware";

export async function getTask(
  _request: Request,
  params: Record<string, string>,
): Promise<Response> {
  const task = await TaskModel.objects.filter({ id: Number(params.id) })
    .first();

  if (!task) {
    throw new NotFoundError(`Task ${params.id} not found`);
  }

  return Response.json(task);
}
```

### Companion Core Middleware

- **`SessionMiddleware`** (`@alexi/core/sessions`) — Attaches session state to
  `RequestContext` and persists `Set-Cookie` on response.
- **`AuthenticationMiddleware`** (`@alexi/core/auth`) — Resolves authenticated
  users from sessions or verified JWTs and attaches them to `RequestContext`.
- **`MessageMiddleware`** (`@alexi/core/messages`) — Attaches flash-message
  storage to `RequestContext`.
- **`StaticFilesMiddleware` & `MediaFilesMiddleware`**
  (`@alexi/core/staticfiles`) — Serve static and media files in development.
- **`CacheMiddleware`** (`@alexi/core/cache`) — Per-site HTTP response caching.

---

## Creating Custom Middleware

### Using `BaseMiddleware`, `RequestContext`, `processView` & `processException`

```ts
import { BaseMiddleware } from "@alexi/core/middleware";
import type { MiddlewareClass, NextFunction } from "@alexi/core/middleware";
import { getRequestContext, setRequestContext } from "@alexi/core/http";

export class AuditMiddleware extends BaseMiddleware {
  override async call(request: Request): Promise<Response> {
    setRequestContext(request, { requestId: crypto.randomUUID() });
    const response = await this.getResponse(request);
    const { requestId } = getRequestContext(request);
    const headers = new Headers(response.headers);
    headers.set("X-Request-Id", String(requestId));
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  override processView(
    _request: Request,
    _view: (
      req: Request,
      params: Record<string, string>,
    ) => Response | Promise<Response>,
    _params: Record<string, string>,
  ): Response | null {
    // Return a Response to short-circuit view execution, or null to continue
    return null;
  }

  override processException(
    _request: Request,
    exception: unknown,
  ): Response | null {
    // Return a Response to handle the error, or null for default handling
    console.error("Unhandled view exception:", exception);
    return null;
  }
}
```

### Parameterized Middleware Factory

Create configurable middleware classes by returning a `BaseMiddleware` subclass
from a factory function:

```ts
import { BaseMiddleware } from "@alexi/core/middleware";
import type { MiddlewareClass, NextFunction } from "@alexi/core/middleware";

export interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
}

export function rateLimitMiddleware(
  options: RateLimitOptions,
): MiddlewareClass {
  const { windowMs, maxRequests } = options;

  return class RateLimitMiddleware extends BaseMiddleware {
    // Safe: shared across requests inside a single startup-instantiated instance
    private readonly buckets = new Map<
      string,
      { count: number; resetAt: number }
    >();

    constructor(getResponse: NextFunction) {
      super(getResponse);
    }

    override async call(request: Request): Promise<Response> {
      const ip = request.headers.get("X-Forwarded-For") ?? "unknown";
      const now = Date.now();
      let record = this.buckets.get(ip);

      if (!record || now > record.resetAt) {
        record = { count: 0, resetAt: now + windowMs };
        this.buckets.set(ip, record);
      }

      record.count++;

      if (record.count > maxRequests) {
        return Response.json(
          { error: "Too many requests" },
          {
            status: 429,
            headers: {
              "Retry-After": String(Math.ceil((record.resetAt - now) / 1000)),
            },
          },
        );
      }

      const response = await this.getResponse(request);
      const headers = new Headers(response.headers);
      headers.set("X-RateLimit-Limit", String(maxRequests));
      headers.set("X-RateLimit-Remaining", String(maxRequests - record.count));
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
  };
}
```

### Propagating a Modified `Request`

Because `this.getResponse(request)` accepts a `Request` argument, middleware can
construct and forward a modified `Request` to downstream handlers:

```ts
export class NormalizeHeaderMiddleware extends BaseMiddleware {
  override async call(request: Request): Promise<Response> {
    const headers = new Headers(request.headers);
    headers.set("X-Normalized", "1");

    const modified = new Request(request, { headers });
    return await this.getResponse(modified);
  }
}
```

---

## Best Practices

1. **Extend `BaseMiddleware`** — Always write class-based middleware rather than
   deprecated function middleware so `processView` and `processException` work
   consistently.
2. **Never store per-request state on `this`** — Middleware is instantiated once
   at startup; store request-scoped state via `setRequestContext(request, ...)`
   in `@alexi/core/http`.
3. **Use `AuthenticationMiddleware` from `@alexi/core/auth`** — Prefer the
   built-in middleware (with cryptographic `verifyToken()`) over hand-rolling
   JWT header parsing.
4. **Keep security middleware at the top** — Put `SecurityMiddleware` first,
   `SessionMiddleware` before `CsrfViewMiddleware` and
   `AuthenticationMiddleware`, and `errorHandlerMiddleware()` where it wraps
   downstream errors cleanly.
