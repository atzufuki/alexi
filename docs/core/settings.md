# Settings & Configuration Reference (`@alexi/core/conf`)

Alexi uses a single Django-aligned settings registry (`@alexi/core/conf`, the
equivalent of `django.conf.settings`). Settings constants use Django-style
`UPPER_SNAKE_CASE` names, live in a TypeScript module (such as
`project/settings.ts` or `project/production.ts`), and are accessed lazily from
anywhere in your codebase without hardcoding relative file paths.

## Accessing Active Settings (`@alexi/core/conf`)

Import the default `settings` proxy from `@alexi/core/conf`:

```ts
import settings from "@alexi/core/conf";

if (settings.DEBUG) {
  console.log("Running in debug mode");
}

const defaultDb = settings.DATABASES?.default;
const apiKey = settings.MY_CUSTOM_API_KEY as string | undefined;
```

How the proxy works:

- **Single source of truth:** `settings` always reflects whichever settings
  module is active (development, production, or test override).
- **Merged over defaults:** `configureSettings()` merges your project's settings
  module on top of `globalSettings` (via `createGlobalSettings()` so default
  arrays are never shared or mutated across configurations).
- **Custom keys preserved:** Any custom application setting exported from your
  settings module (for example `export const STRIPE_WEBHOOK_SECRET = ...`) is
  preserved verbatim on `settings` without key stripping.
- **Explicit error before setup:** Accessing a property on `settings` before
  `configureSettings()`, `getHttpApplication()`, or `getWorkerApplication()` has
  been called throws an `Error`.

### Registry Functions (`@alexi/core/conf`)

| Export                 | Signature                                    | Description                                                         |
| ---------------------- | -------------------------------------------- | ------------------------------------------------------------------- |
| `default` (`settings`) | `GetApplicationSettings`                     | Lazy `Proxy` exposing active settings merged over `globalSettings`  |
| `configureSettings`    | `(settings: GetApplicationSettings) => void` | Activates a settings object/module and updates template debug mode  |
| `isSettingsConfigured` | `() => boolean`                              | Returns `true` if `configureSettings()` has been called             |
| `resetSettings`        | `() => void`                                 | Clears the active settings registry (primarily for unit tests)      |
| `globalSettings`       | `Readonly<GetApplicationSettings>`           | Frozen object containing Alexi's built-in default values            |
| `createGlobalSettings` | `() => GetApplicationSettings`               | Returns a fresh copy of `globalSettings` with cloned array defaults |

> These helpers are also re-exported from the root `@alexi/core` package.

## Bootstrapping & `ALEXI_SETTINGS_MODULE`

### Resolution Order in `getHttpApplication()`

