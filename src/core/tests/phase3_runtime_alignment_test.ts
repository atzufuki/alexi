/**
 * Phase 3 Core Runtime Django Alignment Tests (#466)
 *
 * Verifies:
 * 1. Unified `@alexi/core/conf` + `globalSettings` + no duplicate `management/config.ts`
 * 2. Django 4.2+ `STORAGES = { default, staticfiles }` + `StaticFilesStorage extends Storage`
 * 3. `EMAIL_BACKEND` without bare side-effect imports (keys, instances, classes)
 * 4. Central `AppRegistry` strict two-phase startup + idempotency + plain `AppConfig`
 *    in `collectstatic` & `bundle` + standardized `AppConfig` exports
 * 5. Startup-once `BaseMiddleware`, `MiddlewareNotUsed`, `processView`,
 *    `processException`, `next(modifiedRequest)`, unified `RequestContext`
 *    (no clobbering ORM `request.user`), `SecurityMiddleware`, `CommonMiddleware`,
 *    `handler404`/`handler500` with HTML/JSON content negotiation
 * 6. URL path converters (`<int>`, `<slug>`, `<uuid>`, `<path>`), `rePath()`,
 *    `appName`/`namespace`, `reverse()` against active `ROOT_URLCONF` + `lazyChildren`,
 *    HTTP 301/302 `redirect()`
 * 7. `ManagementUtility` arg parsing, `resolveSettingsPath` `../` fix, and
 *    `runserver` `STATICFILES_DIRS` & `DEBUG` handling
 *
 * @module @alexi/core/tests/phase3_runtime_alignment_test
 */

