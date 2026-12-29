/**
 * Unit tests for Alexi Caching Framework (`@alexi/core/cache`).
 *
 * Covers:
 * - `MemoryCache` (CRUD, TTL, LRU eviction, cloning, counters, bulk ops, prefix/version)
 * - `DenoKVCache` (distributed KV store, expireIn TTL, atomic add/incr, batch getMany, prefix isolation)
 * - `DummyCache` (no-op semantics)
 * - `CACHES` registry (`configureCaches`, `caches`, `cache` proxy, `getHttpApplication`, `overrideSettings`)
 * - `cachePage`, `cacheControl`, `neverCache`, and `CacheMiddleware`
 *
 * @module @alexi/core/cache/cache_test
 */

import {
  assertEquals,
  assertExists,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { Application } from "../application.ts";
import { configureSettings, resetSettings } from "../conf.ts";
import { getHttpApplication } from "../get_application.ts";
import { overrideSettings } from "../test/settings.ts";
import { path } from "../urls/mod.ts";
import {
  BaseCache,
  cache,
  cacheControl,
  CacheMiddleware,
  cachePage,
  caches,
  closeCaches,
  configureCaches,
  defaultKeyFunction,
  DenoKVCache,
  DummyCache,
  getCache,
  getCacheAliases,
  isCacheInitialized,
  MemoryCache,
  neverCache,
  parseCacheControl,
  resetCaches,
  setCache,
} from "./mod.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// =============================================================================
// MemoryCache Tests
// =============================================================================

Deno.test("MemoryCache: get/set/delete/hasKey basic CRUD and falsy values", async () => {
  const c = new MemoryCache();

  assertEquals(await c.get("missing"), null);
  assertEquals(await c.get("missing", "fallback"), "fallback");
  assertEquals(await c.get("missing", 0), 0);
  assertEquals(await c.hasKey("missing"), false);

  await c.set("str", "hello");
  await c.set("zero", 0);
  await c.set("boolFalse", false);
  await c.set("emptyStr", "");
  await c.set("nullVal", null);

  assertEquals(await c.get("str"), "hello");
  assertEquals(await c.get("zero", 99), 0);
  assertEquals(await c.get("boolFalse", true), false);
  assertEquals(await c.get("emptyStr", "x"), "");
  assertEquals(await c.get("nullVal", "fallback"), null);
  assertEquals(await c.hasKey("nullVal"), true);

  assertEquals(await c.delete("str"), true);
  assertEquals(await c.delete("str"), false);
  assertEquals(await c.hasKey("str"), false);
});

Deno.test("MemoryCache: add only sets when key does not exist", async () => {
  const c = new MemoryCache();

  assertEquals(await c.add("k", "first"), true);
  assertEquals(await c.add("k", "second"), false);
  assertEquals(await c.get("k"), "first");

  // Expired key can be re-added
  await c.set("exp", "old", 0.02);
  await sleep(35);
  assertEquals(await c.add("exp", "new"), true);
  assertEquals(await c.get("exp"), "new");
});

Deno.test("MemoryCache: getOrSet supports values, sync and async factories", async () => {
  const c = new MemoryCache();
  let calls = 0;

  const v1 = await c.getOrSet("computed", async () => {
    calls++;
    return { answer: 42 };
  });
  assertEquals(v1, { answer: 42 });
  assertEquals(calls, 1);

  const v2 = await c.getOrSet("computed", () => {
    calls++;
    return { answer: 99 };
  });
  assertEquals(v2, { answer: 42 });
  assertEquals(calls, 1);

  // Caching a falsy value should still count as a hit
  await c.set("zero", 0);
  const v3 = await c.getOrSet("zero", () => {
    calls++;
    return 100;
  });
  assertEquals(v3, 0);
  assertEquals(calls, 1);

  // Direct non-function default value
  const v4 = await c.getOrSet("direct", "hello");
  assertEquals(v4, "hello");
  assertEquals(await c.get("direct"), "hello");
});

Deno.test("MemoryCache: getMany, setMany, deleteMany, clear", async () => {
  const c = new MemoryCache();

  await c.setMany({ a: 1, b: "two", c: [3] });
  const found = await c.getMany(["a", "b", "c", "missing"]);
  assertEquals(found, { a: 1, b: "two", c: [3] });

  await c.deleteMany(["a", "c"]);
  assertEquals(await c.getMany(["a", "b", "c"]), { b: "two" });

  await c.clear();
  assertEquals(await c.hasKey("b"), false);
  assertEquals(c.size, 0);
});

Deno.test("MemoryCache: incr and decr preserve TTL and validate types", async () => {
  const c = new MemoryCache();

  await assertRejects(
    () => c.incr("missing"),
    Error,
    'Key "missing" not found',
  );
  await assertRejects(
    () => c.decr("missing"),
    Error,
    'Key "missing" not found',
  );

  await c.set("text", "not-a-number");
  await assertRejects(() => c.incr("text"), TypeError, "not a number");

  await c.set("count", 10, 0.06);
  assertEquals(await c.incr("count"), 11);
  assertEquals(await c.incr("count", 5), 16);
  assertEquals(await c.decr("count"), 15);
  assertEquals(await c.decr("count", 20), -5);

  // TTL should NOT have been reset to default 300s
  await sleep(80);
  assertEquals(await c.get("count"), null);
});

Deno.test("MemoryCache: TTL expiration, null (forever), zero timeout, and touch", async () => {
  const c = new MemoryCache({ timeout: 0.03 });

  await c.set("short", "bye");
  assertEquals(await c.get("short"), "bye");
  await sleep(45);
  assertEquals(await c.get("short"), null);

  // timeout = null caches indefinitely
  await c.set("forever", "stay", null);
  await sleep(45);
  assertEquals(await c.get("forever"), "stay");

  // timeout = 0 deletes existing entry and does not cache
  await c.set("forever", "gone", 0);
  assertEquals(await c.get("forever"), null);

  // touch extends TTL and returns false for missing keys
  assertEquals(await c.touch("missing", 60), false);
  await c.set("refresh", "ok", 0.03);
  assertEquals(await c.touch("refresh", 5), true);
  await sleep(45);
  assertEquals(await c.get("refresh"), "ok");

  // touch with 0 deletes immediately
  assertEquals(await c.touch("refresh", 0), true);
  assertEquals(await c.get("refresh"), null);
});

Deno.test("MemoryCache: LRU eviction respects maxEntries and access order", async () => {
  const c = new MemoryCache({ maxEntries: 3, timeout: 60 });

  await c.set("a", 1);
  await c.set("b", 2);
  await c.set("c", 3);

  // Access "a" so "b" becomes least recently used
  assertEquals(await c.get("a"), 1);

  // Inserting "d" should evict "b", keeping "a", "c", "d"
  await c.set("d", 4);
  assertEquals(await c.get("b"), null);
  assertEquals(await c.get("a"), 1);
  assertEquals(await c.get("c"), 3);
  assertEquals(await c.get("d"), 4);
  assertEquals(c.size, 3);

  // Expired entries are purged before evicting live entries
  const c2 = new MemoryCache({ maxEntries: 2, timeout: 60 });
  await c2.set("expiring", 1, 0.02);
  await c2.set("live", 2, 60);
  await sleep(35);
  await c2.set("fresh", 3, 60);
  assertEquals(await c2.get("live"), 2);
  assertEquals(await c2.get("fresh"), 3);
});

Deno.test("MemoryCache: clones objects so external mutation does not corrupt cache", async () => {
  const c = new MemoryCache();
  const original = { items: [1, 2, 3] };
  await c.set("obj", original);

  original.items.push(4);
  const retrieved = await c.get<{ items: number[] }>("obj");
  assertEquals(retrieved, { items: [1, 2, 3] });

  retrieved!.items.push(99);
  assertEquals(await c.get("obj"), { items: [1, 2, 3] });
});

Deno.test("MemoryCache: keyPrefix, version, makeKey, and custom keyFunction", async () => {
  const c = new MemoryCache({ keyPrefix: "myapp", version: 2 });
  assertEquals(c.makeKey("item"), "myapp:2:item");
  assertEquals(c.makeKey("item", 5), "myapp:5:item");
  assertEquals(defaultKeyFunction("k", "p", 1), "p:1:k");

  await c.set("item", "v2");
  await c.set("item", "v3", undefined, 3);
  assertEquals(await c.get("item"), "v2");
  assertEquals(await c.get("item", null, 3), "v3");
  assertEquals(await c.get("item", null, 1), null);

  const custom = new MemoryCache({
    keyPrefix: "ns",
    version: 7,
    keyFunction: (k, p, v) => `${p}/${v}/${k}`,
  });
  assertEquals(custom.makeKey("foo"), "ns/7/foo");
});

// =============================================================================
// DenoKVCache Tests
// =============================================================================

Deno.test("DenoKVCache: full CRUD, atomic add/incr/decr, batch getMany (>10 keys), and TTL", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const c = new DenoKVCache({ kv, keyPrefix: "test", timeout: 60 });

    // Basic get/set/hasKey/delete
    assertEquals(await c.get("missing"), null);
    assertEquals(await c.get("missing", "def"), "def");
    assertEquals(await c.hasKey("missing"), false);

    await c.set("k1", { hello: "world" });
    assertEquals(await c.hasKey("k1"), true);
    assertEquals(await c.get("k1"), { hello: "world" });

    // Null value stored vs missing
    await c.set("nullKey", null);
    assertEquals(await c.hasKey("nullKey"), true);
    assertEquals(await c.get("nullKey", "fallback"), null);

    // Atomic add
    assertEquals(await c.add("k1", "overwrite"), false);
    assertEquals(await c.add("k2", "added"), true);
    assertEquals(await c.get("k2"), "added");

    // getOrSet
    let calls = 0;
    const computed = await c.getOrSet("lazy", () => {
      calls++;
      return "value";
    });
    assertEquals(computed, "value");
    assertEquals(calls, 1);
    assertEquals(
      await c.getOrSet("lazy", () => {
        calls++;
        return "other";
      }),
      "value",
    );
    assertEquals(calls, 1);

    // Atomic incr & decr
    await assertRejects(() => c.incr("nope"), Error, 'Key "nope" not found');
    await c.set("counter", 5, 0.12);
    assertEquals(await c.incr("counter"), 6);
    assertEquals(await c.incr("counter", 4), 10);
    assertEquals(await c.decr("counter", 3), 7);

    // Wait for counter TTL to expire (verifies incr preserved TTL)
    await sleep(150);
    assertEquals(await c.get("counter"), null);

    // Batch setMany / getMany with > 10 keys (tests Deno KV 10-key batching)
    const batch: Record<string, number> = {};
    for (let i = 0; i < 15; i++) {
      batch[`item_${i}`] = i;
    }
    await c.setMany(batch);
    const fetched = await c.getMany<number>([
      ...Object.keys(batch),
      "nonexistent",
    ]);
    assertEquals(Object.keys(fetched).length, 15);
    assertEquals(fetched["item_0"], 0);
    assertEquals(fetched["item_14"], 14);
    assertEquals("nonexistent" in fetched, false);

    await c.deleteMany(["item_0", "item_1"]);
    assertEquals(await c.hasKey("item_0"), false);
    assertEquals(await c.hasKey("item_2"), true);

    // Delete return value
    assertEquals(await c.delete("k1"), true);
    assertEquals(await c.delete("k1"), false);

    // Touch
    await c.set("t", "alive", 0.04);
    assertEquals(await c.touch("t", 10), true);
    await sleep(60);
    assertEquals(await c.get("t"), "alive");
    assertEquals(await c.touch("t", 0), true);
    assertEquals(await c.get("t"), null);

    // Clear
    await c.clear();
    assertEquals(await c.hasKey("k2"), false);
    assertEquals(await c.hasKey("item_2"), false);
  } finally {
    kv.close();
  }
});

