# Alexi (v0.60.0+) — Django-Aligned Architecture & Migration Plan

> **Branch Policy:** All pre-release architecture work takes place exclusively
> on the **`develop`** integration branch and PRs targeting **`develop`** (Git
> Flow). `main` remains untouched (production release), and **no JSR releases**
> are published until `v0.60.0` is complete and explicitly approved.

---

## 1. Why the v0.60.0 Architecture Overhaul? (Audit Summary)

An architectural audit of `v0.53.6` identified that splitting the framework core
across 15 interdependent JSR packages with `@alexi/core` placed at **Layer 3**
(above `db`, `middleware`, `storage`, `mail`, `views`, `auth`, `restframework`)
created structural friction against Django's architecture:

- Because JSR forbids circular package dependencies and `@alexi/core` imported
  `db`, `storage`, `mail`, `views`, `urls`, and `middleware`, none of those
  packages could import `settings` (`conf`), `apps`, `exceptions`, `signals`, or
  `BaseCommand`.
- This forced widespread workarounds: a production layer violation
  (`@alexi/auth` → `@alexi/core`), runtime mutable state leaked into
  `@alexi/types`, migration commands evicted from `@alexi/db`, two divergent
  settings registries (`core/conf.ts` vs `core/management/config.ts`),
  `globalThis` hacks in `@alexi/mail`, and copy-pasted JWT auth + URL routing
  inside `@alexi/admin`.
- Alongside layering friction, multiple pre-refactor remnants and P0
  security/correctness bugs accumulated across `auth`, `admin`, `views`, `db`,
  `restframework`, `mail`, `storage`, and `create`.

---

## 2. Target JSR Package Architecture

An audit of external dependencies confirmed that **the entire Django-equivalent
core is 100% pure TypeScript** (only `@std/path`). Only 3 external dependencies
are heavy/native: `npm:pg`, `@db/sqlite`, and `esbuild`. Native desktop
packaging is handled directly by Deno 2.9+'s built-in `deno desktop` without a
separate host package.

Alexi (`v0.60.0+`) therefore mirrors Django's own ecosystem split across **6
packages**:

```
┌────────────────────────────────────────────────────────────────────┐
│  @alexi/core  (Pure TypeScript, @std/path only — ZERO FFI / npm)   │
│                                                                    │
│  ./conf          settings proxy, global defaults, STORAGES         │
│  ./apps          AppConfig, central AppRegistry (two-phase ready)  │
│  ./exceptions    Http404, ImproperlyConfigured, SuspiciousOp, ...  │
│  ./signals       preSave, postSave, preDelete, postDelete, ...     │
│  ./http          RequestContext (unified WeakMap), HttpResponse,   │
│                  redirect(), render(), getObjectOr404()            │
│  ./urls          path(), rePath(), include(), reverse(), converters│
│  ./middleware    BaseMiddleware, Security, CSRF, CORS, Common,     │
│                  Logging, ErrorHandler                             │
│  ./management    BaseCommand, ManagementUtility, runserver,        │
│                  migrate, makemigrations, flush, sqlmigrate,       │
│                  createsuperuser, collectstatic, startapp, test    │
│  ./db            Model, Manager, QuerySet, Q/F expressions,        │
│                  migrations, DenoKV / IndexedDB / REST backends    │
│  ./views         View, TemplateView, ListView, DetailView,         │
│                  FormView, Create/Update/DeleteView, DTL engine    │
│  ./forms         Form, ModelForm, validation, widgets              │
│  ./mail          EmailMessage, sendMail, SMTP/console/file/memory  │
│  ./storage       Storage, FileSystemStorage, MemoryStorage,        │
│                  S3Storage, FirebaseStorage                        │
│  ./cache         BaseCache, MemoryCache, DenoKVCache, DummyCache,  │
│                  CACHES/caches/cache, cachePage, CacheMiddleware   │
│  ./auth          AbstractBaseUser, AbstractUser, PermissionsMixin, │
│                  Group/Permission, JWT + Session auth, middleware  │
│  ./sessions      SessionMiddleware, SignedCookie/DenoKV/DB/Memory, │
│                  login(), logout(), SessionAuthentication          │
│  ./messages      MessageMiddleware, Cookie/Session/FallbackStorage,│
│                  messages.*, messagesContextProcessor              │
│  ./admin         AdminSite, admin.site, ModelAdmin, autodiscover,  │
│                  @alexi/core/views templates, @alexi/core/auth     │
│  ./staticfiles   Finders, StaticFilesStorage, middleware,          │
│                  collectstatic (NO esbuild dependency)             │
└────────────────────────────────────────────────────────────────────┘
          ▲               ▲               ▲               ▲
          │               │               │               │
┌─────────┴────────┐ ┌────┴─────┐ ┌───────┴───────┐ ┌─────┴──────────┐
│ @alexi/          │ │ DB       │ │ @alexi/       │ │ Scaffolding    │
│ restframework    │ │ Drivers  │ │ bundler       │ │ CLI            │
│                  │ │          │ │               │ │                │
│ APIView,         │ │ db-      │ │ esbuild +     │ │ @alexi/create  │
│ GenericViewSet,  │ │ postgres │ │ deno-loader   │ │                │
│ ModelViewSet,    │ │ (npm:pg) │ │ (ASSETFILES_  │ │ minimal, api,  │
│ ReadOnlyModelVS, │ │          │ │  DIRS, bundle │ │ posts presets  │
│ Serializers,     │ │ db-      │ │  command)     │ │                │
│ Routers, Auth,   │ │ sqlite   │ │               │ │                │
│ Permissions, ... │ │ (FFI)    │ │               │ │                │
└──────────────────┘ └──────────┘ └───────────────┘ └────────────────┘
```

