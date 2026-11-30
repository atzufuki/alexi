/**
 * Tests for Throttling classes
 *
 * @module @alexi/restframework/throttling/throttle_test
 */

import { assertEquals, assertExists } from "jsr:@std/assert@1";
import {
  configureCaches,
  DenoKVCache,
  DummyCache,
  MemoryCache,
  resetCaches,
} from "@alexi/core/cache";
import {
  AnonRateThrottle,
  BaseThrottle,
  clearThrottleCache,
  getThrottleCache,
  parseRate,
  ScopedRateThrottle,
  setThrottleCache,
  UserRateThrottle,
} from "./throttle.ts";
import { BaseAuthentication } from "../authentication/authentication.ts";
import type { AuthenticatedUser } from "../authentication/authentication.ts";
import { BasePermission, IsAuthenticated } from "../permissions/permission.ts";
import { ViewSet } from "../viewsets/viewset.ts";
import type { HttpMethod, ViewSetContext } from "../viewsets/viewset.ts";

// ============================================================================
// Helpers
// ============================================================================

function makeContext(overrides: Partial<ViewSetContext> = {}): ViewSetContext {
  return {
    request: new Request("http://localhost/api/test/"),
    params: {},
    action: "list",
    ...overrides,
  };
}

function makeAuthContext(
  userId: number | string = 1,
): ViewSetContext {
  return makeContext({ user: { id: userId, email: "user@test.com" } });
}

function makeAnonContext(ip?: string): ViewSetContext {
  const headers: Record<string, string> = {};
  if (ip) {
    headers["X-Forwarded-For"] = ip;
  }
  return {
    request: new Request("http://localhost/api/test/", { headers }),
    params: {},
    action: "list",
  };
}

// ============================================================================
// parseRate tests
// ============================================================================

Deno.test("parseRate: parses per-second rate", () => {
  const rate = parseRate("5/second");
  assertExists(rate);
  assertEquals(rate.numRequests, 5);
  assertEquals(rate.duration, 1);
});

Deno.test("parseRate: parses per-minute rate", () => {
  const rate = parseRate("60/minute");
  assertExists(rate);
  assertEquals(rate.numRequests, 60);
  assertEquals(rate.duration, 60);
});

Deno.test("parseRate: parses per-hour rate", () => {
  const rate = parseRate("1000/hour");
  assertExists(rate);
  assertEquals(rate.numRequests, 1000);
  assertEquals(rate.duration, 3600);
});

Deno.test("parseRate: parses per-day rate", () => {
  const rate = parseRate("100/day");
  assertExists(rate);
  assertEquals(rate.numRequests, 100);
  assertEquals(rate.duration, 86400);
});

Deno.test("parseRate: returns null for null input", () => {
  assertEquals(parseRate(null), null);
  assertEquals(parseRate(undefined), null);
});

Deno.test("parseRate: throws on invalid format", () => {
  let threw = false;
  try {
    parseRate("invalid");
  } catch (_e) {
    threw = true;
  }
  assertEquals(threw, true);
});

Deno.test("parseRate: throws on invalid period", () => {
  let threw = false;
  try {
    parseRate("100/week");
  } catch (_e) {
    threw = true;
  }
  assertEquals(threw, true);
});

Deno.test("parseRate: throws on non-positive number", () => {
  let threw = false;
  try {
    parseRate("0/day");
  } catch (_e) {
    threw = true;
  }
  assertEquals(threw, true);
});

// ============================================================================
// AnonRateThrottle tests
// ============================================================================

Deno.test({
  name: "AnonRateThrottle: allows requests within limit",
  fn() {
    clearThrottleCache();
    const throttle = new AnonRateThrottle();
    throttle.setRate("3/minute");
    const ctx = makeAnonContext("192.168.1.1");

    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
  },
});

Deno.test({
  name: "AnonRateThrottle: blocks after limit exceeded",
  fn() {
    clearThrottleCache();
    const throttle = new AnonRateThrottle();
    throttle.setRate("3/minute");
    const ctx = makeAnonContext("10.0.0.1");

    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), false); // 4th request blocked
  },
});