Deno.test("DenoKVCache: keyPrefix isolation on shared Deno.Kv store", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const cacheA = new DenoKVCache({ kv, keyPrefix: "appA" });
    const cacheB = new DenoKVCache({ kv, keyPrefix: "appB" });

    await cacheA.set("shared", "fromA");
    await cacheB.set("shared", "fromB");

    assertEquals(await cacheA.get("shared"), "fromA");
    assertEquals(await cacheB.get("shared"), "fromB");

    // Clearing cacheA must not touch cacheB
    await cacheA.clear();
    assertEquals(await cacheA.get("shared"), null);
    assertEquals(await cacheB.get("shared"), "fromB");
  } finally {
    kv.close();
  }
});

Deno.test("DenoKVCache: lazy openKv and close() lifecycle", async () => {
  const c = new DenoKVCache({ path: ":memory:", keyPrefix: "lazy_open" });
  try {
    await c.set("hello", "deno");
    assertEquals(await c.get("hello"), "deno");
  } finally {
    c.close();
    // Safe to call close() multiple times
    c.close();
  }
});

// =============================================================================
// DummyCache Tests
// =============================================================================

Deno.test("DummyCache: no-op semantics across all BaseCache methods", async () => {
  const c = new DummyCache({ keyPrefix: "dummy" });

  await c.set("a", 123);
  assertEquals(await c.get("a"), null);
  assertEquals(await c.get("a", "def"), "def");
  assertEquals(await c.add("a", 123), true);
  assertEquals(await c.hasKey("a"), false);
  assertEquals(await c.delete("a"), false);
  assertEquals(await c.touch("a", 60), false);

  await c.setMany({ a: 1, b: 2 });
  assertEquals(await c.getMany(["a", "b"]), {});
  await c.deleteMany(["a", "b"]);
  await c.clear();

  let count = 0;
  assertEquals(await c.getOrSet("x", () => ++count), 1);
  assertEquals(await c.getOrSet("x", () => ++count), 2);

  await assertRejects(() => c.incr("a"), Error, 'Key "a" not found');
  await assertRejects(() => c.decr("a"), Error, 'Key "a" not found');
});