### Key Benefits

- **Zero circular dependencies & zero layer violations** — internal modules
  inside `@alexi/core` share `conf`, `apps`, `exceptions`, `signals`, `http`,
  `urls`, `views`, and `auth` directly, just like Python's `django` package.
- **100% Deno Deploy & Service Worker safe core** — Deno/JSR only loads imported
  subpaths, and native/FFI/bundler packages (`pg`, `sqlite`, `esbuild`) stay
  isolated in opt-in packages.
- **Dramatically simpler DX & releases** — typical apps depend on `@alexi/core`
  (+ `@alexi/restframework` if building APIs) instead of synchronizing 12–15 JSR
  packages.

---

## 3. Phased Migration & Remediation Roadmap

### Phase 0 — Integration Branch & Workspace Setup _(Complete)_

- [x] Create `develop` integration branch from `main` (originally `v2`, renamed
      to `develop` following Git Flow).
- [x] Remove legacy `.opencode/` skills and old `AGENTS.md`.
- [x] Author updated `AGENTS.md` and `docs/architecture.md`.
- [ ] _(Maintainer with `workflows` scope)_ Add `develop` to
      `.github/workflows/test.yml` triggers and update
      `.github/workflows/publish.yml` for the 6-package layout.

---

### Phase 1 — P0 Security & Data-Correctness Fixes

Fix every critical security bypass and silent data-corruption bug first (with
regression tests for every single item):

1. **Auth & Admin Security (`auth`, `admin`)**
   - Remove unverified `?? decodeToken(token)` server fallback in
     `AuthenticationMiddleware` and `decorators.ts` (explicit browser/SW mode
     flag only).
   - Enforce `authResult.isAdmin` in all admin views (`dashboard`, `changelist`,
     `changeform`, `delete`).
   - Add `tokenType: "access" | "refresh"` claim in `createTokenPair()` so
     refresh tokens cannot be used as access tokens; read `conf.SECRET_KEY`
     first; fix UTF-8 `base64UrlDecode`.
   - Stop copying JWT into `localStorage` via `X-Admin-Token` header; require
     `POST` for admin logout; prevent protocol-relative `?next=//evil.com` open
     redirects; respect `AdminSite.urlPrefix` in cookie `Path`.
