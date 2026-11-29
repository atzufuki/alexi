/**
 * Phase 2 Consolidation & Architecture Invariant Tests (Issue #465)
 *
 * Verifies:
 * - `@alexi/core/deno.jsonc` imports ONLY `@std/path` (zero FFI/npm/esbuild deps)
 * - `@alexi/core/deno.jsonc` exports all required v2 subpaths
 * - Separate opt-in packages (`db-postgres`, `db-sqlite`, `bundler`,
 *   `restframework`, `webui`, `capacitor`) depend strictly downward on `@alexi/core`
 * - New core modules (`./apps`, `./exceptions`, `./signals`, `./http`)
 * - Mail settings work via internal module store (no `globalThis.__alexiMailSettings`)
 */

import { assertEquals, assertExists, assertRejects } from "jsr:@std/assert@1";
import { AppRegistry, apps } from "../apps/mod.ts";
import {
  BadRequest,
  DisallowedHost,
  Http404,
  ImproperlyConfigured,
  MiddlewareNotUsed,
  PermissionDenied,
  SuspiciousOperation,
} from "../exceptions/mod.ts";
import {
  postDelete,
  postSave,
  preDelete,
  preSave,
  requestFinished,
  requestStarted,
  Signal,
} from "../signals/mod.ts";
import {
  getObjectOr404,
  HttpResponse,
  HttpResponseBadRequest,
  HttpResponseForbidden,
  HttpResponseNotFound,
  HttpResponsePermanentRedirect,
  HttpResponseRedirect,
  JsonResponse,
} from "../http/mod.ts";
import { AutoField, CharField, Manager, Model, reset } from "../db/mod.ts";
import { DenoKVBackend } from "../db/backends/denokv/mod.ts";
import { setup } from "../setup.ts";
import { configureSettings, resetSettings } from "../conf.ts";
import { configureMailSettings, EmailMessage } from "../mail/mod.ts";

// =============================================================================
// 1. Package Manifest & Dependency Graph Invariants
// =============================================================================

Deno.test("Phase 2: @alexi/core/deno.jsonc imports ONLY @std/path (zero FFI/npm/esbuild)", async () => {
  const raw = await Deno.readTextFile(
    new URL("../deno.jsonc", import.meta.url),
  );
  const manifest = JSON.parse(raw) as {
    name: string;
    exports: Record<string, string>;
    imports: Record<string, string>;
  };

  assertEquals(manifest.name, "@alexi/core");

  // Imports must contain ONLY @std/path
  const importKeys = Object.keys(manifest.imports);
  assertEquals(importKeys, ["@std/path"]);
  assertEquals(manifest.imports["@std/path"].startsWith("jsr:@std/path"), true);

  // All required v2 subpaths must be exported
  const requiredExports = [
    ".",
    "./conf",
    "./apps",
    "./exceptions",
    "./signals",
    "./http",
    "./urls",
    "./middleware",
    "./management",
    "./db",
    "./db/backends/denokv",
    "./db/backends/indexeddb",
    "./db/backends/rest",
    "./views",
    "./mail",
    "./storage",
    "./storage/backends/filesystem",
    "./storage/backends/memory",
    "./storage/backends/s3",
    "./storage/backends/firebase",
    "./auth",
    "./auth/jwt",
    "./admin",
    "./admin/urls",
    "./staticfiles",
    "./staticfiles/commands",
  ];

  for (const subpath of requiredExports) {
    assertEquals(
      subpath in manifest.exports,
      true,
      `@alexi/core must export "${subpath}"`,
    );
  }

  // Native SQL backends and esbuild must NOT be exported by @alexi/core
  assertEquals("./db/backends/postgres" in manifest.exports, false);
  assertEquals("./db/backends/sqlite" in manifest.exports, false);
});

Deno.test("Phase 2: extracted packages depend strictly downward on @alexi/core", async () => {
  const packages = [
    { dir: "db-postgres", name: "@alexi/db-postgres" },
    { dir: "db-sqlite", name: "@alexi/db-sqlite" },
    { dir: "bundler", name: "@alexi/bundler" },
    { dir: "restframework", name: "@alexi/restframework" },
    { dir: "webui", name: "@alexi/webui" },
    { dir: "capacitor", name: "@alexi/capacitor" },
  ];

  for (const pkg of packages) {
    const raw = await Deno.readTextFile(
      new URL(`../../${pkg.dir}/deno.jsonc`, import.meta.url),
    );
    const manifest = JSON.parse(raw) as {
      name: string;
      imports?: Record<string, string>;
    };
    assertEquals(manifest.name, pkg.name);

    const alexiDeps = Object.keys(manifest.imports ?? {}).filter((k) =>
      k.startsWith("@alexi/")
    );
    assertEquals(
      alexiDeps,
      ["@alexi/core"],
      `${pkg.name} must depend only on @alexi/core among @alexi/* packages`,
    );
  }
});

// =============================================================================
// 2. @alexi/core/apps — AppRegistry
// =============================================================================

Deno.test("AppRegistry: registers, queries, marks ready, and clears app configs", () => {
  const registry = new AppRegistry();
  assertEquals(registry.ready, false);
  assertEquals(registry.isInstalled("blog"), false);

  registry.register({ name: "blog", verboseName: "Blog" });
  registry.register({ name: "shop", appPath: "/app/shop" });

  assertEquals(registry.isInstalled("blog"), true);
  assertEquals(registry.getAppConfig("blog")?.verboseName, "Blog");
  assertEquals(registry.getAppConfigs().map((c) => c.name), ["blog", "shop"]);

  registry.markReady();
  assertEquals(registry.ready, true);

  registry.clear();
  assertEquals(registry.ready, false);
  assertEquals(registry.getAppConfigs().length, 0);
  assertExists(apps);
});

