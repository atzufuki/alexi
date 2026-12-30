# Django vs Alexi Comparison

This document compares **Alexi (0.60+)** with **Django 5.x** (and Django REST
Framework), highlighting parity, intentional TypeScript/isomorphic adaptations,
and features unique to each ecosystem.

## Overview

| Aspect              | Django                        | Alexi                                                     |
| ------------------- | ----------------------------- | --------------------------------------------------------- |
| **Language**        | Python                        | TypeScript                                                |
| **Runtime**         | Python (CPython, PyPy)        | Deno / Deno Deploy / Browser Service Workers              |
| **Architecture**    | MVT (Model-View-Template)     | MVT + unified pure-TS core (`@alexi/core`)                |
| **Package Manager** | pip / PyPI                    | `deno add` / JSR                                          |
| **Type System**     | Dynamic (optional type hints) | Static strict TypeScript                                  |
| **API Naming**      | `snake_case`                  | `camelCase` (`UPPER_SNAKE_CASE` for settings)             |
| **Targets**         | Server-side web apps          | Server, Edge, Browser/SW, Native Desktop (`deno desktop`) |

---

## Core Feature Parity

### ORM & Database (`@alexi/core/db`, `@alexi/postgres`, `@alexi/sqlite`)

| Feature                             | Django | Alexi | Notes                                                                                                                                       |
| ----------------------------------- | ------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Model definitions & fields          | ✅     | ✅    | `AutoField`, `CompositePrimaryKey` (Django 5.2), `CharField`, `UUIDField`, `ForeignKey`, `ManyToManyField`, `FileField`, `ImageField`, etc. |
| `Model.meta` options                | ✅     | ✅    | `dbTable`, `ordering`, `indexes`, `uniqueTogether`, `abstract`                                                                              |
| QuerySet & Manager API              | ✅     | ✅    | `filter()`, `exclude()`, `orderBy()`, `distinct()`, `reverse()`, `first()`, `last()`, `count()`                                             |
| Field lookups (`__icontains`, etc.) | ✅     | ✅    | Same double-underscore lookup syntax                                                                                                        |
| Compound `Q` expressions            | ✅     | ✅    | `Q.and()`, `Q.or()`, `Q.not()` across SQL & NoSQL backends                                                                                  |
| `F()` expressions                   | ✅     | ✅    | Field-to-field comparisons and atomic field updates                                                                                         |
| `selectRelated()`                   | ✅     | ✅    | SQL JOIN eager loading + hydration                                                                                                          |
| `prefetchRelated()`                 | ✅     | ✅    | Batched secondary queries for reverse FKs and M2M                                                                                           |
| `ManyToManyField` through tables    | ✅     | ✅    | Auto-created junction tables + `add`/`remove`/`set`/`clear`                                                                                 |
| `OnDelete` enforcement              | ✅     | ✅    | SQL DDL + ORM `Collector` (`CASCADE`, `PROTECT`, `SET_NULL`, etc.)                                                                          |
| `annotate()` & aggregations         | ✅     | ✅    | `Count`, `Sum`, `Avg`, `Min`, `Max` with `GROUP BY`                                                                                         |
| Transactions & savepoints           | ✅     | ✅    | Context-bound `atomic()` via `AsyncLocalStorage` + `onCommit()`                                                                             |
| Migrations                          | ✅     | ✅    | `Migration` subclasses, `makemigrations`, `migrate`, `showmigrations`, `sqlmigrate`                                                         |
| JSON fixtures                       | ✅     | ✅    | `dumpdata` (`--indent`, `--output`, `--exclude`, `--natural-foreign`) & transactional `loaddata`                                            |
| System check framework              | ✅     | ✅    | `manage.ts check` (`--deploy`, `--tag`, `--fail-level`), `registerCheck()`, `SILENCED_SYSTEM_CHECKS`                                        |
| Signals                             | ✅     | ✅    | `preSave`, `postSave`, `preDelete`, `postDelete` (`@alexi/core/signals`)                                                                    |
| Model validation                    | ✅     | ✅    | `clean()` / `fullClean()`                                                                                                                   |
| Multiple databases                  | ✅     | ✅    | `DATABASES` dict + `.using()`                                                                                                               |

### Database Backends

| Backend    | Django | Alexi | Package                             |
| ---------- | ------ | ----- | ----------------------------------- |
| PostgreSQL | ✅     | ✅    | `@alexi/postgres` (`npm:pg`)        |
| SQLite     | ✅     | ✅    | `@alexi/sqlite` (`@db/sqlite`)      |
| DenoKV     | ❌     | ✅    | `@alexi/core/db/backends/denokv`    |
| IndexedDB  | ❌     | ✅    | `@alexi/core/db/backends/indexeddb` |
| REST API   | ❌     | ✅    | `@alexi/core/db/backends/rest`      |
| MySQL      | ✅     | ❌    | —                                   |
| Oracle     | ✅     | ❌    | —                                   |

