# Alexi Framework — Agent & Contributor Guidelines

> **CRITICAL GUARDRAILS — READ FIRST**
>
> 1. **Integration branch only (`develop`):** ALL upcoming release architecture,
>    feature, refactoring, and fix work MUST happen on the **`develop`**
>    integration branch (and short-lived feature/fix branches created from
>    `develop` with PRs targeting `develop`).
> 2. **NEVER touch `main`:** Do NOT commit to, push to, merge into, or open PRs
>    targeting `main`. `main` holds the current production release.
> 3. **NEVER publish to JSR:** Do NOT run `deno publish`, do NOT create release
>    tags (`v*`) or GitHub Releases, and do NOT bump/sync release versions.
>    Releases are cut strictly from `main` via
>    `.github/workflows/release-prepare.yml` and
>    `.github/workflows/publish.yml`.

---

## 1. Mission & Target Architecture

Alexi (`v0.60.0+`) is a **Django-aligned full-stack framework for Deno, written
in TypeScript**, running across Server (Deno / Deno Deploy), Browser / Service
Worker, and Native Desktop (`deno desktop`).

See [docs/architecture.md](./docs/architecture.md) for the full architecture
specification and phased migration roadmap.

### Django-Style JSR Package Structure

Instead of 15 tightly coupled micro-packages with inverted layering, Alexi
follows Django's own ecosystem split: **one pure-TypeScript batteries-included
core package (`@alexi/core`)**, plus **separate packages only for DRF,
heavy/native drivers, Cloudflare Workers adapters, build tooling, and project
scaffolding** (7 packages total).

| Package                    | Django Ecosystem Equivalent   | Contents / Role                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`@alexi/core`**          | `django` (core + `contrib.*`) | Pure TS (`@std/path` only — **zero FFI/npm deps**). Subpath exports: `/conf`, `/apps`, `/urls`, `/http`, `/middleware`, `/db` (ORM, migrations, DenoKV/IndexedDB/REST), `/views` (CBVs + DTL engine), `/forms`, `/mail`, `/storage` (Filesystem, Memory, S3, Firebase), `/auth`, `/admin`, `/staticfiles` (finders, `collectstatic`, middleware), `/management`. |
| **`@alexi/restframework`** | `djangorestframework`         | `APIView`, `GenericAPIView`, `ViewSet`, `ModelViewSet`, `ReadOnlyModelViewSet`, `Serializer`, `ModelSerializer`, `DefaultRouter`/`SimpleRouter`, auth, permissions, throttling, pagination, filters, versioning, renderers.                                                                                                                                      |
| **`@alexi/db-postgres`**   | `psycopg`                     | PostgreSQL ORM backend & migration schema editor (`npm:pg`).                                                                                                                                                                                                                                                                                                     |
| **`@alexi/db-sqlite`**     | SQLite native driver          | SQLite ORM backend & migration schema editor (`@db/sqlite` FFI).                                                                                                                                                                                                                                                                                                 |
| **`@alexi/cloudflare`**    | Cloud platform adapters       | Pure-TS Cloudflare Workers adapters (starting with D1 ORM backend & async schema editor via `@alexi/cloudflare/d1`).                                                                                                                                                                                                                                             |
| **`@alexi/bundler`**       | `django-vite` / asset bundler | `esbuild` + `esbuild-deno-loader` client/SW bundling (`ASSETFILES_DIRS`, `bundle` command).                                                                                                                                                                                                                                                                      |
| **`@alexi/create`**        | `django-admin startproject`   | Project scaffolding CLI.                                                                                                                                                                                                                                                                                                                                         |

### Architectural Invariants

1. **`@alexi/core` stays 100% pure TypeScript:** Never add `npm:pg`,
   `@db/sqlite`, `esbuild`, or other FFI/native dependencies to `@alexi/core`.
   It must run cleanly on Deno Deploy and in Browser/Service Workers.
2. **No circular package dependencies:** Every external package depends downward
   on `@alexi/core` (and `@alexi/restframework` may only depend on
   `@alexi/core`).
3. **Single source of truth for settings (`@alexi/core/conf`):** No parallel
   settings registries, no `globalThis.__alexi*` hacks, no hardcoded
   key-stripping subsets. Subsystems read settings lazily from `conf` or
   initialize via `AppConfig.ready()`.
4. **Central `AppRegistry` (`@alexi/core/apps`):** Two-phase startup — load &
   register all `INSTALLED_APPS` first, then run every `AppConfig.ready()` hook.
   Apps contribute commands, templates, and admin registrations cleanly without
   global side-effect leaks.