When starting a server application via `getHttpApplication()` (Alexi's
equivalent of Django's `get_wsgi_application()`), settings are resolved in this
order:

1. **Explicit argument:** `await getHttpApplication(mySettings)` configures and
   uses `mySettings`.
2. **Already configured:** If `isSettingsConfigured()` is `true` (for example,
   loaded by `manage.ts --settings` or an earlier `configureSettings()` call),
   the active `settings` proxy is used.
3. **`ALEXI_SETTINGS_MODULE` environment variable:** Dynamically imported if
   settings are not yet configured.

Supported `ALEXI_SETTINGS_MODULE` formats:

| Format             | Example                       | Resolved Path                   |
| ------------------ | ----------------------------- | ------------------------------- |
| File / HTTP(S) URL | `file:///app/project/prod.ts` | Imported as-is                  |
| Relative/abs `.ts` | `./project/production.ts`     | `<cwd>/project/production.ts`   |
| Dotted module path | `project.production`          | `<cwd>/project/production.ts`   |
| Short name         | `web`                         | `<cwd>/project/web.settings.ts` |

### Standard `project/http.ts` Entrypoint

Every scaffolded Alexi project includes a `project/http.ts` entrypoint that
works seamlessly with `manage.ts runserver`, `deno serve`, Deno Deploy, and
`deno desktop`:

```ts
// project/http.ts
import { getHttpApplication, isSettingsConfigured } from "@alexi/core";
import * as defaultSettings from "./settings.ts";

export default isSettingsConfigured() || Deno.env.get("ALEXI_SETTINGS_MODULE")
  ? await getHttpApplication()
  : await getHttpApplication(defaultSettings);
```

Run with default settings or switch environments via `ALEXI_SETTINGS_MODULE`:

```bash
# Development via manage.ts
deno run -A --unstable-kv manage.ts runserver --settings ./project/settings.ts

# Production via deno serve
ALEXI_SETTINGS_MODULE=./project/production.ts deno serve -A --unstable-kv project/http.ts
```

### Service Worker Bootstrapping (`getWorkerApplication`)

Browser Service Workers do not have CLI flags or environment variables, so pass
the imported settings module directly to `getWorkerApplication()`:

```ts
import { getWorkerApplication } from "@alexi/core";
import * as workerSettings from "./settings.ts";

const app = await getWorkerApplication(workerSettings);

self.addEventListener("fetch", (event) => {
  event.respondWith(app.handler(event.request));
});
```

### Overriding Settings in Tests

Use `overrideSettings()` from `@alexi/core/test` to temporarily patch settings
for the duration of a test callback and automatically restore previous values:

```ts
import { overrideSettings } from "@alexi/core/test";

await overrideSettings(
  { DEBUG: false, ALLOWED_HOSTS: ["example.com"] },
  async () => {
    // Runs with DEBUG = false and ALLOWED_HOSTS = ["example.com"]
  },
);
```

## Built-in Settings Reference

### Core & Routing

| Setting                  | Type                                             | Default       | Description                                                                                                  |
| ------------------------ | ------------------------------------------------ | ------------- | ------------------------------------------------------------------------------------------------------------ |
| `DEBUG`                  | `boolean`                                        | `false`       | Enables detailed error output, welcome page (when no root route), and dev live-reload in runserver           |
| `SECRET_KEY`             | `string`                                         | `""`          | Cryptographic signing key (JWTs, signed cookies, admin tokens); falls back to `SECRET_KEY` env var           |
| `ALLOWED_HOSTS`          | `string[]`                                       | `[]`          | Allowed `Host` header values enforced by `SecurityMiddleware` (supports leading `.example.com` and `"*"`)    |
| `INSTALLED_APPS`         | `InstalledApp[]`                                 | `[]`          | List of `AppConfig` objects (or async import factories) loaded via two-phase `AppRegistry` startup           |
| `MIDDLEWARE`             | `Array<MiddlewareClass \| Middleware>`           | `[]`          | Ordered middleware stack instantiated once at application startup                                            |
| `ROOT_URLCONF`           | `URLPattern[] \| (() => Promise<UrlConfModule>)` | `undefined`   | Root URL patterns array or lazy `() => import("./urls.ts")` loader (also supports `handler404`/`handler500`) |
| `APPEND_SLASH`           | `boolean`                                        | `true`        | When `true`, `CommonMiddleware` redirects missing trailing slashes to matching slash-terminated URLs         |
| `HANDLER404`             | `ErrorHandler`                                   | `undefined`   | Optional custom 404 handler (alternatively export `handler404` from `ROOT_URLCONF`)                          |
| `HANDLER500`             | `ErrorHandler`                                   | `undefined`   | Optional custom 500 handler (alternatively export `handler500` from `ROOT_URLCONF`)                          |
| `SILENCED_SYSTEM_CHECKS` | `string[]`                                       | `[]`          | Check IDs (e.g. `["security.W004"]`) suppressed by `manage.ts check`                                         |
| `DEFAULT_HOST`           | `string`                                         | `"127.0.0.1"` | Default bind hostname for `manage.ts runserver` (overridden by `--host`)                                     |
| `DEFAULT_PORT`           | `number`                                         | `8000`        | Default listen port for `manage.ts runserver` (overridden by `--port`)                                       |
| `TEST_PATTERN`           | `string`                                         | `undefined`   | Optional glob pattern used by `manage.ts test`                                                               |

### Databases, Storage, Templates & Caching

| Setting     | Type                | Default     | Description                                                                                           |
| ----------- | ------------------- | ----------- | ----------------------------------------------------------------------------------------------------- |
| `DATABASES` | `DatabasesConfig`   | `undefined` | Named map of pre-constructed ORM backend instances (`{ default: new DenoKVBackend(...) }`)            |
| `STORAGES`  | `StoragesConfig`    | `undefined` | Django 4.2+ storage map (`default`, `staticfiles`, etc.) of `Storage` instances or `{ BACKEND: ... }` |
| `TEMPLATES` | `TemplatesConfig[]` | `[]`        | Template engine config (`APP_DIRS`, `DIRS`, `OPTIONS: { contextProcessors, debug, autoescape }`)      |
| `CACHES`    | `CachesConfig`      | `undefined` | Named cache map (`default`, `throttles`, etc.) of `BaseCache` instances or `{ BACKEND: ... }`         |

### Authentication

| Setting           | Type                        | Default     | Description                                                                  |
| ----------------- | --------------------------- | ----------- | ---------------------------------------------------------------------------- |
| `AUTH_USER_MODEL` | `(new () => any) \| string` | `undefined` | Active user `Model` class used by `@alexi/core/auth` and `@alexi/core/admin` |

### Sessions (`SESSION_*`)

See the [Sessions Guide](./sessions.md) for full backend and middleware details.

| Setting                           | Type                          | Default           | Description                                                                            |
| --------------------------------- | ----------------------------- | ----------------- | -------------------------------------------------------------------------------------- |
| `SESSION_ENGINE`                  | `SessionBackendSpec`          | `"signed_cookie"` | Session backend (`"signed_cookie"`, `"memory"`, `"denokv"`, `"database"`, or instance) |
| `SESSION_BACKEND`                 | `SessionBackendSpec`          | `undefined`       | Alias for `SESSION_ENGINE`                                                             |
| `SESSION_COOKIE_NAME`             | `string`                      | `"sessionid"`     | Name of the session cookie                                                             |
| `SESSION_COOKIE_AGE`              | `number`                      | `1209600`         | Cookie max-age in seconds (default: 14 days)                                           |
| `SESSION_COOKIE_PATH`             | `string`                      | `"/"`             | Cookie `Path` attribute                                                                |
| `SESSION_COOKIE_DOMAIN`           | `string \| undefined`         | `undefined`       | Optional cookie `Domain` attribute                                                     |
| `SESSION_COOKIE_SECURE`           | `boolean`                     | `false`           | Set `Secure` attribute on session cookies (enable in HTTPS production)                 |
| `SESSION_COOKIE_HTTPONLY`         | `boolean`                     | `true`            | Set `HttpOnly` attribute to block `document.cookie` access                             |
| `SESSION_COOKIE_SAMESITE`         | `"Strict" \| "Lax" \| "None"` | `"Lax"`           | Cookie `SameSite` attribute                                                            |
| `SESSION_EXPIRE_AT_BROWSER_CLOSE` | `boolean`                     | `false`           | Omit `Max-Age` so the cookie expires when the browser closes                           |
| `SESSION_SAVE_EVERY_REQUEST`      | `boolean`                     | `false`           | Re-save session and refresh cookie expiry on every request                             |

### Flash Messages (`MESSAGE_*`)

See the [Flash Messages Guide](./messages.md) for usage examples.

| Setting           | Type                     | Default      | Description                                                                               |
| ----------------- | ------------------------ | ------------ | ----------------------------------------------------------------------------------------- |
| `MESSAGE_STORAGE` | `unknown`                | `"fallback"` | Storage key (`"fallback"`, `"cookie"`, `"session"`) or custom storage constructor/factory |
| `MESSAGE_LEVEL`   | `number`                 | `20`         | Minimum level stored (`DEBUG=10`, `INFO=20`, `SUCCESS=25`, `WARNING=30`, `ERROR=40`)      |
| `MESSAGE_TAGS`    | `Record<number, string>` | `undefined`  | Optional mapping from numeric level constants to CSS tag strings                          |

### Security Headers (`SECURE_*` & `X_FRAME_OPTIONS`)

Enforced by `SecurityMiddleware` (from `@alexi/core/middleware`) and audited by
`manage.ts check --deploy`.

| Setting                          | Type              | Default         | Description                                                                  |
| -------------------------------- | ----------------- | --------------- | ---------------------------------------------------------------------------- |
| `SECURE_SSL_REDIRECT`            | `boolean`         | `false`         | Redirect non-HTTPS requests to HTTPS with HTTP 301                           |
| `SECURE_HSTS_SECONDS`            | `number`          | `0`             | `Strict-Transport-Security` `max-age` in seconds (`0` disables HSTS)         |
| `SECURE_HSTS_INCLUDE_SUBDOMAINS` | `boolean`         | `false`         | Appends `includeSubDomains` to the HSTS header                               |
| `SECURE_HSTS_PRELOAD`            | `boolean`         | `false`         | Appends `preload` to the HSTS header                                         |
| `SECURE_CONTENT_TYPE_NOSNIFF`    | `boolean`         | `true`          | Sets `X-Content-Type-Options: nosniff`                                       |
| `SECURE_REFERRER_POLICY`         | `string \| false` | `"same-origin"` | Sets `Referrer-Policy` header (set to `false` to omit)                       |
| `X_FRAME_OPTIONS`                | `string \| false` | `"DENY"`        | Sets `X-Frame-Options` header (`"DENY"`, `"SAMEORIGIN"`, or `false` to omit) |

### CORS & CSRF Configuration

| Setting / Constant | Source                        | Default                 | Description                                                                               |
| ------------------ | ----------------------------- | ----------------------- | ----------------------------------------------------------------------------------------- |
| `CORS_ORIGINS`     | `settings` (`globalSettings`) | `[]`                    | Allowed CORS origins list, commonly passed to `corsMiddleware({ origins: CORS_ORIGINS })` |
| `CSRF_COOKIE_NAME` | `@alexi/core/middleware`      | `"csrftoken"`           | Default CSRF cookie name constant                                                         |
| `CSRF_HEADER_NAME` | `@alexi/core/middleware`      | `"X-CSRFToken"`         | Default CSRF request header constant                                                      |
| `CSRF_FIELD_NAME`  | `@alexi/core/middleware`      | `"csrfmiddlewaretoken"` | Default HTML hidden input name rendered by `{% csrf_token %}`                             |

In Alexi, CSRF middleware options (cookie name, secure flag, trusted origins,
and exempt API paths) are configured explicitly when registering
`CsrfViewMiddleware` via `csrfMiddleware(options)` in `MIDDLEWARE`:

```ts
// project/settings.ts
import { corsMiddleware, csrfMiddleware } from "@alexi/core/middleware";

export const CORS_ORIGINS = ["https://app.example.com"];

export const MIDDLEWARE = [
  corsMiddleware({ origins: CORS_ORIGINS, credentials: true }),
  csrfMiddleware({
    cookieSecure: true,
    cookieSameSite: "Lax",
    trustedOrigins: ["https://app.example.com"],
    exemptPaths: [/^\/api\//],
  }),
];
```

### Email (`EMAIL_*`)

See the [Email Guide](./mail.md) for backend usage and examples.

| Setting                | Type                      | Default                 | Description                                                                              |
| ---------------------- | ------------------------- | ----------------------- | ---------------------------------------------------------------------------------------- |
| `EMAIL_BACKEND`        | `EmailBackendSpec`        | `"smtp"`                | Backend key (`"smtp"`, `"console"`, `"file"`, `"memory"`, `"dummy"`), instance, or class |
| `EMAIL_HOST`           | `string`                  | `"localhost"`           | Outgoing SMTP server hostname                                                            |
| `EMAIL_PORT`           | `number`                  | `587`                   | SMTP server port                                                                         |
| `EMAIL_HOST_USER`      | `string`                  | `""`                    | SMTP authentication username                                                             |
| `EMAIL_HOST_PASSWORD`  | `string`                  | `""`                    | SMTP authentication password                                                             |
| `EMAIL_USE_TLS`        | `boolean`                 | `false`                 | Enable STARTTLS upgrade (mutually exclusive with `EMAIL_USE_SSL`)                        |
| `EMAIL_USE_SSL`        | `boolean`                 | `false`                 | Enable implicit TLS (mutually exclusive with `EMAIL_USE_TLS`)                            |
| `EMAIL_TIMEOUT`        | `number \| undefined`     | `undefined`             | SMTP connection timeout in milliseconds                                                  |
| `DEFAULT_FROM_EMAIL`   | `string`                  | `"webmaster@localhost"` | Default `From` address for `sendMail()` and `EmailMessage`                               |
| `SERVER_EMAIL`         | `string`                  | `"root@localhost"`      | `From` address for `mailAdmins()` and `mailManagers()`                                   |
| `EMAIL_SUBJECT_PREFIX` | `string`                  | `"[Alexi] "`            | Subject prefix for `mailAdmins()` and `mailManagers()`                                   |
| `ADMINS`               | `Array<[string, string]>` | `[]`                    | `[name, email]` pairs notified by `mailAdmins()`                                         |
| `MANAGERS`             | `Array<[string, string]>` | `[]`                    | `[name, email]` pairs notified by `mailManagers()`                                       |
| `EMAIL_FILE_PATH`      | `string`                  | `"/tmp/alexi-messages"` | Output directory for `FileEmailBackend`                                                  |

### Static Files, Media & Bundler (`STATIC_*`, `MEDIA_*`, `ASSETFILES_DIRS`)

| Setting            | Type                    | Default      | Description                                                                  |
| ------------------ | ----------------------- | ------------ | ---------------------------------------------------------------------------- |
| `STATIC_URL`       | `string`                | `"/static/"` | URL prefix for serving static files (should end with `/`)                    |
| `STATIC_ROOT`      | `string`                | `"./static"` | Output directory populated by `manage.ts collectstatic`                      |
| `STATICFILES_DIRS` | `string[]`              | `[]`         | Extra directories searched by `FileSystemFinder` / `collectstatic`           |
| `MEDIA_URL`        | `string`                | `"/media/"`  | URL prefix for user-uploaded media files (should end with `/`)               |
| `MEDIA_ROOT`       | `string`                | `""`         | Filesystem directory for media uploads (served automatically by `runserver`) |
| `ASSETFILES_DIRS`  | `AssetfilesDirConfig[]` | `undefined`  | Frontend & Service Worker TypeScript entrypoints bundled by `@alexi/bundler` |

## Related Guides

- [Deployment Guide](../deployment.md)
- [Middleware](../middleware/middleware.md)
- [Email (`@alexi/core/mail`)](./mail.md)
- [Bundler (`@alexi/bundler`)](../bundler.md)
- [Management Commands (`check --deploy`)](./management.md)