// =============================================================================
// CACHES Registry & Proxy Tests
// =============================================================================

Deno.test("CACHES registry: configureCaches, caches, cache proxy, and descriptors", async () => {
  resetCaches();
  resetSettings();
  try {
    assertEquals(isCacheInitialized("default"), false);

    // Default cache proxy lazily falls back to MemoryCache when unconfigured
    await cache.set("fallback_key", "works");
    assertEquals(await cache.get("fallback_key"), "works");
    assertEquals(isCacheInitialized("default"), false);

    // Unknown non-default alias throws
    assertThrows(
      () => caches.get("nonexistent"),
      Error,
      'Cache "nonexistent" is not configured',
    );

    // Configure both direct instances and Django { BACKEND } descriptors
    const primary = new MemoryCache({ keyPrefix: "primary" });
    const secondary = new DummyCache();
    configureCaches({
      default: primary,
      dummy: { BACKEND: secondary },
    });

    assertEquals(isCacheInitialized("default"), true);
    assertEquals(isCacheInitialized("dummy"), true);
    assertEquals(caches.has("dummy"), true);
    assertEquals(caches.get("default"), primary);
    assertEquals(caches.get("dummy"), secondary);
    assertEquals(getCacheAliases().sort(), ["default", "dummy"]);

    // Default `cache` proxy dynamically delegates to newly configured default
    assertEquals(await cache.get("fallback_key"), null);
    await cache.set("live", 99);
    assertEquals(await primary.get("live"), 99);

    // setCache registers custom alias
    const extra = new MemoryCache();
    setCache(extra, "extra");
    assertEquals(getCache("extra"), extra);

    // Invalid entry throws
    assertThrows(
      () =>
        configureCaches({
          bad: { BACKEND: "not-a-cache" } as unknown as BaseCache,
        }),
      Error,
      'Invalid cache configuration for alias "bad"',
    );

    await closeCaches();
  } finally {
    resetCaches();
    resetSettings();
  }
});