Deno.test({
  name: "AnonRateThrottle: does not throttle authenticated users",
  fn() {
    clearThrottleCache();
    const throttle = new AnonRateThrottle();
    throttle.setRate("1/minute");
    const ctx = makeAuthContext(42);

    // Authenticated requests are not throttled by AnonRateThrottle
    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
  },
});

Deno.test({
  name: "AnonRateThrottle: uses X-Forwarded-For header for IP",
  fn() {
    clearThrottleCache();
    const throttle = new AnonRateThrottle();
    throttle.setRate("2/minute");

    const ctx1 = makeAnonContext("1.2.3.4");
    const ctx2 = makeAnonContext("5.6.7.8");

    // Two different IPs should have separate limits
    assertEquals(throttle.allowRequest(ctx1), true);
    assertEquals(throttle.allowRequest(ctx1), true);
    assertEquals(throttle.allowRequest(ctx1), false); // 1.2.3.4 exceeded

    assertEquals(throttle.allowRequest(ctx2), true); // 5.6.7.8 not affected
  },
});

Deno.test({
  name: "AnonRateThrottle: allows all when no rate set",
  fn() {
    clearThrottleCache();
    const throttle = new AnonRateThrottle();
    // No rate set
    const ctx = makeAnonContext("1.1.1.1");

    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
  },
});

Deno.test({
  name: "AnonRateThrottle: scope is 'anon'",
  fn() {
    const throttle = new AnonRateThrottle();
    assertEquals(throttle.scope, "anon");
  },
});

// ============================================================================
// UserRateThrottle tests
// ============================================================================

Deno.test({
  name: "UserRateThrottle: allows requests within limit",
  fn() {
    clearThrottleCache();
    const throttle = new UserRateThrottle();
    throttle.setRate("3/minute");
    const ctx = makeAuthContext(1);

    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
  },
});

Deno.test({
  name: "UserRateThrottle: blocks after limit exceeded",
  fn() {
    clearThrottleCache();
    const throttle = new UserRateThrottle();
    throttle.setRate("2/minute");
    const ctx = makeAuthContext(99);

    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), false); // 3rd request blocked
  },
});

Deno.test({
  name: "UserRateThrottle: different users have separate limits",
  fn() {
    clearThrottleCache();
    const throttle = new UserRateThrottle();
    throttle.setRate("2/minute");

    const ctx1 = makeAuthContext(1);
    const ctx2 = makeAuthContext(2);

    assertEquals(throttle.allowRequest(ctx1), true);
    assertEquals(throttle.allowRequest(ctx1), true);
    assertEquals(throttle.allowRequest(ctx1), false); // user 1 exceeded

    assertEquals(throttle.allowRequest(ctx2), true); // user 2 not affected
  },
});

Deno.test({
  name: "UserRateThrottle: does not throttle anonymous users",
  fn() {
    clearThrottleCache();
    const throttle = new UserRateThrottle();
    throttle.setRate("1/minute");
    const ctx = makeAnonContext();

    // Anonymous requests not throttled by UserRateThrottle
    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
  },
});

Deno.test({
  name: "UserRateThrottle: scope is 'user'",
  fn() {
    const throttle = new UserRateThrottle();
    assertEquals(throttle.scope, "user");
  },
});

// ============================================================================
// ScopedRateThrottle tests
// ============================================================================

Deno.test({
  name: "ScopedRateThrottle: allows requests within limit (anon)",
  fn() {
    clearThrottleCache();
    const throttle = new ScopedRateThrottle();
    throttle.scope = "burst";
    throttle.setRate("3/minute");
    const ctx = makeAnonContext();

    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
  },
});

Deno.test({
  name: "ScopedRateThrottle: blocks after limit exceeded",
  fn() {
    clearThrottleCache();
    const throttle = new ScopedRateThrottle();
    throttle.scope = "sustained";
    throttle.setRate("2/day");
    const ctx = makeAuthContext(5);

    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), true);
    assertEquals(throttle.allowRequest(ctx), false);
  },
});