5. **Single `Request` context mechanism:** Unify per-request state via one
   `WeakMap<Request, RequestContext>` in `@alexi/core/http` (no duplicate
   auth/core stores).
6. **Django middleware contract:** Instantiate `BaseMiddleware` subclasses
   **once at startup**, support `processView` and `processException`, and
   propagate modified `Request` objects through `next(req)`.

---

## 2. Django Fidelity vs. Intentional TS/Isomorphic Choices

### Follow Django Closely

- **Security by default:** Auto-escape DTL `{{ var }}` output; CSRF middleware +
  `{% csrf_token %}`; cryptographic JWT verification on server (never fall back
  to unverified decode); explicit admin/permission checks; path-traversal
  protection (`safeJoin`) in storage and static/media serving; strip `Bcc` from
  MIME headers.
- **ORM semantics:** Compound `Q` expression trees, context-bound `atomic()`
  with savepoints, consistent table naming, real `OnDelete` enforcement, real
  `STORAGES` configuration (Django 4.2+ dict), working `ModelMeta` (`ordering`,
  `indexes`, `uniqueTogether`).
- **DRF semantics:** `APIView` → `GenericAPIView` → `GenericViewSet` →
  `ModelViewSet` / `ReadOnlyModelViewSet` (never let read-only inherit write
  methods!); strict `performAuthentication` → `checkPermissions` →
  `checkThrottles` pipeline order; `APIException` hierarchy + `status`
  constants.
- **Admin:** Real `admin.site` singleton + `admin.ts` autodiscovery; every
  `ModelAdmin` hook actually wired; rendered via `@alexi/core/views` templates
  and authenticated via `@alexi/core/auth` (no copy-pasted auth/URL resolver).

### Keep These Intentional TypeScript / Isomorphic Adaptations

- Instance `Field<T>` objects with `.get()` / `.set()` for static type safety.
- Explicit `await qs.fetch()` (async-first I/O).
- Direct TypeScript imports in settings: `INSTALLED_APPS = [AppConfig, ...]`,
  `ROOT_URLCONF = () => import(...)`, `AUTH_USER_MODEL = UserModel`, and
  pre-constructed backend instances in `DATABASES` / `STORAGES` so esbuild can
  tree-shake server backends from Service Worker bundles.
- Native Web Fetch `Request` / `Response` and `WeakMap<Request, ...>`
  side-channel (isomorphic across Deno + Service Workers).
- `MemoryTemplateLoader` + `FilesystemTemplateLoader` chain for offline-first
  Service Workers.

---

## 3. Coding & Naming Conventions

- **Filenames:** Lowercase `snake_case.ts`; unit tests use `*_test.ts` (never
  `*.test.ts`).
- **TypeScript public APIs:** Use consistent **`camelCase`** for methods,
  properties, and options across all packages (e.g., `asView()`,
  `serializerClass`, `permissionClasses`, `filterBackends`, `lookupField`,
  `static meta`). Do not introduce mixed `snake_case` vs `camelCase` on the same
  class.
- **Settings constants:** Django-style **`UPPER_SNAKE_CASE`** (`DEBUG`,
  `SECRET_KEY`, `INSTALLED_APPS`, `MIDDLEWARE`, `DATABASES`, `STORAGES`,
  `TEMPLATES`, `AUTH_USER_MODEL`, `ROOT_URLCONF`, `ALLOWED_HOSTS`).
- **No dead code or silent stubs:** Do not declare unimplemented options/hooks
  that silently no-op or throw placeholder errors. Either implement and test
  them, or omit them until ready.
- **No `PRAGMA writable_schema=ON`** or test-only hacks in production backend
  connection code.

---

## 4. Working Workflow (Agents & Humans)

### Branching & Pull Requests

```bash
# Always start from up-to-date develop integration branch
git checkout develop
git pull origin develop
git checkout -b feat/<short-topic>

# Open PR strictly against develop
gh pr create --base develop --title "..." --body "..."
```

- Every PR should be focused, tied to an issue/phase in `docs/architecture.md`,
  and strictly target `develop`.
- Never merge into `main`. Never force-push `develop` or `main`.

### Mandatory Verification Before Commit / PR

Run these from the repository root and confirm they pass:

```bash
deno fmt --check
deno lint
deno task test:unit
```

Run `deno task test:e2e` and/or `deno task test:admin:e2e` whenever modifying
`@alexi/create`, `@alexi/admin`, views/templates, or HTTP bootstrapping.

### Documentation Hygiene

- Keep `docs/architecture.md` updated as architecture milestones complete.
- Never leave outdated JSDoc snippets or unexported paths in `deno.json`.
- Do not add stray artifacts, crash dumps, or external agent skill directories
  (`.opencode/`, etc.) to the repository.