Deno.test("CACHES registry: integrates with getHttpApplication() and overrideSettings()", async () => {
  resetCaches();
  resetSettings();
  try {
    const appCache = new MemoryCache({ keyPrefix: "app" });
    await getHttpApplication({
      CACHES: {
        default: { BACKEND: appCache },
      },
      ROOT_URLCONF: [],
    });

    assertEquals(caches.get("default"), appCache);
    await cache.set("k", "from_app");
    assertEquals(await appCache.get("k"), "from_app");

    // overrideSettings temporarily swaps CACHES and restores afterwards
    const testCache = new MemoryCache({ keyPrefix: "override" });
    await overrideSettings({ CACHES: { default: testCache } }, async () => {
      assertEquals(caches.get("default"), testCache);
      assertEquals(await cache.get("k"), null);
      await cache.set("k", "from_override");
      assertEquals(await testCache.get("k"), "from_override");
    });

    assertEquals(caches.get("default"), appCache);
    assertEquals(await cache.get("k"), "from_app");
  } finally {
    resetCaches();
    resetSettings();
  }
});

Deno.test("CACHES registry: lazily reads CACHES from @alexi/core/conf", async () => {
  resetCaches();
  resetSettings();
  try {
    const confCache = new MemoryCache({ keyPrefix: "conf" });
    configureSettings({
      CACHES: {
        default: confCache,
        sessions: { BACKEND: new MemoryCache({ keyPrefix: "sess" }) },
      },
    });

    assertEquals(isCacheInitialized("default"), true);
    assertEquals(isCacheInitialized("sessions"), true);
    assertEquals(caches.get("default"), confCache);
    assertNotEquals(caches.get("sessions"), confCache);
  } finally {
    resetCaches();
    resetSettings();
  }
});