2. **Templates Auto-Escaping & CSRF (`views`, `middleware`, `admin`)**
   - Auto-escape `{{ var }}` output by default in DTL renderer (with `safe`
     filter / `markSafe()` and `{% autoescape off %}`).
   - Implement `CsrfViewMiddleware` + `{% csrf_token %}` tag and enforce CSRF
     validation on all admin POST forms.
   - Stop leaking raw template stack traces when `DEBUG = false`.
3. **Storage & Media Path Traversal (`storage`, `staticfiles`, `create`)**
   - Enforce `safeJoin()` / containment checks rejecting `..` segments in
     `FileSystemStorage` and `StaticFilesMiddleware`.
   - Replace scaffolded unsafe `uploadsView` in `@alexi/create` with
     `MEDIA_ROOT`/`MEDIA_URL` middleware.
4. **REST Framework Security & Pipeline (`restframework`)**
   - Break `ReadOnlyModelViewSet extends ModelViewSet` so read-only viewsets
     never expose `POST`/`PUT`/`PATCH`/`DELETE`.
   - Fix `ViewSet.asView()` pipeline order to run `performAuthentication` →
     `checkPermissions` → `checkThrottles`.
   - Fix `And.of` / `Or.of` / `Not.of` permission composition so they return
     valid `PermissionClass` constructors.
5. **ORM Data-Correctness (`db`)**
   - Implement expression-tree compilation for compound `Q` (`_children` for
     `.or()`/`.and()`/`not`) across SQL and NoSQL backends so `Q.or()` never
     silently matches all rows.
   - Fix `getFieldOptions()` across all 4 SQL schema editors to read
     `field.options.*` (generating real `NOT NULL`, `UNIQUE`, `DEFAULT`,
     `PRIMARY KEY`, `DecimalField` precision/scale).
   - Unify default table naming between `Model.getTableName()` and SQL query
     builders.
   - Fix double-negation in `QuerySet.reverse()` / `.last()` on SQL backends.
   - Fix `Model.save()` to use `_persisted` (not `pk == null`, fixing UUID PKs)
     and stop hardcoding `"id"` across backends.
   - Fix `fromDB()` hydration order (assign `_backend` before `fromDB()`),
     `partialUpdate()` FK column mapping, `bulkUpdate()` `fields` handling,
     `distinct()` without args, and `exclude({ a, b })` De Morgan semantics.
6. **Mail & Production Entrypoint (`mail`, `core`, `create`)**
   - Strip `Bcc:` from emitted RFC 2822 MIME headers; fix SMTP `_openedByUs`
     socket leak; fix binary/UTF-8 attachment base64 encoding.
   - Fix `getHttpApplication()` / `http.ts` to auto-bootstrap settings from
     `ALEXI_SETTINGS_MODULE` (or explicit settings export) so
     `deno serve project/http.ts` works out of the box.

---

### Phase 2 — JSR Package Consolidation (`@alexi/core` + Addon Packages) _(Complete)_

Restructure the monorepo to the target 6-package graph:

1. **Consolidate core into `src/core/` (`@alexi/core`)**
   - [x] Merge `types`, `urls`, `middleware`, `db` (core +
         DenoKV/IndexedDB/REST), `views`, `mail`, `storage`, `auth`, `admin`,
         and `staticfiles` (non-bundler parts) as internal modules with clean
         subpath exports in `src/core/deno.jsonc` (plus `./apps`,
         `./exceptions`, `./signals`, `./http`).
   - [x] Delete `onAppRegistered` global state hack from `types`, delete
         `globalThis.__alexiMailSettings`, delete admin's copy-pasted JWT & URL
         resolver.
2. **Extract isolated heavy/native packages**
   - [x] `src/db-postgres/` (`@alexi/db-postgres` — `npm:pg`)
   - [x] `src/db-sqlite/` (`@alexi/db-sqlite` — `@db/sqlite`)
   - [x] `src/bundler/` (`@alexi/bundler` — `esbuild` + `esbuild-deno-loader`,
         `bundle` command + bundler-enabled `runserver`)
   - [x] Keep `src/restframework/` (`@alexi/restframework`) and `src/create/`
         (`@alexi/create`) depending strictly downward on `@alexi/core` (dropped
         `@alexi/webui` and `@alexi/capacitor` in favor of Deno 2.9+'s built-in
         `deno desktop`).