Deno.test({
  name: "ScopedRateThrottle: different scopes are independent",
  fn() {
    clearThrottleCache();
    const burst = new ScopedRateThrottle();
    burst.scope = "burst";
    burst.setRate("2/minute");

    const sustained = new ScopedRateThrottle();
    sustained.scope = "sustained";
    sustained.setRate("10/day");

    const ctx = makeAuthContext(1);

    assertEquals(burst.allowRequest(ctx), true);
    assertEquals(burst.allowRequest(ctx), true);
    assertEquals(burst.allowRequest(ctx), false); // burst exceeded

    assertEquals(sustained.allowRequest(ctx), true); // sustained not affected
  },
});

Deno.test({
  name: "ScopedRateThrottle: default scope is 'default'",
  fn() {
    const throttle = new ScopedRateThrottle();
    assertEquals(throttle.scope, "default");
  },
});

// ============================================================================
// waitTime tests
// ============================================================================

Deno.test({
  name: "waitTime: returns null when not throttled",
  fn() {
    clearThrottleCache();
    const throttle = new UserRateThrottle();
    throttle.setRate("5/minute");
    const ctx = makeAuthContext(10);

    throttle.allowRequest(ctx);
    assertEquals(throttle.waitTime(ctx), null);
  },
});

Deno.test({
  name: "waitTime: returns positive number when throttled",
  async fn() {
    clearThrottleCache();
    const throttle = new UserRateThrottle();
    throttle.setRate("2/minute");
    const ctx = makeAuthContext(20);

    await throttle.allowRequest(ctx);
    await throttle.allowRequest(ctx);
    await throttle.allowRequest(ctx); // throttled

    const wait = await throttle.waitTime(ctx);
    assertExists(wait);
    assertEquals(wait > 0, true);
    assertEquals(wait <= 60, true);
  },
});

// ============================================================================
// ViewSet integration tests
// ============================================================================

Deno.test({
  name: "ViewSet.checkThrottles: returns null when no throttleClasses",
  async fn() {
    clearThrottleCache();
    const vs = new ViewSet();
    const ctx = makeContext();
    assertEquals(await vs.checkThrottles(ctx), null);
  },
});

Deno.test({
  name: "ViewSet.checkThrottles: returns null when throttle allows",
  async fn() {
    clearThrottleCache();
    const vs = new ViewSet();
    vs.throttleClasses = [AnonRateThrottle];
    vs.throttleRates = { anon: "10/minute" };
    const ctx = makeAnonContext("2.2.2.2");
    assertEquals(await vs.checkThrottles(ctx), null);
  },
});

Deno.test({
  name: "ViewSet.checkThrottles: returns 429 when throttled",
  async fn() {
    clearThrottleCache();
    const vs = new ViewSet();
    vs.throttleClasses = [AnonRateThrottle];
    vs.throttleRates = { anon: "2/minute" };
    const ctx = makeAnonContext("3.3.3.3");

    await vs.checkThrottles(ctx); // 1
    await vs.checkThrottles(ctx); // 2

    // Re-create viewset to reset throttle instance (but cache persists)
    const vs2 = new ViewSet();
    vs2.throttleClasses = [AnonRateThrottle];
    vs2.throttleRates = { anon: "2/minute" };

    const response = await vs2.checkThrottles(ctx); // 3 - should be throttled
    assertExists(response);
    assertEquals(response!.status, 429);
    assertExists(response!.headers.get("Retry-After"));
  },
});

Deno.test({
  name: "ViewSet.getThrottles: applies throttleRates to scoped throttles",
  fn() {
    clearThrottleCache();
    const vs = new ViewSet();
    vs.throttleClasses = [AnonRateThrottle, UserRateThrottle];
    vs.throttleRates = { anon: "50/hour", user: "500/hour" };

    const throttles = vs.getThrottles();
    assertEquals(throttles.length, 2);
    assertEquals(throttles[0].getRate(), "50/hour");
    assertEquals(throttles[1].getRate(), "500/hour");
  },
});

// ============================================================================
// Pipeline ordering regression tests (asView: auth -> permissions -> throttles)
// ============================================================================