### REST Framework (`@alexi/restframework`)

| Feature                           | Django REST Framework | Alexi | Notes                                                                                               |
| --------------------------------- | --------------------- | ----- | --------------------------------------------------------------------------------------------------- |
| `APIView` & `GenericAPIView`      | ✅                    | ✅    | Full lifecycle: negotiation, versioning, auth, permissions, throttles, parsers                      |
| Composable mixins                 | ✅                    | ✅    | `ListModelMixin`, `CreateModelMixin`, `RetrieveModelMixin`, `UpdateModelMixin`, `DestroyModelMixin` |
| Concrete generic views            | ✅                    | ✅    | `ListCreateAPIView`, `RetrieveUpdateDestroyAPIView`, etc.                                           |
| `GenericViewSet` / `ModelViewSet` | ✅                    | ✅    | `ReadOnlyModelViewSet` does not inherit write methods                                               |
| `Serializer` / `ModelSerializer`  | ✅                    | ✅    | Async validation, nested serializers, `FileField` upload, `static meta`                             |
| `SimpleRouter` / `DefaultRouter`  | ✅                    | ✅    | API root view, `lookupUrlKwarg`, `@action` decorator                                                |
| `APIException` & `status`         | ✅                    | ✅    | Centralized `exceptionHandler` + `HTTP_*` constants                                                 |
| Authentication                    | ✅                    | ✅    | `authenticationClasses` (`JWTAuthentication`, etc.)                                                 |
| Permissions                       | ✅                    | ✅    | `permissionClasses` + `And.of` / `Or.of` / `Not.of` combinators                                     |
| Throttling                        | ✅                    | ✅    | `throttleClasses` (`AnonRateThrottle`, `UserRateThrottle`, `ScopedRateThrottle`)                    |
| Filtering & Search                | ✅                    | ✅    | `filterBackends`: `QueryParamFilterBackend`, `OrderingFilter`, `SearchFilter`                       |
| Pagination                        | ✅                    | ✅    | `paginationClass`: `PageNumberPagination`, `LimitOffsetPagination`, `CursorPagination`              |
| Versioning                        | ✅                    | ✅    | `versioningClass`: `URLPathVersioning`, `QueryParameterVersioning`, `AcceptHeaderVersioning`        |
| Parsers & Renderers               | ✅                    | ✅    | `parserClasses` (JSON, Form, MultiPart), `rendererClasses` (JSON, CSV, XML, BrowsableAPI)           |
| OpenAPI 3.1 schema & docs         | Via `drf-spectacular` | ✅    | Built-in `SchemaGenerator`, `OpenAPIView`, `SwaggerUIView`, `ScalarDocsView`                        |

### URL Routing (`@alexi/core/urls`)

| Feature                   | Django      | Alexi                                                      | Notes                                          |
| ------------------------- | ----------- | ---------------------------------------------------------- | ---------------------------------------------- |
| `path()` / `include()`    | ✅          | ✅                                                         | Same composition model                         |
| Path converters           | `<int:id>`  | `<int:id>`, `<slug:s>`, `<uuid:pk>`, `<path:rest>` + `:id` | Both Django angle-bracket & `:param` supported |
| Regex patterns            | `re_path()` | `rePath()`                                                 | Full RegExp named-group support                |
| Named routes & namespaces | ✅          | ✅                                                         | `{ name, appName }` + `reverse()`              |
| `redirect()`              | ✅          | ✅                                                         | Returns HTTP 301 / 302 `Response`              |

### Views, Templates & Forms (`@alexi/core/views`, `@alexi/core/forms`)