3. **Update workspace root `deno.json` & CI**
   - [x] Align workspace members, `exports`, `imports`, and `deno check` tasks
         with zero missing subpaths.
   - [x] Verify `@alexi/core` has zero native/FFI/npm dependencies (`@std/path`
         only).

---

### Phase 3 — Core Runtime, Settings, Apps & Middleware Alignment _(Complete)_

Align core runtime semantics with Django:

1. **Unified Settings (`@alexi/core/conf`)**
   - [x] Eliminate `core/management/config.ts` duplicate registry; single lazy
         `settings` proxy with `global_settings` defaults.
   - [x] Replace deprecated `DEFAULT_FILE_STORAGE` with Django 4.2+
         `STORAGES = { default, staticfiles }`.
   - [x] Unify `staticfiles` storage onto `@alexi/core/storage`'s `Storage` base
         class.
   - [x] Eliminate side-effect import requirement for `EMAIL_BACKEND` (accept
         backend instance or lazy built-in loader).
2. **Central `AppRegistry` (`@alexi/core/apps`)**
   - [x] Implement `apps.populate(INSTALLED_APPS)` with strict two-phase loading
         (load all apps first, then run `await app.ready()` once with an
         `apps.ready` idempotency guard).
   - [x] Remove deprecated `() => import(...)` `INSTALLED_APPS` inconsistencies
         in `collectstatic` and `bundle`; standardize `AppConfig` exports
         everywhere.
3. **Middleware & Request Lifecycle**
   - [x] Instantiate `BaseMiddleware` subclasses **once at startup**, wire
         `processView` and `processException`, propagate
         `next(modifiedRequest)`.
   - [x] Unify `RequestContext` into a single `WeakMap<Request, RequestContext>`
         in `@alexi/core/http` (delete duplicate `_auth_store.ts`, stop
         `loginRequired` from clobbering ORM `request.user`).
   - [x] Add `SecurityMiddleware` (`ALLOWED_HOSTS`, security headers),
         `CommonMiddleware` (`APPEND_SLASH`), and `handler404`/`handler500`
         support with HTML/JSON content negotiation.
4. **URLs (`@alexi/core/urls`)**
   - [x] Add Django path converters (`<int:id>`, `<slug:slug>`, `<uuid:pk>`,
         `<path:rest>`), `rePath()`, `appName` namespaces, `reverse()` against
         active `ROOT_URLCONF` (including lazy sub-trees), and fix `redirect()`
         to return a proper HTTP 301/302 `Response`.
   - [x] Fix `ManagementUtility` CLI arg parsing, `resolveSettingsPath` `../`
         bug, `STATICFILES_DIRS` serving in `runserver`, and `runserver` `DEBUG`
         handling.

---

### Phase 4 — ORM, Migrations, DRF, Views & Admin Deep Parity

Replace stubs and unwired surfaces with real Django/DRF behavior:

1. **ORM & Migrations (`@alexi/core/db`, `@alexi/db-postgres`,
   `@alexi/db-sqlite`)** _(Complete)_
   - [x] Context-bound `atomic()` via `AsyncLocalStorage` (server) with nested
         `SAVEPOINT` support and `onCommit()`.
   - [x] Single unified `SchemaEditor` hierarchy (delete duplicate legacy schema
         editors and dead `DenoKVSchemaEditor`); enforce `OnDelete` in SQL DDL
         and ORM `Collector`; remove `PRAGMA writable_schema=ON`.
   - [x] Wire `makemigrations` `StateComparator`, fix cross-app migration
         dependency planning, transactional `_applyMigration()`, and
         backend-agnostic `cleanup()`.
   - [x] Implement `ModelMeta` (`ordering`, `indexes`, `uniqueTogether`,
         `abstract`), `selectRelated` JOIN hydration, real `prefetchRelated`,
         `ManyToManyField` through tables, `annotate()` `GROUP BY` + hydration,
         signals (`preSave`/`postSave`/`preDelete`/`postDelete`),
         `clean()`/`fullClean()`, and `F()` expressions.