// =============================================================================
// 3. @alexi/core/exceptions
// =============================================================================

Deno.test("Core exceptions: carry correct names, inheritance, and HTTP status codes", () => {
  const e1 = new ImproperlyConfigured("bad config");
  assertEquals(e1.name, "ImproperlyConfigured");
  assertEquals(e1 instanceof Error, true);

  const e2 = new DisallowedHost("evil.com");
  assertEquals(e2.name, "DisallowedHost");
  assertEquals(e2 instanceof SuspiciousOperation, true);

  const e3 = new PermissionDenied();
  assertEquals(e3.status, 403);

  const e4 = new BadRequest();
  assertEquals(e4.status, 400);

  const e5 = new Http404("Item missing");
  assertEquals(e5.status, 404);
  assertEquals(e5.message, "Item missing");

  const e6 = new MiddlewareNotUsed("disabled");
  assertEquals(e6.name, "MiddlewareNotUsed");
});

// =============================================================================
// 4. @alexi/core/signals
// =============================================================================

Deno.test("Signal: connect, sender filtering, dispatchUid deduplication, async send, disconnect", async () => {
  const sig = new Signal<{ value: number }>();
  const calls: number[] = [];
  const senderA = { id: "A" };
  const senderB = { id: "B" };

  const receiverAll = (_sender: unknown, payload: { value: number }) => {
    calls.push(payload.value);
    return "ok";
  };
  const receiverAOnly = async (
    _sender: unknown,
    payload: { value: number },
  ) => {
    await Promise.resolve();
    calls.push(payload.value * 10);
  };

  sig.connect(receiverAll, { dispatchUid: "all" });
  sig.connect(receiverAll, { dispatchUid: "all" }); // deduplicated
  sig.connect(receiverAOnly, { sender: senderA });

  assertEquals(sig.hasListeners(), true);
  assertEquals(sig.hasListeners(senderA), true);

  const responses = await sig.send(senderA, { value: 2 });
  assertEquals(responses.length, 2);
  assertEquals(responses[0][1], "ok");
  assertEquals(calls, [2, 20]);

  await sig.send(senderB, { value: 3 });
  assertEquals(calls, [2, 20, 3]);

  assertEquals(sig.disconnect(undefined, { dispatchUid: "all" }), true);
  assertEquals(sig.disconnect(receiverAOnly, { sender: senderA }), true);
  assertEquals(sig.hasListeners(), false);

  // Standard framework signals are instantiated
  for (
    const s of [
      preSave,
      postSave,
      preDelete,
      postDelete,
      requestStarted,
      requestFinished,
    ]
  ) {
    assertExists(s);
  }
});

// =============================================================================
// 5. @alexi/core/http — Response helpers & getObjectOr404
// =============================================================================

Deno.test("HTTP response helpers produce standard Web Fetch Responses", async () => {
  const html = new HttpResponse("<h1>Hi</h1>");
  assertEquals(html.status, 200);
  assertEquals(html.headers.get("Content-Type"), "text/html; charset=utf-8");
  assertEquals(await html.text(), "<h1>Hi</h1>");

  const json = new JsonResponse({ ok: true }, { status: 201 });
  assertEquals(json.status, 201);
  assertEquals(
    json.headers.get("Content-Type"),
    "application/json; charset=utf-8",
  );
  assertEquals(await json.json(), { ok: true });

  const redir = new HttpResponseRedirect("/login/");
  assertEquals(redir.status, 302);
  assertEquals(redir.headers.get("Location"), "/login/");

  const perm = new HttpResponsePermanentRedirect("/new/");
  assertEquals(perm.status, 301);
  assertEquals(perm.headers.get("Location"), "/new/");

  assertEquals(new HttpResponseNotFound().status, 404);
  assertEquals(new HttpResponseForbidden().status, 403);
  assertEquals(new HttpResponseBadRequest().status, 400);
});

class Phase2Widget extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(Phase2Widget);
  static override meta = { dbTable: "phase2_widgets" };
}

Deno.test("getObjectOr404: returns matching instance or throws Http404", async () => {
  const backend = new DenoKVBackend({ name: "phase2-http", path: ":memory:" });
  await backend.connect();
  await setup({ DATABASES: { default: backend } });

  try {
    const created = await Phase2Widget.objects.create({ name: "Sprocket" });
    const found = await getObjectOr404(Phase2Widget, { id: created.id.get() });
    assertEquals(found.name.get(), "Sprocket");

    await assertRejects(
      () => getObjectOr404(Phase2Widget, { id: 999999 }),
      Http404,
    );
  } finally {
    await reset();
    await backend.disconnect();
  }
});

// =============================================================================
// 6. Mail settings store without globalThis.__alexiMailSettings
// =============================================================================

Deno.test("Mail settings: uses internal module store and conf fallback without globalThis hack", () => {
  try {
    configureMailSettings({ DEFAULT_FROM_EMAIL: "noreply@alexi.dev" });
    assertEquals(
      "__alexiMailSettings" in globalThis,
      false,
      "Must not pollute globalThis with __alexiMailSettings",
    );

    const msg1 = new EmailMessage({ subject: "Test", body: "Hello" });
    assertEquals(msg1.fromEmail, "noreply@alexi.dev");

    // Reset explicit mail store and verify fallback to @alexi/core/conf
    configureMailSettings(null);
    configureSettings({ DEFAULT_FROM_EMAIL: "conf@alexi.dev" });
    const msg2 = new EmailMessage({ subject: "Test 2", body: "World" });
    assertEquals(msg2.fromEmail, "conf@alexi.dev");
  } finally {
    configureMailSettings(null);
    resetSettings();
  }
});