| Feature                        | Django       | Alexi | Notes                                                                                                                                                                                                       |
| ------------------------------ | ------------ | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DTL template engine            | ✅           | ✅    | Auto-escaped `{{ var }}`, `{% extends %}`, `{% block %}`, `{% include %}`, `{% for %}`, `{% if %}` (with `and`/`or`/`not`/`in`), `{% with %}`, `{% url %}`, `{% static %}`, `{% csrf_token %}`, AST caching |
| Built-in template filters      | ✅           | ✅    | `escape`, `safe`, `default`, `length`, `lower`, `upper`, `title`, `date`, `truncatechars`, `join`, `json_script`, etc.                                                                                      |
| Context processors             | ✅           | ✅    | `TEMPLATES[0].OPTIONS.contextProcessors`                                                                                                                                                                    |
| Class-based views              | ✅           | ✅    | `View`, `TemplateView`, `RedirectView`, `ListView` (DB pagination), `DetailView`, `FormView`, `CreateView`, `UpdateView`, `DeleteView` via `.asView()`                                                      |
| `Http404` / `getObjectOr404()` | ✅           | ✅    | Plus `getListOr404()` in `@alexi/core/http`                                                                                                                                                                 |
| Forms & `ModelForm`            | ✅           | ✅    | Field validation, HTML widgets, `BoundField`, `ModelForm` with `static meta`                                                                                                                                |
| Offline SW template bundling   | ❌           | ✅    | `MemoryTemplateLoader` + `FilesystemTemplateLoader` chain                                                                                                                                                   |
| Real-time (SSE & WebSockets)   | Via Channels | ✅    | Built-in `SSEView`, `WebSocketView`, `websocket()` routing                                                                                                                                                  |

### Authentication, Middleware & Security (`@alexi/core/auth`, `@alexi/core/middleware`)

| Feature                                 | Django                                                 | Alexi                                     | Notes                                                                                                                       |
| --------------------------------------- | ------------------------------------------------------ | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| User models                             | `AbstractBaseUser`, `AbstractUser`, `PermissionsMixin` | ✅                                        | Same hierarchy + `AUTH_USER_MODEL`                                                                                          |
| Groups & Permissions                    | ✅                                                     | ✅                                        | `Group`, `Permission`, `PermissionsMixin`                                                                                   |
| JWT & Session auth                      | Session built-in                                       | ✅ Both built-in                          | Cryptographic JWT verification (no unverified fallback) + `login()`/`logout()`/`SessionAuthentication`                      |
| Sessions (`@alexi/core/sessions`)       | `django.contrib.sessions`                              | ✅ Built-in                               | `SessionMiddleware`, `SignedCookieSessionBackend`, `DenoKVSessionBackend`, `DatabaseSessionBackend`, `MemorySessionBackend` |
| Flash messages (`@alexi/core/messages`) | `django.contrib.messages`                              | ✅ Built-in                               | `MessageMiddleware`, `CookieStorage`, `SessionStorage`, `FallbackStorage`, `messages.*`, `messagesContextProcessor`         |
| Auth decorators                         | `@login_required`                                      | `loginRequired()`, `permissionRequired()` | Unified `RequestContext` `WeakMap`                                                                                          |
| Middleware lifecycle                    | ✅                                                     | ✅                                        | Instantiated once at startup; `processView` & `processException`                                                            |
| `SecurityMiddleware`                    | ✅                                                     | ✅                                        | `ALLOWED_HOSTS`, security headers                                                                                           |
| `CsrfViewMiddleware`                    | ✅                                                     | ✅                                        | Double-submit CSRF + `{% csrf_token %}`                                                                                     |
| `CommonMiddleware`                      | ✅                                                     | ✅                                        | `APPEND_SLASH`                                                                                                              |
| CORS / Logging / Error                  | Packages / custom                                      | ✅ Built-in                               | `corsMiddleware`, `loggingMiddleware`, `errorHandlerMiddleware`, `handler404`/`handler500`                                  |

### Admin, Mail, Storage & Static Files

| Feature                       | Django                      | Alexi | Notes                                                                                                                               |
| ----------------------------- | --------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Auto-generated Admin          | `admin.site` + autodiscover | ✅    | `admin.site` singleton, `admin.ts` autodiscovery, DTL templates, vendored HTMX                                                      |
| `ModelAdmin` hooks            | ✅                          | ✅    | `listDisplay`, `listFilter`, `searchFields`, `fieldsets`, `readonlyFields`, `actions`, `has*Permission`, `saveModel`, `deleteModel` |
| Inline admin models           | ✅                          | ✅    | `InlineModelAdmin`, `TabularInline`, `StackedInline`, HTMX "Add another", transactional `atomic()` saves, child permissions         |
| Email (`@alexi/core/mail`)    | ✅                          | ✅    | `EmailMessage`, `sendMail`, SMTP / console / file / memory / dummy backends                                                         |
| `STORAGES` (Django 4.2+)      | ✅                          | ✅    | Unified `STORAGES = { default, staticfiles }`                                                                                       |
| Storage backends              | Filesystem (+ pkgs)         | ✅    | `FileSystemStorage`, `MemoryStorage`, `S3Storage`, `FirebaseStorage`                                                                |
| Caching (`@alexi/core/cache`) | `CACHES` + `@cache_page`    | ✅    | `BaseCache`, `MemoryCache`, `DenoKVCache`, `DummyCache`, `caches`/`cache`, `cachePage`, `CacheMiddleware`, DRF throttle backing     |
| Static & Media files          | ✅                          | ✅    | `collectstatic`, finders, `StaticFilesMiddleware`, `mediaFilesMiddleware` with `safeJoin`                                           |