// =============================================================================
// cachePage, cacheControl, neverCache & CacheMiddleware Tests
// =============================================================================

Deno.test("cachePage: caches GET responses, respects query strings, patches max-age", async () => {
  const mem = new MemoryCache();
  let calls = 0;

  const view = cachePage(60, { cache: mem })(
    async (request: Request, _params: Record<string, string>) => {
      calls++;
      const url = new URL(request.url);
      return Response.json({ page: url.searchParams.get("p"), calls });
    },
  );

  // First request -> miss
  const r1 = await view(new Request("http://localhost/items?p=1"), {});
  assertEquals(r1.status, 200);
  assertEquals(await r1.json(), { page: "1", calls: 1 });
  assertEquals(r1.headers.get("Cache-Control"), "max-age=60");

  // Second identical request -> hit (view not called)
  const r2 = await view(new Request("http://localhost/items?p=1"), {});
  assertEquals(r2.status, 200);
  assertEquals(await r2.json(), { page: "1", calls: 1 });
  assertEquals(calls, 1);

  // Different query string -> distinct cache key
  const r3 = await view(new Request("http://localhost/items?p=2"), {});
  assertEquals(await r3.json(), { page: "2", calls: 2 });
  assertEquals(calls, 2);

  // HEAD request served from cached GET with empty body
  const headRes = await view(
    new Request("http://localhost/items?p=1", { method: "HEAD" }),
    {},
  );
  assertEquals(headRes.status, 200);
  assertEquals(await headRes.text(), "");
  assertEquals(calls, 2);
});

Deno.test("cachePage: bypasses unsafe HTTP methods (POST, PUT, PATCH, DELETE)", async () => {
  const mem = new MemoryCache();
  let calls = 0;

  const view = cachePage(60, { cache: mem })(async (request: Request) => {
    calls++;
    return new Response(`${request.method}:${calls}`, { status: 200 });
  });

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const res = await view(
      new Request("http://localhost/action", { method }),
      {},
    );
    assertEquals(await res.text(), `${method}:${calls}`);
  }
  assertEquals(calls, 4);
});