class HeaderUserAuth extends BaseAuthentication {
  authenticate(context: ViewSetContext): AuthenticatedUser | null {
    const userId = context.request.headers.get("X-Test-User-Id");
    if (!userId) {
      return null;
    }
    return { id: userId, email: `user-${userId}@test.com`, isAdmin: false };
  }
}

Deno.test({
  name:
    "ViewSet.asView: UserRateThrottle throttles authenticated users after performAuthentication",
  async fn() {
    clearThrottleCache();

    class ThrottledUserViewSet extends ViewSet {
      override authenticationClasses = [HeaderUserAuth];
      override permissionClasses = [IsAuthenticated];
      override throttleClasses = [UserRateThrottle];
      override throttleRates = { user: "2/minute" };

      override async list(context: ViewSetContext): Promise<Response> {
        return Response.json({ userId: context.user?.id });
      }
    }

    const view = ThrottledUserViewSet.asView(
      { GET: "list" } as Record<HttpMethod, string>,
    );

    const makeReq = (userId: string) =>
      new Request("http://localhost/api/items/", {
        headers: { "X-Test-User-Id": userId },
      });

    // User 1: 2 requests allowed, 3rd throttled with 429
    const r1 = await view(makeReq("alice"), {});
    assertEquals(r1.status, 200);
    const r2 = await view(makeReq("alice"), {});
    assertEquals(r2.status, 200);
    const r3 = await view(makeReq("alice"), {});
    assertEquals(r3.status, 429);
    assertExists(r3.headers.get("Retry-After"));

    // User 2 has an independent bucket and is still allowed
    const r4 = await view(makeReq("bob"), {});
    assertEquals(r4.status, 200);
  },
});

Deno.test({
  name:
    "ViewSet.asView: AnonRateThrottle throttles anonymous requests but not authenticated users",
  async fn() {
    clearThrottleCache();

    class AnonThrottledViewSet extends ViewSet {
      override authenticationClasses = [HeaderUserAuth];
      override throttleClasses = [AnonRateThrottle];
      override throttleRates = { anon: "1/minute" };

      override async list(context: ViewSetContext): Promise<Response> {
        return Response.json({ user: context.user?.id ?? "anon" });
      }
    }

    const view = AnonThrottledViewSet.asView(
      { GET: "list" } as Record<HttpMethod, string>,
    );

    // Authenticated user should NOT be throttled by AnonRateThrottle
    for (let i = 0; i < 3; i++) {
      const res = await view(
        new Request("http://localhost/api/items/", {
          headers: {
            "X-Test-User-Id": "alice",
            "X-Forwarded-For": "203.0.113.10",
          },
        }),
        {},
      );
      assertEquals(res.status, 200);
    }

    // Anonymous requests from the same IP are throttled after 1 request
    const anon1 = await view(
      new Request("http://localhost/api/items/", {
        headers: { "X-Forwarded-For": "203.0.113.10" },
      }),
      {},
    );
    assertEquals(anon1.status, 200);

    const anon2 = await view(
      new Request("http://localhost/api/items/", {
        headers: { "X-Forwarded-For": "203.0.113.10" },
      }),
      {},
    );
    assertEquals(anon2.status, 429);
  },
});

Deno.test({
  name:
    "ViewSet.asView: executes performAuthentication -> checkPermissions -> checkThrottles -> action",
  async fn() {
    clearThrottleCache();
    const order: string[] = [];

    class OrderAuth extends BaseAuthentication {
      authenticate(_context: ViewSetContext): AuthenticatedUser {
        order.push("authenticate");
        return { id: 7, email: "order@test.com" };
      }
    }

    class OrderPermission extends BasePermission {
      hasPermission(context: ViewSetContext): boolean {
        order.push(`permission:${context.user?.id ?? "none"}`);
        return true;
      }
    }

    class OrderThrottle extends BaseThrottle {
      getRate(): string {
        return "10/minute";
      }

      getCacheKey(context: ViewSetContext): string | null {
        order.push(`throttle:${context.user?.id ?? "none"}`);
        return `order_${context.user?.id ?? "anon"}`;
      }
    }

    class OrderedViewSet extends ViewSet {
      override authenticationClasses = [OrderAuth];
      override permissionClasses = [OrderPermission];
      override throttleClasses = [OrderThrottle];

      override async list(_context: ViewSetContext): Promise<Response> {
        order.push("action");
        return Response.json({ ok: true });
      }
    }

    const view = OrderedViewSet.asView(
      { GET: "list" } as Record<HttpMethod, string>,
    );
    const res = await view(new Request("http://localhost/api/ordered/"), {});

    assertEquals(res.status, 200);
    assertEquals(order, [
      "authenticate",
      "permission:7",
      "throttle:7",
      "action",
    ]);
  },
});