2. **REST Framework (`@alexi/restframework`)** _(Complete)_
   - [x] Introduce `APIView`, `GenericAPIView`, `GenericViewSet`, real
         composable mixins, `APIException` hierarchy, centralized
         `exceptionHandler`, `status` constants, and `parserClasses` (including
         `FormParser`).
   - [x] Fix `ModelSerializer` write lifecycle (`performCreate` calls
         `serializer.save(extra)`, `ModelSerializer.update()` persists,
         `FileField` async upload + URL resolution, async validation, nested
         serializers).
   - [x] Fix `SimpleRouter` vs `DefaultRouter` hierarchy (API root +
         `lookupUrlKwarg`), `SearchFilter` multi-field `Q.or()`,
         `CursorPagination` single-query + `previous`, and
         `AcceptHeaderVersioning`.
3. **Views, Templates & Forms (`@alexi/core/views`, `@alexi/core/forms`)**
   _(Complete)_
   - [x] Add core DTL filters, `{% url %}`, `{% static %}`, `{% csrf_token %}`,
         `{% with %}`, boolean `and`/`or`/`not`/`in` in `{% if %}`, AST caching,
         and `TEMPLATES.OPTIONS.contextProcessors`.
   - [x] Add `Http404`, `getObjectOr404()` / `getListOr404()`, DB-level
         pagination in `ListView`, and foundational `Form`/`ModelForm` + editing
         CBVs (`FormView`, `CreateView`, `UpdateView`, `DeleteView`).
4. **Admin (`@alexi/core/admin`)** _(Complete)_
   - [x] Provide default `admin.site` singleton + `admin.ts` autodiscovery.
   - [x] Wire `ModelAdmin` hooks (`getQueryset`, `getSearchResults`,
         `getFilteredQueryset`, `getOrderedQueryset`, `paginate`,
         `validateForm`, `has*Permission`, `fieldsets`, `readonlyFields`,
         `saveAsNew`, `saveContinue`, custom `actions`,
         `saveModel`/`deleteModel`).
   - [x] Render admin using `@alexi/core/views` templates and authenticate using
         `@alexi/core/auth` (vendor HTMX locally instead of unpinned
         `unpkg.com`).

---

### Phase 5 — Naming Standardization, Scaffolding & Dead-Code Purge _(Complete)_

1. **Consistent `camelCase` APIs across all packages:**
   - [x] Standardize `asView()`, `static meta`, `serializerClass`,
         `authenticationClasses`, `permissionClasses`, `rendererClasses`,
         `parserClasses`, `throttleClasses`, `throttleRates`, `paginationClass`,
         `versioningClass`, `versioningConfig`, `filterBackends`,
         `partialUpdate`, and `alexiManagementCommands`.
2. **Rewrite `@alexi/create` & `startapp` for v0.60.0:**
   - [x] Generate consolidated `@alexi/core` imports, `project/urls.ts`, valid
         `Migration` subclass `0001_init.ts`, compile-friendly
         `project/http.ts`, `STORAGES`, fixed Service Worker redirects, and
         dynamic version string in `manage.ts`.
3. **Purge all legacy remnants:**
   - [x] Delete `src/core/admin/views/admin_views.ts` (793 lines), dead SPA
         `admin/index.html`, unused `static_index_html.ts`,
         `bash.exe.stackdump`, `"farmhub-sw"` references, deprecated
         `pathToFileUrl`, legacy `templateView` `templatePath` path, legacy
         web-component widget strings, and stale `@module alexi_*` / pre-0.60
         `@module` tags.
4. **Docs & Release Readiness:**
   - [x] Rewrite `README.md`, `docs/django-comparison.md`,
         `docs/getting-started.md`, `docs/tutorial.md`, `RELEASE.md`, and
         `docs/upgrading-to-0.60.md` for `v0.60.0`.
   - [ ] Only after full test/E2E verification and explicit human approval,
         merge `develop` into `main` and execute the `v0.60.0` JSR release.