import {
  assertEquals,
  assertInstanceOf,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1";
import { Application } from "../application.ts";
import {
  getHttpApplication,
  getWorkerApplication,
} from "../get_application.ts";
import settings, {
  configureSettings,
  globalSettings,
  resetSettings,
} from "../conf.ts";
import { AppRegistry, apps } from "../apps/mod.ts";
import type { AppConfig } from "../apps/mod.ts";
import {
  BaseMiddleware,
  CommonMiddleware,
  commonMiddleware,
  MiddlewareConfig,
  SecurityMiddleware,
  securityMiddleware,
  validateHost,
} from "../middleware/mod.ts";
import type { Middleware, NextFunction } from "../middleware/mod.ts";
import { Http404, MiddlewareNotUsed } from "../exceptions/mod.ts";
import { getRequestContext, setRequestContext } from "../http/mod.ts";
import {
  AuthConfig,
  AuthenticationMiddleware,
  createTokenPair,
  getRequestUser,
  getRequestUserInstance,
  loginRequired,
  permissionRequired,
} from "../auth/mod.ts";
import { AdminConfig } from "../admin/mod.ts";
import { DbConfig } from "../db/mod.ts";
import { ViewsConfig } from "../views/mod.ts";
import { StaticfilesConfig, StaticFilesStorage } from "../staticfiles/mod.ts";
import {
  configureStorages,
  getStorage,
  resetStorage,
  Storage,
  storages,
  SuspiciousFileOperation,
} from "../storage/mod.ts";
import { FileSystemStorage } from "../storage/backends/filesystem.ts";
import { MemoryStorage } from "../storage/backends/memory.ts";
import {
  BaseEmailBackend,
  configureMailSettings,
  getConnection,
  sendMail,
} from "../mail/mod.ts";
import type { EmailMessage } from "../mail/mod.ts";
import {
  include,
  path,
  redirect,
  registerConverter,
  rePath,
  resolve,
  reverse,
  setUrlConf,
} from "../urls/mod.ts";
import {
  BaseCommand,
  loadSettings,
  ManagementUtility,
  resetConfiguration,
  resolveSettingsPath,
  success,
} from "../management/mod.ts";
import type {
  CommandOptions,
  CommandResult,
  IArgumentParser,
  IConsole,
} from "../management/mod.ts";
import { CollectStaticCommand } from "../staticfiles/commands/collectstatic.ts";
import { RunServerCommand as StaticRunServerCommand } from "../staticfiles/commands/runserver.ts";
import { BundlerConfig } from "../../bundler/mod.ts";
import { collectTemplatesFromConfig } from "../../bundler/commands/bundle.ts";
import { RestFrameworkConfig } from "../../restframework/mod.ts";

// =============================================================================
// 1. Unified @alexi/core/conf, global_settings, no key stripping
// =============================================================================

Deno.test("Phase 3 conf: globalSettings defaults apply when configuring minimal settings", () => {
  resetSettings();
  try {
    configureSettings({});

    assertEquals(settings.DEBUG, false);
    assertEquals(settings.ALLOWED_HOSTS, []);
    assertEquals(settings.APPEND_SLASH, true);
    assertEquals(settings.STATIC_URL, "/static/");
    assertEquals(settings.STATIC_ROOT, "./static");
    assertEquals(settings.MEDIA_URL, "/media/");
    assertEquals(settings.EMAIL_BACKEND, "smtp");
    assertEquals(settings.SECURE_CONTENT_TYPE_NOSNIFF, true);
    assertEquals(settings.X_FRAME_OPTIONS, "DENY");
    assertEquals(globalSettings.DEBUG, false);
  } finally {
    resetSettings();
  }
});

Deno.test("Phase 3 conf: loadSettings populates single @alexi/core/conf registry without stripping custom keys", async () => {
  const tempDir = await Deno.makeTempDir();
  resetConfiguration();
  try {
    const settingsPath = `${tempDir}/custom.settings.ts`;
    await Deno.writeTextFile(
      settingsPath,
      `
export const DEBUG = true;
export const ALLOWED_HOSTS = ["example.com"];
export const MY_CUSTOM_API_KEY = "secret-xyz-123";
export const FEATURE_FLAGS = { darkMode: true };
`,
    );

    const loaded = await loadSettings(settingsPath);
    assertEquals(loaded.DEBUG, true);
    assertEquals(settings.DEBUG, true);
    assertEquals(settings.ALLOWED_HOSTS, ["example.com"]);
    assertEquals(settings.MY_CUSTOM_API_KEY, "secret-xyz-123");
    assertEquals(settings.FEATURE_FLAGS, { darkMode: true });
    // Defaults also present
    assertEquals(settings.STATIC_URL, "/static/");
    assertEquals(settings.APPEND_SLASH, true);
  } finally {
    resetConfiguration();
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("Phase 3 conf: duplicate management/config.ts has been removed", async () => {
  const configPath = new URL("../management/config.ts", import.meta.url);
  let exists = true;
  try {
    await Deno.stat(configPath);
  } catch {
    exists = false;
  }
  assertEquals(exists, false);
});

// =============================================================================
// 2. Django 4.2+ STORAGES & StaticFilesStorage unified onto Storage
// =============================================================================

Deno.test("Phase 3 STORAGES: wires default and staticfiles aliases (both dict and direct instance styles)", async () => {
  resetStorage();
  apps.clear();
  try {
    const mediaStorage = new MemoryStorage();
    const staticStorage = new StaticFilesStorage({
      location: "./static",
      baseUrl: "/static/",
    });

    // Dict style { BACKEND: ... }
    await getWorkerApplication({
      STORAGES: {
        default: { BACKEND: mediaStorage },
        staticfiles: { BACKEND: staticStorage },
      },
    });

    assertEquals(getStorage(), mediaStorage);
    assertEquals(getStorage("default"), mediaStorage);
    assertEquals(getStorage("staticfiles"), staticStorage);
    assertEquals(storages.get("staticfiles"), staticStorage);
    assertEquals(storages.has("default"), true);
    assertEquals(storages.has("staticfiles"), true);

    // Direct instance style
    resetStorage();
    const altStorage = new MemoryStorage();
    configureStorages({
      default: altStorage,
      staticfiles: staticStorage,
    });
    assertEquals(getStorage("default"), altStorage);
    assertEquals(getStorage("staticfiles"), staticStorage);
  } finally {
    resetStorage();
    apps.clear();
  }
});

Deno.test("Phase 3 StaticFilesStorage: extends Storage/FileSystemStorage and blocks path traversal", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const storage = new StaticFilesStorage({
      location: tempDir,
      baseUrl: "/static/",
    });

    assertInstanceOf(storage, Storage);
    assertInstanceOf(storage, FileSystemStorage);

    const saved = await storage.save(
      "app/main.css",
      new Blob(["body { color: red; }"], { type: "text/css" }),
    );
    assertEquals(saved, "app/main.css");
    assertEquals(await storage.exists("app/main.css"), true);
    assertEquals(await storage.url("app/main.css"), "/static/app/main.css");

    const file = await storage.read("app/main.css");
    assertNotEquals(file, null);
    assertEquals(file!.contentType, "text/css; charset=utf-8");
    assertEquals(
      new TextDecoder().decode(file!.content),
      "body { color: red; }",
    );
    assertNotEquals(file!.etag, undefined);

    // Path traversal is blocked by Storage/FileSystemStorage safeJoin
    await assertRejects(
      () => storage.read("../../etc/passwd"),
      SuspiciousFileOperation,
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

// =============================================================================
// 3. EMAIL_BACKEND without side-effect imports (key, instance, class)
// =============================================================================

Deno.test("Phase 3 mail: built-in EMAIL_BACKEND keys work without bare side-effect imports", () => {
  // No `import "../mail/backends/..."` anywhere in this test file
  assertInstanceOf(getConnection("console"), BaseEmailBackend);
  assertInstanceOf(getConnection("dummy"), BaseEmailBackend);
  assertInstanceOf(getConnection("memory"), BaseEmailBackend);
  assertInstanceOf(getConnection("file"), BaseEmailBackend);
  assertInstanceOf(getConnection("smtp"), BaseEmailBackend);
});

Deno.test("Phase 3 mail: EMAIL_BACKEND accepts backend instance and backend class", async () => {
  const sentSubjects: string[] = [];

  class InlineBackend extends BaseEmailBackend {
    override async sendMessages(messages: EmailMessage[]): Promise<number> {
      for (const m of messages) {
        sentSubjects.push(m.subject);
      }
      return messages.length;
    }
  }

  try {
    // 1. Pre-constructed instance
    const instance = new InlineBackend();
    configureMailSettings({ EMAIL_BACKEND: instance });
    assertEquals(getConnection(), instance);
    await sendMail("Via Instance", "Hello", "a@b.com", ["c@d.com"]);

    // 2. Backend constructor class
    configureMailSettings({ EMAIL_BACKEND: InlineBackend });
    const conn = getConnection();
    assertInstanceOf(conn, InlineBackend);
    await sendMail("Via Class", "Hello", "a@b.com", ["c@d.com"]);

    assertEquals(sentSubjects, ["Via Instance", "Via Class"]);
  } finally {
    configureMailSettings(null);
  }
});

// =============================================================================
// 4. AppRegistry two-phase startup, idempotency, collectstatic/bundle AppConfig
// =============================================================================

Deno.test("Phase 3 AppRegistry: strict two-phase populate loads all apps before running any ready()", async () => {
  const registry = new AppRegistry();
  const events: string[] = [];
  let appASawAppB = false;
  let appASawAppsReady = false;
  let appASawRegistryReady = true;

  const appA: AppConfig = {
    name: "app_a",
    ready() {
      events.push("ready:a");
      appASawAppB = registry.isInstalled("app_b");
      appASawAppsReady = registry.appsReady;
      appASawRegistryReady = registry.ready;
    },
  };

  const appB: AppConfig = {
    name: "app_b",
    async ready() {
      await Promise.resolve();
      events.push("ready:b");
    },
  };

  await registry.populate([appA, appB]);

  assertEquals(
    appASawAppB,
    true,
    "appA.ready() must see appB already registered",
  );
  assertEquals(appASawAppsReady, true, "appsReady must be true during Phase 2");
  assertEquals(
    appASawRegistryReady,
    false,
    "ready must still be false until all ready() hooks finish",
  );
  assertEquals(registry.ready, true);
  assertEquals(events, ["ready:a", "ready:b"]);

  // Idempotency guard: second populate() must NOT re-run ready() hooks
  await registry.populate([appA, appB]);
  assertEquals(events, ["ready:a", "ready:b"]);
});

Deno.test("Phase 3 AppRegistry: reentrant populate() throws", async () => {
  const registry = new AppRegistry();
  const badApp: AppConfig = {
    name: "reentrant_app",
    async ready() {
      await registry.populate([]);
    },
  };

  await assertRejects(
    () => registry.populate([badApp]),
    Error,
    "not reentrant",
  );
  assertEquals(registry.ready, false);
});

Deno.test("Phase 3 AppConfig: standardized named exports exist across all packages", () => {
  const configs: AppConfig[] = [
    DbConfig,
    AuthConfig,
    AdminConfig,
    StaticfilesConfig,
    MiddlewareConfig,
    ViewsConfig,
    BundlerConfig,
    RestFrameworkConfig,
  ];

  for (const cfg of configs) {
    assertEquals(typeof cfg.name, "string");
    assertNotEquals(cfg.name.length, 0);
  }
});

Deno.test("Phase 3 collectstatic & bundle: support plain AppConfig objects in INSTALLED_APPS", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    // Create an app directory with static/ and templates/
    const appDir = `${tempDir}/src/myplainapp`;
    await Deno.mkdir(`${appDir}/static/myplainapp`, { recursive: true });
    await Deno.mkdir(`${appDir}/templates/myplainapp`, { recursive: true });
    await Deno.writeTextFile(
      `${appDir}/static/myplainapp/style.css`,
      "h1 { color: blue; }",
    );
    await Deno.writeTextFile(
      `${appDir}/templates/myplainapp/index.html`,
      "<h1>Hello</h1>",
    );

    const plainConfig: AppConfig = {
      name: "myplainapp",
      appPath: appDir,
    };

    // 1. Test bundle's collectTemplatesFromConfig with a plain AppConfig object
    const discovered = await collectTemplatesFromConfig(
      [{ APP_DIRS: true }],
      [plainConfig],
      tempDir,
    );
    assertEquals(discovered.length, 1);
    assertEquals(discovered[0].name, "myplainapp/index.html");

    // 2. Test CollectStaticCommand with a settings file containing a plain AppConfig object
    const staticRoot = `${tempDir}/collected`;
    const settingsPath = `${tempDir}/plain.settings.ts`;
    await Deno.writeTextFile(
      settingsPath,
      `
export const STATIC_ROOT = ${JSON.stringify(staticRoot)};
export const INSTALLED_APPS = [
  { name: "myplainapp", appPath: ${JSON.stringify(appDir)} },
];
`,
    );

    const cmd = new CollectStaticCommand();
    const noop = () => {};
    cmd.setConsole({ log: noop, error: noop, warn: noop, info: noop });
    (cmd as unknown as { projectRoot: string }).projectRoot = tempDir;

    const result = await cmd.run(["--settings", settingsPath, "--no-input"]);
    assertEquals(result.exitCode, 0);

    const copied = await Deno.readTextFile(
      `${staticRoot}/myplainapp/style.css`,
    );
    assertEquals(copied, "h1 { color: blue; }");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

// =============================================================================
// 5. Middleware Startup-Once, Hooks, Modified Request, RequestContext, Security, Common, Errors
// =============================================================================

Deno.test("Phase 3 middleware: BaseMiddleware instantiated ONCE at startup across multiple requests", async () => {
  let constructCount = 0;
  let callCount = 0;

  class CountingMiddleware extends BaseMiddleware {
    constructor(getResponse: NextFunction) {
      super(getResponse);
      constructCount++;
    }

    override async call(request: Request): Promise<Response> {
      callCount++;
      return await this.getResponse(request);
    }
  }

  const app = new Application({
    urls: [path("ping/", () => new Response("pong"))],
    middleware: [CountingMiddleware],
  });

  assertEquals(constructCount, 1);

  for (let i = 0; i < 5; i++) {
    const res = await app.handler(new Request("http://localhost/ping/"));
    assertEquals(res.status, 200);
    assertEquals(await res.text(), "pong");
  }

  assertEquals(
    constructCount,
    1,
    "Middleware constructor must only run once at startup",
  );
  assertEquals(callCount, 5);
});

Deno.test("Phase 3 middleware: MiddlewareNotUsed skips middleware cleanly at startup", async () => {
  let skippedCalled = false;

  class SkippedMiddleware extends BaseMiddleware {
    constructor(getResponse: NextFunction) {
      super(getResponse);
      throw new MiddlewareNotUsed("disabled");
    }

    override async call(request: Request): Promise<Response> {
      skippedCalled = true;
      return await this.getResponse(request);
    }
  }

  const app = new Application({
    urls: [path("ok/", () => new Response("ok"))],
    middleware: [SkippedMiddleware],
  });

  const res = await app.handler(new Request("http://localhost/ok/"));
  assertEquals(res.status, 200);
  assertEquals(skippedCalled, false);
});

Deno.test("Phase 3 middleware: processView runs in forward order and can short-circuit", async () => {
  const order: string[] = [];

  class MwA extends BaseMiddleware {
    override call(request: Request): Promise<Response> {
      order.push("call:A");
      return this.getResponse(request);
    }
    override processView(
      _request: Request,
      _view: unknown,
      params: Record<string, string>,
    ): Response | null {
      order.push(`processView:A:${params.id}`);
      return null;
    }
  }

  class MwB extends BaseMiddleware {
    override call(request: Request): Promise<Response> {
      order.push("call:B");
      return this.getResponse(request);
    }
    override processView(
      _request: Request,
      _view: unknown,
      params: Record<string, string>,
    ): Response | null {
      order.push(`processView:B:${params.id}`);
      if (params.id === "99") {
        return new Response("short-circuited", { status: 418 });
      }
      return null;
    }
  }

  const app = new Application({
    urls: [
      path("items/<int:id>/", (_req, params) => {
        order.push(`view:${params.id}`);
        return new Response(`item-${params.id}`);
      }),
    ],
    middleware: [MwA, MwB],
  });

  // Normal execution
  const res1 = await app.handler(new Request("http://localhost/items/7/"));
  assertEquals(res1.status, 200);
  assertEquals(order, [
    "call:A",
    "call:B",
    "processView:A:7",
    "processView:B:7",
    "view:7",
  ]);

  // Short-circuit execution
  order.length = 0;
  const res2 = await app.handler(new Request("http://localhost/items/99/"));
  assertEquals(res2.status, 418);
  assertEquals(await res2.text(), "short-circuited");
  assertEquals(order, [
    "call:A",
    "call:B",
    "processView:A:99",
    "processView:B:99",
  ]);
});

Deno.test("Phase 3 middleware: processException runs in reverse order when view throws", async () => {
  const order: string[] = [];

  class OuterMw extends BaseMiddleware {
    override call(request: Request): Promise<Response> {
      return this.getResponse(request);
    }
    override processException(
      _request: Request,
      exception: unknown,
    ): Response | null {
      order.push("exc:outer");
      if (
        exception instanceof Error && exception.message === "handled-by-outer"
      ) {
        return new Response("caught-outer", { status: 502 });
      }
      return null;
    }
  }

  class InnerMw extends BaseMiddleware {
    override call(request: Request): Promise<Response> {
      return this.getResponse(request);
    }
    override processException(
      _request: Request,
      _exception: unknown,
    ): Response | null {
      order.push("exc:inner");
      return null;
    }
  }

  const app = new Application({
    urls: [
      path("boom/", () => {
        throw new Error("handled-by-outer");
      }),
    ],
    middleware: [OuterMw, InnerMw],
  });

  const res = await app.handler(new Request("http://localhost/boom/"));
  assertEquals(res.status, 502);
  assertEquals(await res.text(), "caught-outer");
  assertEquals(order, ["exc:inner", "exc:outer"]);
});

Deno.test("Phase 3 middleware: next(modifiedRequest) propagates modified Request into downstream middleware and view", async () => {
  class HeaderInjectorMw extends BaseMiddleware {
    override call(request: Request): Promise<Response> {
      const headers = new Headers(request.headers);
      headers.set("X-Injected-Class", "yes");
      const modified = new Request(request.url, {
        method: request.method,
        headers,
      });
      return this.getResponse(modified);
    }
  }

  const fnMw: Middleware = (request, next) => {
    const headers = new Headers(request.headers);
    headers.set("X-Injected-Fn", "yes");
    const modified = new Request(request.url, {
      method: request.method,
      headers,
    });
    return next(modified);
  };

  const app = new Application({
    urls: [
      path("echo/", (req) =>
        Response.json({
          cls: req.headers.get("X-Injected-Class"),
          fn: req.headers.get("X-Injected-Fn"),
        })),
    ],
    middleware: [HeaderInjectorMw, fnMw],
  });

  const res = await app.handler(new Request("http://localhost/echo/"));
  assertEquals(await res.json(), { cls: "yes", fn: "yes" });
});

Deno.test("Phase 3 RequestContext: unified WeakMap shared by core/http and auth; loginRequired preserves ORM request.user", async () => {
  class FakeOrmUser {
    constructor(
      public readonly id: number,
      public readonly email: string,
      public readonly isAdmin: boolean,
    ) {}
    getDisplayName(): string {
      return `ORM:${this.email}`;
    }
  }

  const ormInstance = new FakeOrmUser(42, "orm@example.com", true);

  const FakeUserModel = {
    objects: {
      filter(_q: Record<string, unknown>) {
        return {
          async first() {
            return ormInstance;
          },
        };
      },
    },
  };

  let seenRequestUser: unknown;
  let seenCtxUser: unknown;
  let seenGetRequestUser: unknown;
  let seenUserInstance: unknown;

  const protectedView = loginRequired(
    permissionRequired("admin", async (req, _params) => {
      seenRequestUser = (req as unknown as { user?: unknown }).user;
      seenCtxUser = getRequestContext(req).user;
      seenGetRequestUser = getRequestUser(req);
      seenUserInstance = getRequestUserInstance(req);
      return Response.json({ ok: true });
    }),
  );

  const app = new Application({
    urls: [path("secret/", protectedView)],
    middleware: [
      AuthenticationMiddleware.configure({ userModel: FakeUserModel }),
    ],
  });

  const origSecret = Deno.env.get("SECRET_KEY");
  Deno.env.set("SECRET_KEY", "phase3-runtime-alignment-secret");
  try {
    const { accessToken } = await createTokenPair(42, "orm@example.com", true);
    const req = new Request("http://localhost/secret/", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    setRequestContext(req, { traceId: "trace-123" });

    const res = await app.handler(req);
    assertEquals(res.status, 200);
    // ORM instance was NOT clobbered by loginRequired / permissionRequired!
    assertEquals(seenRequestUser, ormInstance);
    assertInstanceOf(seenRequestUser, FakeOrmUser);
    assertEquals(seenUserInstance, ormInstance);
    // Unified WeakMap: core/http getRequestContext and auth getRequestUser return same user
    assertEquals(seenCtxUser, seenGetRequestUser);
    assertEquals(getRequestContext(req).traceId, "trace-123");
  } finally {
    if (origSecret === undefined) Deno.env.delete("SECRET_KEY");
    else Deno.env.set("SECRET_KEY", origSecret);
  }
});

Deno.test("Phase 3 SecurityMiddleware: validates ALLOWED_HOSTS and applies security headers", async () => {
  // validateHost unit checks
  assertEquals(validateHost("example.com", ["example.com"]), true);
  assertEquals(validateHost("sub.example.com", [".example.com"]), true);
  assertEquals(validateHost("example.com", [".example.com"]), true);
  assertEquals(validateHost("notexample.com", [".example.com"]), false);
  assertEquals(validateHost("anything.test", ["*"]), true);
  assertEquals(validateHost("evil.com", ["example.com"]), false);

  const app = new Application({
    urls: [path("ok/", () => new Response("ok"))],
    middleware: [
      securityMiddleware({
        allowedHosts: ["example.com", ".trusted.org"],
        hstsSeconds: 31536000,
        hstsIncludeSubdomains: true,
      }),
    ],
  });

  // Disallowed host → 400
  const badRes = await app.handler(
    new Request("http://evil.com/ok/", { headers: { Host: "evil.com" } }),
  );
  assertEquals(badRes.status, 400);

  // Allowed host (with port) + HTTPS → 200 + security headers including HSTS
  const okRes = await app.handler(
    new Request("https://api.trusted.org:8443/ok/", {
      headers: { Host: "api.trusted.org:8443" },
    }),
  );
  assertEquals(okRes.status, 200);
  assertEquals(okRes.headers.get("X-Content-Type-Options"), "nosniff");
  assertEquals(okRes.headers.get("Referrer-Policy"), "same-origin");
  assertEquals(okRes.headers.get("X-Frame-Options"), "DENY");
  assertEquals(
    okRes.headers.get("Strict-Transport-Security"),
    "max-age=31536000; includeSubDomains",
  );

  // Settings-driven SecurityMiddleware + debug localhost default
  resetSettings();
  try {
    configureSettings({ DEBUG: true, ALLOWED_HOSTS: [] });
    const debugApp = new Application({
      urls: [path("ok/", () => new Response("ok"))],
      middleware: [SecurityMiddleware],
    });
    const localRes = await debugApp.handler(
      new Request("http://127.0.0.1:8000/ok/"),
    );
    assertEquals(localRes.status, 200);
  } finally {
    resetSettings();
  }
});

Deno.test("Phase 3 CommonMiddleware: APPEND_SLASH redirects GET/HEAD 404s to trailing-slash routes", async () => {
  const app = new Application({
    urls: [
      path("about/", () => new Response("about page")),
      path("health", () => new Response("healthy")),
    ],
    middleware: [CommonMiddleware],
  });

  // Missing trailing slash on GET → 301 preserving query string
  const redirRes = await app.handler(
    new Request("http://localhost/about?ref=nav"),
  );
  assertEquals(redirRes.status, 301);
  assertEquals(redirRes.headers.get("Location"), "/about/?ref=nav");

  // Exact match without trailing slash works without redirect
  const healthRes = await app.handler(new Request("http://localhost/health"));
  assertEquals(healthRes.status, 200);
  assertEquals(await healthRes.text(), "healthy");

  // POST is NOT redirected (never discard POST body)
  const postRes = await app.handler(
    new Request("http://localhost/about", { method: "POST" }),
  );
  assertEquals(postRes.status, 404);

  // Unknown path is NOT redirected
  const missingRes = await app.handler(new Request("http://localhost/nope"));
  assertEquals(missingRes.status, 404);

  // Disabled APPEND_SLASH returns 404
  const noSlashApp = new Application({
    urls: [path("about/", () => new Response("about"))],
    middleware: [commonMiddleware({ appendSlash: false })],
  });
  const noSlashRes = await noSlashApp.handler(
    new Request("http://localhost/about"),
  );
  assertEquals(noSlashRes.status, 404);
});

Deno.test("Phase 3 error handlers: custom handler404/handler500 and HTML/JSON content negotiation", async () => {
  // 1. Custom handler404 & handler500 (including Http404 thrown inside view)
  const customApp = new Application({
    urls: [
      path("missing-item/", () => {
        throw new Http404("Item does not exist");
      }),
      path("crash/", () => {
        throw new Error("boom");
      }),
    ],
    handler404: (_req, exc) =>
      Response.json(
        { custom404: true, msg: exc instanceof Error ? exc.message : "none" },
        { status: 404 },
      ),
    handler500: () => Response.json({ custom500: true }, { status: 500 }),
  });

  const r404a = await customApp.handler(
    new Request("http://localhost/unknown/"),
  );
  assertEquals(r404a.status, 404);
  assertEquals(await r404a.json(), { custom404: true, msg: "none" });

  const r404b = await customApp.handler(
    new Request("http://localhost/missing-item/"),
  );
  assertEquals(r404b.status, 404);
  assertEquals(await r404b.json(), {
    custom404: true,
    msg: "Item does not exist",
  });

  const r500 = await customApp.handler(new Request("http://localhost/crash/"));
  assertEquals(r500.status, 500);
  assertEquals(await r500.json(), { custom500: true });

  // 2. Default HTML vs JSON content negotiation (production DEBUG=false hides stack)
  const defaultApp = new Application({
    urls: [
      path("crash/", () => {
        throw new Error("sensitive-internal-error");
      }),
    ],
    debug: false,
  });

  const html404 = await defaultApp.handler(
    new Request("http://localhost/missing/", {
      headers: { Accept: "text/html,application/xhtml+xml" },
    }),
  );
  assertEquals(html404.status, 404);
  assertStringIncludes(html404.headers.get("Content-Type") ?? "", "text/html");
  assertStringIncludes(await html404.text(), "404 Not Found");

  const html500 = await defaultApp.handler(
    new Request("http://localhost/crash/", {
      headers: { Accept: "text/html" },
    }),
  );
  assertEquals(html500.status, 500);
  assertStringIncludes(html500.headers.get("Content-Type") ?? "", "text/html");
  const htmlBody = await html500.text();
  assertStringIncludes(htmlBody, "500 Internal Server Error");
  assertEquals(htmlBody.includes("sensitive-internal-error"), false);

  const json404 = await defaultApp.handler(
    new Request("http://localhost/missing/", {
      headers: { Accept: "application/json" },
    }),
  );
  assertEquals(json404.status, 404);
  assertEquals(await json404.json(), { error: "Not Found" });
});

// =============================================================================
// 6. URLs: Path Converters, rePath, Namespaces, Active ROOT_URLCONF + lazyChildren
// =============================================================================

Deno.test("Phase 3 URLs: path converters (<int>, <slug>, <uuid>, <path>, custom)", () => {
  const view = (_req: Request, params: Record<string, string>) =>
    Response.json(params);

  registerConverter({ regex: "[0-9]{4}" }, "yyyy");

  const urlpatterns = [
    path("articles/<int:id>/", view, { name: "article-detail" }),
    path("posts/<slug:slug>/", view, { name: "post-detail" }),
    path("items/<uuid:pk>/", view, { name: "item-detail" }),
    path("files/<path:rest>", view, { name: "file-serve" }),
    path("archive/<yyyy:year>/", view, { name: "year-archive" }),
  ];

  // <int:id>
  assertEquals(resolve("/articles/42/", urlpatterns)?.params, { id: "42" });
  assertEquals(resolve("/articles/abc/", urlpatterns), null);

  // <slug:slug>
  assertEquals(resolve("/posts/hello-world_2/", urlpatterns)?.params, {
    slug: "hello-world_2",
  });
  assertEquals(resolve("/posts/hello world!/", urlpatterns), null);

  // <uuid:pk>
  const uuid = "550e8400-e29b-41d4-a716-446655440000";
  assertEquals(resolve(`/items/${uuid}/`, urlpatterns)?.params, { pk: uuid });
  assertEquals(resolve("/items/not-a-uuid/", urlpatterns), null);

  // <path:rest> (multi-segment with slashes)
  assertEquals(resolve("/files/docs/2026/report.pdf", urlpatterns)?.params, {
    rest: "docs/2026/report.pdf",
  });

  // Custom converter <yyyy:year>
  assertEquals(resolve("/archive/2026/", urlpatterns)?.params, {
    year: "2026",
  });
  assertEquals(resolve("/archive/26/", urlpatterns), null);

  // reverse() with converters + validation
  assertEquals(
    reverse("article-detail", { id: 42 }, urlpatterns),
    "/articles/42/",
  );
  assertEquals(
    reverse("file-serve", { rest: "a/b/c.txt" }, urlpatterns),
    "/files/a/b/c.txt",
  );
  assertThrows(
    () => reverse("article-detail", { id: "not-an-int" }, urlpatterns),
    Error,
    "does not match converter 'int'",
  );
});

Deno.test("Phase 3 URLs: rePath() supports RegExp, string, JS and Python named groups, and reverse()", () => {
  const view = (_req: Request, params: Record<string, string>) =>
    Response.json(params);

  const urlpatterns = [
    rePath(/^articles\/(?<year>[0-9]{4})\/$/, view, { name: "re-year" }),
    rePath("^events/(?P<year>[0-9]{4})/(?P<month>[0-9]{2})/$", view, {
      name: "re-month",
    }),
  ];

  assertEquals(resolve("/articles/2026/", urlpatterns)?.params, {
    year: "2026",
  });
  assertEquals(resolve("/articles/26/", urlpatterns), null);

  assertEquals(resolve("/events/2026/11/", urlpatterns)?.params, {
    year: "2026",
    month: "11",
  });

  assertEquals(
    reverse("re-year", { year: 2026 }, urlpatterns),
    "/articles/2026/",
  );
  assertEquals(
    reverse("re-month", { year: 2026, month: "05" }, urlpatterns),
    "/events/2026/05/",
  );
});

Deno.test("Phase 3 URLs: appName namespaces, nested namespaces, active ROOT_URLCONF, and lazyChildren reverse()", async () => {
  const view = () => new Response("ok");

  const blogModule = {
    appName: "blog",
    urlpatterns: [
      path("", view, { name: "index" }),
      path("<int:id>/", view, { name: "detail" }),
    ],
  };

  let dynamicAdded = false;
  const lazyPattern = {
    pattern: "dynamic/",
    lazyChildren: () =>
      dynamicAdded
        ? [path("users/<int:pk>/", view, { name: "user-change" })]
        : [path("", view, { name: "dyn-index" })],
    appName: "admin",
    namespace: "admin",
  };

  const rootPatterns = [
    path("blog/", include(blogModule)),
    path("news/", include(blogModule, "news")),
    path("v1/", include([path("blog/", include(blogModule))], "v1")),
    lazyPattern,
  ];

  // Resolve checks namespace/appName/viewName
  const matched = resolve("/v1/blog/12/", rootPatterns);
  assertEquals(matched?.params, { id: "12" });
  assertEquals(matched?.name, "detail");
  assertEquals(matched?.appName, "blog");
  assertEquals(matched?.namespace, "v1:blog");
  assertEquals(matched?.viewName, "v1:blog:detail");

  // getHttpApplication registers active ROOT_URLCONF so reverse() works without urlpatterns arg!
  resetSettings();
  apps.clear();
  try {
    await getHttpApplication({ ROOT_URLCONF: rootPatterns });

    assertEquals(reverse("blog:index"), "/blog/");
    assertEquals(reverse("blog:detail", { id: 7 }), "/blog/7/");
    assertEquals(reverse("news:detail", { id: 7 }), "/news/7/");
    assertEquals(reverse("v1:blog:detail", { id: 7 }), "/v1/blog/7/");

    // lazyChildren reverse() reflects runtime changes
    assertEquals(reverse("admin:dyn-index"), "/dynamic/");
    dynamicAdded = true;
    assertEquals(
      reverse("admin:user-change", { pk: 5 }),
      "/dynamic/users/5/",
    );

    // redirect() uses active ROOT_URLCONF
    const redir = redirect("blog:detail", { id: 9 }, { permanent: true });
    assertEquals(redir.status, 301);
    assertEquals(redir.headers.get("Location"), "/blog/9/");
  } finally {
    setUrlConf(null);
    resetSettings();
    apps.clear();
  }
});

// =============================================================================
// 7. ManagementUtility CLI parsing, resolveSettingsPath ../, runserver bugs
// =============================================================================

Deno.test("Phase 3 CLI: ManagementUtility handles --version/-v and leading --settings before command", async () => {
  let receivedSettings: string | undefined;
  let receivedPlan = false;

  class MockMigrateCommand extends BaseCommand {
    readonly name = "migrate";
    readonly help = "Mock migrate";

    override addArguments(parser: IArgumentParser): void {
      parser.addArgument("--settings", { alias: "-s", type: "string" });
      parser.addArgument("--plan", { type: "boolean", default: false });
    }

    async handle(options: CommandOptions): Promise<CommandResult> {
      receivedSettings = options.args.settings as string | undefined;
      receivedPlan = Boolean(options.args.plan);
      return success();
    }
  }

  const logs: string[] = [];
  const errors: string[] = [];
  const mockConsole: IConsole = {
    log: (...a) => logs.push(a.join(" ")),
    error: (...a) => errors.push(a.join(" ")),
    warn: (...a) => logs.push(a.join(" ")),
    info: (...a) => logs.push(a.join(" ")),
  };

  const cli = new ManagementUtility({
    programName: "manage.ts",
    version: "alexi-2.0.0-test",
    commands: [MockMigrateCommand],
  });
  cli.setConsole(mockConsole);

  // --version must print version (NOT usage!)
  const vCode = await cli.execute(["--version"]);
  assertEquals(vCode, 0);
  assertEquals(logs, ["alexi-2.0.0-test"]);

  // --settings placed BEFORE command name must NOT mistake "web" for command name
  // and must forward --settings web to the command!
  logs.length = 0;
  errors.length = 0;
  const mCode = await cli.execute(["--settings", "web", "migrate", "--plan"]);
  assertEquals(mCode, 0);
  assertEquals(receivedSettings, "web");
  assertEquals(receivedPlan, true);

  // Short alias -s before command
  receivedSettings = undefined;
  receivedPlan = false;
  const mCode2 = await cli.execute(["-s", "./project/prod.ts", "migrate"]);
  assertEquals(mCode2, 0);
  assertEquals(receivedSettings, "./project/prod.ts");
  assertEquals(receivedPlan, false);
});

Deno.test("Phase 3 CLI: resolveSettingsPath handles ../ parent traversal cleanly", () => {
  assertEquals(
    resolveSettingsPath("../shared/settings.ts", "/workspace/apps/web"),
    "/workspace/apps/shared/settings.ts",
  );
  assertEquals(
    resolveSettingsPath("../../settings.ts", "/workspace/apps/web"),
    "/workspace/settings.ts",
  );
  assertEquals(
    resolveSettingsPath("./project/settings.ts", "/workspace/app"),
    "/workspace/app/project/settings.ts",
  );
  assertEquals(
    resolveSettingsPath("project.web", "/workspace/app"),
    "/workspace/app/project/web.ts",
  );
  assertEquals(
    resolveSettingsPath("web", "/workspace/app"),
    "/workspace/app/project/web.settings.ts",
  );
  assertEquals(
    resolveSettingsPath("/abs/custom.ts", "/workspace/app"),
    "/abs/custom.ts",
  );
});

Deno.test("Phase 3 runserver: STATICFILES_DIRS served directly (not under /static/) and DEBUG respected", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const assetsDir = `${tempDir}/assets`;
    await Deno.mkdir(assetsDir, { recursive: true });
    await Deno.writeTextFile(`${assetsDir}/logo.txt`, "ALEXI-LOGO");

    const cmd = new StaticRunServerCommand();
    const noop = () => {};
    cmd.setConsole({ log: noop, error: noop, warn: noop, info: noop });
    (cmd as unknown as { projectRoot: string }).projectRoot = tempDir;

    // Load settings with STATICFILES_DIRS and NO INSTALLED_APPS
    await (cmd as unknown as {
      loadInstalledApps(s: Record<string, unknown>): Promise<void>;
    }).loadInstalledApps({
      INSTALLED_APPS: [],
      STATICFILES_DIRS: ["./assets"],
    });

    // When DEBUG=true, staticFilesMiddleware serves /static/logo.txt from ./assets/logo.txt
    const extraMwDebug = await (cmd as unknown as {
      getExtraMiddleware(
        s: Record<string, unknown>,
        c: { port: number; host: string; debug: boolean },
      ): Promise<Array<new (next: NextFunction) => BaseMiddleware>>;
    }).getExtraMiddleware(
      { STATIC_URL: "/static/", DEBUG: true },
      { port: 8000, host: "127.0.0.1", debug: true },
    );

    assertEquals(extraMwDebug.length, 1);
    const appDebug = new Application({
      urls: [],
      middleware: extraMwDebug,
      debug: true,
    });
    const logoRes = await appDebug.handler(
      new Request("http://localhost/static/logo.txt"),
    );
    assertEquals(logoRes.status, 200);
    assertEquals(await logoRes.text(), "ALEXI-LOGO");

    // When DEBUG=false (and no STATIC_ROOT / no --insecure), finders do NOT serve dev files
    const extraMwProd = await (cmd as unknown as {
      getExtraMiddleware(
        s: Record<string, unknown>,
        c: { port: number; host: string; debug: boolean },
      ): Promise<Array<new (next: NextFunction) => BaseMiddleware>>;
    }).getExtraMiddleware(
      { STATIC_URL: "/static/", DEBUG: false },
      { port: 8000, host: "127.0.0.1", debug: false },
    );
    const appProd = new Application({
      urls: [],
      middleware: extraMwProd,
      debug: false,
    });
    const prodRes = await appProd.handler(
      new Request("http://localhost/static/logo.txt"),
    );
    assertEquals(prodRes.status, 404);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});