Deno.test("cachePage: respects request Cache-Control (no-cache, no-store, max-age=0, Pragma)", async () => {
  const mem = new MemoryCache();
  let calls = 0;

  const view = cachePage(60, { cache: mem })(async () => {
    calls++;
    return new Response(`render-${calls}`, { status: 200 });
  });

  // Prime cache
  assertEquals(
    await (await view(new Request("http://localhost/page"), {})).text(),
    "render-1",
  );
  assertEquals(
    await (await view(new Request("http://localhost/page"), {})).text(),
    "render-1",
  );

  // Request with Cache-Control: no-cache bypasses cache lookup and refreshes
  const rNoCache = await view(
    new Request("http://localhost/page", {
      headers: { "Cache-Control": "no-cache" },
    }),
    {},
  );
  assertEquals(await rNoCache.text(), "render-2");

  // Request with Cache-Control: no-store bypasses lookup AND does not overwrite cache
  const rNoStore = await view(
    new Request("http://localhost/page", {
      headers: { "Cache-Control": "no-store" },
    }),
    {},
  );
  assertEquals(await rNoStore.text(), "render-3");

  // Subsequent normal request still receives render-2 (no-store did not overwrite)
  const rAfter = await view(new Request("http://localhost/page"), {});
  assertEquals(await rAfter.text(), "render-2");

  // Pragma: no-cache bypasses lookup
  const rPragma = await view(
    new Request("http://localhost/page", {
      headers: { Pragma: "no-cache" },
    }),
    {},
  );
  assertEquals(await rPragma.text(), "render-4");
});

Deno.test("cachePage: respects response Cache-Control, Set-Cookie, non-200, and Vary", async () => {
  const mem = new MemoryCache();

  // 1. Response Cache-Control: private / no-store / no-cache / max-age=0 are not cached
  for (const cc of ["private", "no-store", "no-cache", "max-age=0"]) {
    let calls = 0;
    const view = cachePage(60, { cache: mem, keyPrefix: cc })(async () => {
      calls++;
      return new Response(`v${calls}`, {
        status: 200,
        headers: { "Cache-Control": cc },
      });
    });
    assertEquals(
      await (await view(new Request("http://localhost/x"), {})).text(),
      "v1",
    );
    assertEquals(
      await (await view(new Request("http://localhost/x"), {})).text(),
      "v2",
    );
  }

  // 2. Response with Set-Cookie is never cached
  let cookieCalls = 0;
  const cookieView = cachePage(60, { cache: mem, keyPrefix: "cookie" })(
    async () => {
      cookieCalls++;
      return new Response(`c${cookieCalls}`, {
        status: 200,
        headers: { "Set-Cookie": "sid=abc; HttpOnly" },
      });
    },
  );
  assertEquals(
    await (await cookieView(new Request("http://localhost/c"), {})).text(),
    "c1",
  );
  assertEquals(
    await (await cookieView(new Request("http://localhost/c"), {})).text(),
    "c2",
  );

  // 3. Non-200 status is not cached
  let errCalls = 0;
  const notFoundView = cachePage(60, { cache: mem, keyPrefix: "404" })(
    async () => {
      errCalls++;
      return new Response(`missing-${errCalls}`, { status: 404 });
    },
  );
  assertEquals(
    await (await notFoundView(new Request("http://localhost/404"), {})).text(),
    "missing-1",
  );
  assertEquals(
    await (await notFoundView(new Request("http://localhost/404"), {})).text(),
    "missing-2",
  );

  // 4. Vary: * is never cached
  let starCalls = 0;
  const starView = cachePage(60, { cache: mem, keyPrefix: "star" })(
    async () => {
      starCalls++;
      return new Response(`s${starCalls}`, {
        status: 200,
        headers: { Vary: "*" },
      });
    },
  );
  assertEquals(
    await (await starView(new Request("http://localhost/s"), {})).text(),
    "s1",
  );
  assertEquals(
    await (await starView(new Request("http://localhost/s"), {})).text(),
    "s2",
  );

  // 5. Vary: Accept-Language caches separate variants per header value
  let langCalls = 0;
  const langView = cachePage(60, { cache: mem, keyPrefix: "lang" })(
    async (req: Request) => {
      langCalls++;
      const lang = req.headers.get("Accept-Language") ?? "en";
      return new Response(`${lang}:${langCalls}`, {
        status: 200,
        headers: { Vary: "Accept-Language" },
      });
    },
  );

  const en1 = await langView(
    new Request("http://localhost/l", { headers: { "Accept-Language": "en" } }),
    {},
  );
  assertEquals(await en1.text(), "en:1");

  const fi1 = await langView(
    new Request("http://localhost/l", { headers: { "Accept-Language": "fi" } }),
    {},
  );
  assertEquals(await fi1.text(), "fi:2");

  // Both variants now hit cache
  const en2 = await langView(
    new Request("http://localhost/l", { headers: { "Accept-Language": "en" } }),
    {},
  );
  assertEquals(await en2.text(), "en:1");

  const fi2 = await langView(
    new Request("http://localhost/l", { headers: { "Accept-Language": "fi" } }),
    {},
  );
  assertEquals(await fi2.text(), "fi:2");
  assertEquals(langCalls, 2);
});