---

## Intentional TypeScript & Isomorphic Differences

| Concept            | Django (Python)                    | Alexi (TypeScript)                                                           |
| ------------------ | ---------------------------------- | ---------------------------------------------------------------------------- |
| Field access       | `post.title` / `post.title = "Hi"` | `post.title.get()` / `post.title.set("Hi")` (static typing)                  |
| QuerySet execution | Lazy iteration                     | Explicit `await qs.fetch()` (async-first I/O)                                |
| Public API casing  | `as_view()`, `serializer_class`    | `asView()`, `serializerClass`, `static meta` (`camelCase`)                   |
| Settings imports   | String dotted paths (`"myapp"`)    | Direct TS imports (`INSTALLED_APPS = [MyAppConfig]`) for tree-shaking        |
| Request / Response | `HttpRequest` / `HttpResponse`     | Native Web Fetch `Request` / `Response` + `WeakMap<Request, RequestContext>` |
| Pre-built backends | Engine path strings in `DATABASES` | Backend instances in `DATABASES` / `STORAGES` (esbuild tree-shakable)        |

---

## Quick Import Mapping for Django Developers

| Django Import                                           | Alexi Equivalent                                                                                                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `django.conf.settings`                                  | `settings` (default export) from `@alexi/core/conf`                                                                                                                   |
| `django.apps.apps` / `AppConfig`                        | `apps`, `AppConfig` from `@alexi/core/apps`                                                                                                                           |
| `django.db.models`                                      | `Model`, `Manager`, fields, `Q`, `F`, `atomic` from `@alexi/core/db`                                                                                                  |
| `django.urls` (`path`, `re_path`, `include`, `reverse`) | `path`, `rePath`, `include`, `reverse` from `@alexi/core/urls`                                                                                                        |
| `django.http` (`Http404`, `redirect`, `render`)         | `Http404` from `@alexi/core/exceptions`; `redirect`, `render`, `getObjectOr404` from `@alexi/core/http`                                                               |
| `django.views.generic`                                  | `View`, `TemplateView`, `ListView`, `DetailView`, `FormView`, `CreateView`, `UpdateView`, `DeleteView` from `@alexi/core/views`                                       |
| `django.forms`                                          | `Form`, `ModelForm`, fields, widgets from `@alexi/core/forms`                                                                                                         |
| `django.contrib.auth`                                   | `AbstractUser`, `Group`, `Permission`, `AuthenticationMiddleware`, `login`, `logout` from `@alexi/core/auth`                                                          |
| `django.contrib.sessions`                               | `SessionMiddleware`, `getSession`, `SignedCookieSessionBackend`, `DenoKVSessionBackend`, `DatabaseSessionBackend`, `MemorySessionBackend` from `@alexi/core/sessions` |
| `django.contrib.messages`                               | `MessageMiddleware`, `messages`, `getMessages`, `CookieStorage`, `SessionStorage`, `FallbackStorage`, `messagesContextProcessor` from `@alexi/core/messages`          |
| `django.contrib.admin`                                  | `admin`, `AdminSite`, `ModelAdmin`, `InlineModelAdmin`, `TabularInline`, `StackedInline`, `register` from `@alexi/core/admin`                                         |
| `django.core.mail`                                      | `sendMail`, `EmailMessage` from `@alexi/core/mail`                                                                                                                    |
| `django.core.files.storage`                             | `Storage`, `storages`, `getStorage` from `@alexi/core/storage`; backends from `@alexi/core/storage/backends/*`                                                        |
| `django.core.cache`                                     | `BaseCache`, `MemoryCache`, `DenoKVCache`, `DummyCache`, `caches`, `cache`, `cachePage`, `CacheMiddleware` from `@alexi/core/cache`                                   |
| `rest_framework`                                        | `APIView`, `GenericAPIView`, `ModelViewSet`, `ModelSerializer`, `DefaultRouter` from `@alexi/restframework`                                                           |
| `django.core.checks`                                    | `registerCheck`, `runChecks`, `CheckMessage`, `Tags`, `CheckCommand` from `@alexi/core/management`                                                                    |
| `django.test.Client`                                    | `TestClient` from `@alexi/core/test`                                                                                                                                  |
| `python manage.py <cmd>`                                | `deno run -A --unstable-kv manage.ts <cmd>`                                                                                                                           |