Deno.test({
  name:
    "ViewSet.asView: permission denial short-circuits before checkThrottles runs",
  async fn() {
    clearThrottleCache();
    let throttleCalled = false;

    class SpyThrottle extends BaseThrottle {
      getRate(): string {
        return "1/minute";
      }

      getCacheKey(_context: ViewSetContext): string {
        throttleCalled = true;
        return "spy_key";
      }
    }

    class ProtectedViewSet extends ViewSet {
      override authenticationClasses = [HeaderUserAuth];
      override permissionClasses = [IsAuthenticated];
      override throttleClasses = [SpyThrottle];

      override async list(_context: ViewSetContext): Promise<Response> {
        return Response.json({ ok: true });
      }
    }

    const view = ProtectedViewSet.asView(
      { GET: "list" } as Record<HttpMethod, string>,
    );

    // Unauthenticated request fails permission check (401) without invoking throttles
    const res = await view(new Request("http://localhost/api/protected/"), {});
    assertEquals(res.status, 401);
    assertEquals(throttleCalled, false);
  },
});

// ============================================================================
// @alexi/core/cache integration tests (MemoryCache, DenoKVCache, DummyCache)
// ============================================================================

Deno.test({
  name:
    "Throttling + @alexi/core/cache: uses configured default CACHES backend automatically",
  async fn() {
    clearThrottleCache();
    resetCaches();
    setThrottleCache(null);
    try {
      const sharedCache = new MemoryCache({ keyPrefix: "rate_limits" });
      configureCaches({ default: sharedCache });

      const anon = new AnonRateThrottle();
      anon.setRate("2/minute");
      const anonCtx = makeAnonContext("198.51.100.1");

      assertEquals(await anon.allowRequest(anonCtx), true);
      assertEquals(await anon.allowRequest(anonCtx), true);
      assertEquals(await anon.allowRequest(anonCtx), false);

      const wait = await anon.waitTime(anonCtx);
      assertExists(wait);
      assertEquals(wait > 0 && wait <= 60, true);

      // Verify state was stored in the configured @alexi/core/cache backend
      assertEquals(
        await sharedCache.hasKey("throttle_anon_198.51.100.1"),
        true,
      );

      // UserRateThrottle & ScopedRateThrottle also use the configured cache
      const userThrottle = new UserRateThrottle();
      userThrottle.setRate("1/minute");
      const userCtx = makeAuthContext("u-42");
      assertEquals(await userThrottle.allowRequest(userCtx), true);
      assertEquals(await userThrottle.allowRequest(userCtx), false);
      assertEquals(await sharedCache.hasKey("throttle_user_u-42"), true);

      const scoped = new ScopedRateThrottle();
      scoped.scope = "burst";
      scoped.setRate("1/minute");
      assertEquals(await scoped.allowRequest(userCtx), true);
      assertEquals(await scoped.allowRequest(userCtx), false);
      assertEquals(await sharedCache.hasKey("throttle_burst_u-42"), true);
    } finally {
      resetCaches();
      setThrottleCache(null);
    }
  },
});