Deno.test("cachePage: preserves binary payloads and respects named cache alias", async () => {
  resetCaches();
  try {
    const pagesCache = new MemoryCache({ keyPrefix: "pages" });
    configureCaches({ pages: pagesCache });

    let calls = 0;
    const payload = new Uint8Array([0, 1, 2, 255, 128, 64]);
    const binaryView = cachePage(60, { cache: "pages" })(async () => {
      calls++;
      return new Response(payload, {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      });
    });

    const r1 = await binaryView(new Request("http://localhost/bin"), {});
    assertEquals(new Uint8Array(await r1.arrayBuffer()), payload);

    const r2 = await binaryView(new Request("http://localhost/bin"), {});
    assertEquals(new Uint8Array(await r2.arrayBuffer()), payload);
    assertEquals(r2.headers.get("Content-Type"), "application/octet-stream");
    assertEquals(calls, 1);
  } finally {
    resetCaches();
  }
});

Deno.test("neverCache & cacheControl: patch response headers and prevent cachePage storage", async () => {
  const mem = new MemoryCache();
  let calls = 0;

  const uncacheable = cachePage(60, { cache: mem })(
    neverCache(async () => {
      calls++;
      return new Response(`secret-${calls}`);
    }),
  );

  const r1 = await uncacheable(new Request("http://localhost/secret"), {});
  const cc = parseCacheControl(r1.headers.get("Cache-Control"));
  assertEquals(cc.has("no-store"), true);
  assertEquals(cc.has("no-cache"), true);
  assertEquals(cc.has("private"), true);
  assertEquals(cc.get("max-age"), "0");
  assertEquals(await r1.text(), "secret-1");

  const r2 = await uncacheable(new Request("http://localhost/secret"), {});
  assertEquals(await r2.text(), "secret-2");

  const customCC = cacheControl({
    public: true,
    maxAge: 120,
    staleWhileRevalidate: 30,
  })(async () => new Response("ok"));
  const r3 = await customCC(new Request("http://localhost/pub"), {});
  const parsed = parseCacheControl(r3.headers.get("Cache-Control"));
  assertEquals(parsed.has("public"), true);
  assertEquals(parsed.get("max-age"), "120");
  assertEquals(parsed.get("stale-while-revalidate"), "30");
});

Deno.test("CacheMiddleware: caches responses across full Application pipeline", async () => {
  const siteCache = new MemoryCache({ keyPrefix: "site" });
  let hits = 0;

  const app = new Application({
    urls: [
      path("hello/", async () => {
        hits++;
        return Response.json({ hits });
      }),
    ],
    middleware: [
      CacheMiddleware.configure({
        timeout: 60,
        cache: siteCache,
        keyPrefix: "mw",
      }),
    ],
  });

  const res1 = await app.handler(new Request("http://localhost/hello/"));
  assertEquals(res1.status, 200);
  assertEquals(await res1.json(), { hits: 1 });
  assertExists(res1.headers.get("Cache-Control"));

  const res2 = await app.handler(new Request("http://localhost/hello/"));
  assertEquals(res2.status, 200);
  assertEquals(await res2.json(), { hits: 1 });
  assertEquals(hits, 1);

  // POST is not cached
  const postRes = await app.handler(
    new Request("http://localhost/hello/", { method: "POST" }),
  );
  assertEquals(await postRes.json(), { hits: 2 });
  assertEquals(hits, 2);
});