Deno.test({
  name:
    "Throttling + DenoKVCache: enforces distributed rate limits across ViewSet instances",
  async fn() {
    clearThrottleCache();
    resetCaches();
    setThrottleCache(null);
    const kv = await Deno.openKv(":memory:");
    try {
      // Two independent DenoKVCache instances sharing the same Deno.Kv
      // simulate two Deno Deploy isolates sharing distributed state.
      const isolateACache = new DenoKVCache({ kv, keyPrefix: "edge_rl" });
      const isolateBCache = new DenoKVCache({ kv, keyPrefix: "edge_rl" });

      class IsolateAViewSet extends ViewSet {
        override throttleClasses = [AnonRateThrottle];
        override throttleRates = { anon: "2/minute" };
        override throttleCache = isolateACache;

        override async list(): Promise<Response> {
          return Response.json({ isolate: "A" });
        }
      }

      class IsolateBViewSet extends ViewSet {
        override throttleClasses = [AnonRateThrottle];
        override throttleRates = { anon: "2/minute" };
        override throttleCache = isolateBCache;

        override async list(): Promise<Response> {
          return Response.json({ isolate: "B" });
        }
      }

      const viewA = IsolateAViewSet.asView(
        { GET: "list" } as Record<HttpMethod, string>,
      );
      const viewB = IsolateBViewSet.asView(
        { GET: "list" } as Record<HttpMethod, string>,
      );

      const makeReq = () =>
        new Request("http://localhost/api/items/", {
          headers: { "X-Forwarded-For": "203.0.113.55" },
        });

      // Request 1 hits isolate A -> 200
      assertEquals((await viewA(makeReq(), {})).status, 200);
      // Request 2 hits isolate B -> 200 (sees count=1, writes count=2)
      assertEquals((await viewB(makeReq(), {})).status, 200);
      // Request 3 hits isolate A -> 429 Too Many Requests!
      const r3 = await viewA(makeReq(), {});
      assertEquals(r3.status, 429);
      assertExists(r3.headers.get("Retry-After"));
    } finally {
      kv.close();
      resetCaches();
      setThrottleCache(null);
    }
  },
});

Deno.test({
  name:
    "Throttling + @alexi/core/cache: supports cacheAlias, setThrottleCache, and DummyCache",
  async fn() {
    clearThrottleCache();
    resetCaches();
    setThrottleCache(null);
    try {
      const throttleMem = new MemoryCache({ keyPrefix: "named_throttle" });
      const dummy = new DummyCache();
      configureCaches({
        default: dummy,
        throttles: throttleMem,
      });

      // Default DummyCache allows unlimited requests (dev/test no-op)
      const dummyThrottle = new UserRateThrottle();
      dummyThrottle.setRate("1/minute");
      const userCtx = makeAuthContext(77);
      assertEquals(await dummyThrottle.allowRequest(userCtx), true);
      assertEquals(await dummyThrottle.allowRequest(userCtx), true);
      assertEquals(await dummyThrottle.allowRequest(userCtx), true);

      // ViewSet pointing to named alias "throttles" enforces limit via throttleMem
      class AliasViewSet extends ViewSet {
        override authenticationClasses = [HeaderUserAuth];
        override throttleClasses = [UserRateThrottle];
        override throttleRates = { user: "1/minute" };
        override throttleCache = "throttles";

        override async list(): Promise<Response> {
          return Response.json({ ok: true });
        }
      }

      const view = AliasViewSet.asView(
        { GET: "list" } as Record<HttpMethod, string>,
      );
      const req = () =>
        new Request("http://localhost/api/alias/", {
          headers: { "X-Test-User-Id": "77" },
        });
      assertEquals((await view(req(), {})).status, 200);
      assertEquals((await view(req(), {})).status, 429);

      // setThrottleCache overrides default globally
      setThrottleCache("throttles");
      assertEquals(getThrottleCache(), "throttles");
      const globalThrottle = new AnonRateThrottle();
      globalThrottle.setRate("1/minute");
      const anonCtx = makeAnonContext("192.0.2.9");
      assertEquals(await globalThrottle.allowRequest(anonCtx), true);
      assertEquals(await globalThrottle.allowRequest(anonCtx), false);
    } finally {
      resetCaches();
      setThrottleCache(null);
    }
  },
});
