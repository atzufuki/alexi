/**
 * Unit tests for `@alexi/core/sessions` and session-backed authentication.
 */

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { Application } from "../application.ts";
import { AbstractUser } from "../auth/models/mod.ts";
import { AuthenticationMiddleware } from "../auth/middleware.ts";
import {
  getRequestUser,
  getRequestUserInstance,
  loginRequired,
  permissionRequired,
} from "../auth/decorators.ts";
import { configureSettings, resetSettings } from "../conf.ts";
import { DenoKVBackend } from "../db/backends/denokv/mod.ts";
import { Manager } from "../db/models/manager.ts";
import { reset as resetDb, setBackend } from "../db/mod.ts";
import { setup } from "../setup.ts";
import { ImproperlyConfigured, PermissionDenied } from "../exceptions/mod.ts";
import {
  buildCsrfCookieHeader,
  CSRF_HEADER_NAME,
  generateCsrfToken,
} from "../middleware/csrf.ts";
import { path } from "../urls/mod.ts";
import { authContextProcessor } from "../views/context_processors.ts";
import {
  DatabaseSessionBackend,
  DenoKVSessionBackend,
  getSession,
  getSessionUser,
  login,
  logout,
  MemorySessionBackend,
  Session,
  SESSION_AUTH_USER_HASH_KEY,
  SESSION_AUTH_USER_ID_KEY,
  SessionAuthentication,
  SessionMiddleware,
  sessionMiddleware,
  SessionModel,
  SessionsConfig,
  SignedCookieSessionBackend,
} from "./mod.ts";
import { signJsonPayload } from "./signing.ts";
import {
  APIView,
  IsAuthenticated,
  JWTAuthentication,
  SessionAuthentication as DrfSessionAuthentication,
} from "../../restframework/mod.ts";
import { createTokenPair } from "../auth/jwt.ts";

// =============================================================================
// Helpers
// =============================================================================

const TEST_SECRET = "test-super-secret-key-for-sessions-492";

function extractSetCookie(
  response: Response,
  cookieName = "sessionid",
): string | null {
  const cookies = response.headers.getSetCookie();
  for (const header of cookies) {
    if (header.startsWith(`${cookieName}=`)) {
      return header;
    }
  }
  return null;
}

function extractCookieValue(
  response: Response,
  cookieName = "sessionid",
): string | null {
  const header = extractSetCookie(response, cookieName);
  if (!header) return null;
  const firstPart = header.split(";")[0];
  const eqIdx = firstPart.indexOf("=");
  return eqIdx === -1 ? null : firstPart.slice(eqIdx + 1);
}

class TestUserModel extends AbstractUser {
  static objects = new Manager(TestUserModel);
  static override meta = { dbTable: "test_session_users" };
}

// =============================================================================
// 1. MemorySessionBackend
// =============================================================================

Deno.test("MemorySessionBackend: save, load, exists, delete, isolation", async () => {
  const backend = new MemorySessionBackend();
  const key = await backend.save("k1", { user: "alice", count: 1 }, 60);
  assertEquals(key, "k1");
  assertEquals(await backend.exists("k1"), true);

  const loaded = await backend.load("k1");
  assertEquals(loaded, { user: "alice", count: 1 });

  // Mutating returned object must not affect stored state
  loaded!.count = 999;
  const loadedAgain = await backend.load("k1");
  assertEquals(loadedAgain, { user: "alice", count: 1 });

  await backend.delete("k1");
  assertEquals(await backend.exists("k1"), false);
  assertEquals(await backend.load("k1"), null);
});

Deno.test("MemorySessionBackend: expiration and clearExpired", async () => {
  const backend = new MemorySessionBackend();
  await backend.save("expired", { a: 1 }, 0);
  await backend.save("active", { b: 2 }, 3600);

  // Wait 5ms so expiresAt (Date.now() + 0) is strictly in the past
  await new Promise((r) => setTimeout(r, 5));

  assertEquals(await backend.exists("expired"), false);
  assertEquals(await backend.load("expired"), null);
  assertEquals(await backend.exists("active"), true);

  await backend.save("expired2", { c: 3 }, 0);
  await new Promise((r) => setTimeout(r, 5));
  await backend.clearExpired();
  assertEquals(backend.size, 1);
});

// =============================================================================
// 2. SignedCookieSessionBackend
// =============================================================================

Deno.test("SignedCookieSessionBackend: HMAC-SHA256 sign, verify, UTF-8, tamper & expiry rejection", async () => {
  const backend = new SignedCookieSessionBackend({ secretKey: TEST_SECRET });

  const token = await backend.save(
    "sid-1",
    { name: "Älämölö 🚀", roles: ["editor"] },
    60,
  );
  assertEquals(token.split(".").length, 2);
  assertEquals(await backend.exists(token), true);

  const loaded = await backend.load(token);
  assertEquals(loaded, { name: "Älämölö 🚀", roles: ["editor"] });

  // Tamper payload
  const [payloadPart, sigPart] = token.split(".");
  const tamperedPayload = `${payloadPart.slice(0, -1)}${
    payloadPart.endsWith("A") ? "B" : "A"
  }.${sigPart}`;
  assertEquals(await backend.load(tamperedPayload), null);

  // Tamper signature (including the final character, which must be rejected canonically)
  const tamperedSig = `${payloadPart}.${sigPart.slice(0, -1)}${
    sigPart.endsWith("A") ? "B" : "A"
  }`;
  assertEquals(await backend.load(tamperedSig), null);

  // Tamper leading signature character
  const tamperedSigStart = `${payloadPart}.${
    sigPart.startsWith("A") ? "B" : "A"
  }${sigPart.slice(1)}`;
  assertEquals(await backend.load(tamperedSigStart), null);

  // Wrong secret key
  const wrongKeyBackend = new SignedCookieSessionBackend({
    secretKey: "completely-different-secret",
  });
  assertEquals(await wrongKeyBackend.load(token), null);

  // Different salt (domain separation)
  const diffSaltBackend = new SignedCookieSessionBackend({
    secretKey: TEST_SECRET,
    salt: "other.salt",
  });
  assertEquals(await diffSaltBackend.load(token), null);

  // Expired signed cookie
  const expiredToken = await backend.save("sid-exp", { x: 1 }, 0);
  await new Promise((r) => setTimeout(r, 5));
  assertEquals(await backend.load(expiredToken), null);
  assertEquals(await backend.exists(expiredToken), false);
});

Deno.test("SignedCookieSessionBackend: throws ImproperlyConfigured without SECRET_KEY", async () => {
  resetSettings();
  const prevEnv = Deno.env.get("SECRET_KEY");
  try {
    Deno.env.delete("SECRET_KEY");
    const backend = new SignedCookieSessionBackend();
    await assertRejects(
      () => backend.save("k", { a: 1 }, 60),
      ImproperlyConfigured,
    );
  } finally {
    if (prevEnv !== undefined) Deno.env.set("SECRET_KEY", prevEnv);
    resetSettings();
  }
});

Deno.test("SignedCookieSessionBackend: repeated saves keep cookie size constant and preserve cycleKey/flush", async () => {
  const backend = new SignedCookieSessionBackend({ secretKey: TEST_SECRET });

  // 1. Repeated direct backend.save(previousToken, ...) calls keep size constant
  const initialToken = await backend.save("sid-stable", { count: 0 }, 3600);
  const initialLength = initialToken.length;
  let token = initialToken;
  for (let i = 1; i <= 25; i++) {
    const data = await backend.load(token);
    assertEquals(data, { count: i - 1 });
    token = await backend.save(token, { count: i }, 3600);
    assert(
      token.length < 4096,
      `Cookie exceeded 4 KB on save #${i}: ${token.length} bytes`,
    );
    assert(
      Math.abs(token.length - initialLength) <= 8,
      `Cookie size drifted on save #${i}: ${token.length} vs ${initialLength}`,
    );
  }
  assertEquals(await backend.load(token), { count: 25 });

  // 2. Repeated SessionMiddleware round-trips keep cookie size constant and
  // keep session.sessionKey separate from the signed cookie token
  const app = new Application({
    middleware: [sessionMiddleware({ store: backend, cookieAge: 3600 })],
    urls: [
      path("inc/", async (req) => {
        const s = getSession(req)!;
        const nextCount = (s.get<number>("count") ?? 0) + 1;
        s.set("count", nextCount);
        return Response.json({
          count: nextCount,
          key: s.sessionKey,
        });
      }),
      path("rotate/", async (req) => {
        const s = getSession(req)!;
        const beforeKey = s.sessionKey;
        await s.cycleKey();
        return Response.json({
          beforeKey,
          afterKey: s.sessionKey,
          count: s.get("count"),
        });
      }),
      path("flush/", async (req) => {
        const s = getSession(req)!;
        await s.flush();
        return new Response("flushed");
      }),
      path("read/", async (req) => {
        return Response.json({ count: getSession(req)!.get("count") ?? null });
      }),
    ],
  });

  let cookie = "";
  let firstCookieLen = 0;
  let stableSessionKey: string | null = null;
  for (let i = 1; i <= 25; i++) {
    const req = new Request("http://localhost/inc/", {
      headers: cookie ? { Cookie: `sessionid=${cookie}` } : {},
    });
    const res = await app.handler(req);
    const body = await res.json();
    assertEquals(body.count, i);

    const nextCookie = extractCookieValue(res)!;
    assert(nextCookie && nextCookie.includes("."));
    if (i === 1) {
      firstCookieLen = nextCookie.length;
    } else {
      if (i === 2) {
        stableSessionKey = body.key;
      } else {
        assertEquals(body.key, stableSessionKey);
      }
      assert(
        body.key !== null && !body.key.includes("."),
        `Expected logical sessionKey, got token: ${body.key}`,
      );
      assert(
        Math.abs(nextCookie.length - firstCookieLen) <= 8,
        `Middleware cookie drifted on save #${i}: ${nextCookie.length} vs ${firstCookieLen}`,
      );
      assert(nextCookie.length < 4096);
    }
    cookie = nextCookie;
  }

  // 3. cycleKey() rotates both logical sessionKey and signed cookie value
  // while preserving data and keeping cookie length constant
  const cookieBeforeRotate = cookie;
  const rRotate = await app.handler(
    new Request("http://localhost/rotate/", {
      headers: { Cookie: `sessionid=${cookieBeforeRotate}` },
    }),
  );
  const rotateBody = await rRotate.json();
  assertEquals(rotateBody.count, 25);
  assertNotEquals(rotateBody.afterKey, rotateBody.beforeKey);
  assert(!rotateBody.afterKey.includes("."));
  const cookieAfterRotate = extractCookieValue(rRotate)!;
  assertNotEquals(cookieAfterRotate, cookieBeforeRotate);
  assertEquals(cookieAfterRotate.length, cookieBeforeRotate.length);

  // 4. flush() expires the cookie via Max-Age=0
  const rFlush = await app.handler(
    new Request("http://localhost/flush/", {
      headers: { Cookie: `sessionid=${cookieAfterRotate}` },
    }),
  );
  assertStringIncludes(extractSetCookie(rFlush)!, "Max-Age=0");
  const rAfterFlush = await app.handler(new Request("http://localhost/read/"));
  assertEquals(await rAfterFlush.json(), { count: null });

  // 5. Legacy bloated cookie (signed token nested inside `k`) recovers on next save
  const bloatedLegacyToken = await signJsonPayload(
    {
      d: { legacy: true },
      e: Date.now() + 60_000,
      k: `${"a".repeat(200)}.${"b".repeat(43)}`,
    },
    TEST_SECRET,
    "alexi.sessions.signed_cookie",
  );
  assert(bloatedLegacyToken.length > 300);
  const legacySession = new Session({
    store: backend,
    sessionKey: bloatedLegacyToken,
  });
  await legacySession.load();
  assertEquals(legacySession.get("legacy"), true);
  assert(legacySession.sessionKey !== null);
  assert(!legacySession.sessionKey!.includes("."));
  const repairedCookie = await legacySession.save();
  assert(repairedCookie.length < bloatedLegacyToken.length);
  assertEquals(await backend.load(repairedCookie), { legacy: true });

  // 6. Tampered or oversized key passed directly to save() is never embedded
  const tamperedToken = `${cookieAfterRotate}tampered`;
  const fromTampered = await backend.save(tamperedToken, { safe: 1 }, 60);
  assert(fromTampered.length < 250);
  assertEquals(await backend.load(fromTampered), { safe: 1 });

  const fromOversized = await backend.save("x".repeat(500), { safe: 2 }, 60);
  assert(fromOversized.length < 250);
  assertEquals(await backend.load(fromOversized), { safe: 2 });
});

// =============================================================================
// 3. DenoKVSessionBackend
// =============================================================================

Deno.test("DenoKVSessionBackend: save, load, exists, delete, clearExpired", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const backend = new DenoKVSessionBackend({
      kv,
      keyPrefix: ["test_sessions"],
    });

    const cookieVal = await backend.save("kv-1", { cart: [1, 2, 3] }, 60);
    assertEquals(cookieVal, "kv-1");
    assertEquals(await backend.exists("kv-1"), true);
    assertEquals(await backend.load("kv-1"), { cart: [1, 2, 3] });

    // Expired entry
    await backend.save("kv-expired", { stale: true }, 0);
    await new Promise((r) => setTimeout(r, 5));
    await backend.clearExpired();
    assertEquals(await backend.load("kv-expired"), null);

    // Delete
    await backend.delete("kv-1");
    assertEquals(await backend.exists("kv-1"), false);
    assertEquals(await backend.load("kv-1"), null);
  } finally {
    kv.close();
  }
});

// =============================================================================
// 4. DatabaseSessionBackend
// =============================================================================

Deno.test("DatabaseSessionBackend: save (insert + upsert), load, delete, clearExpired", async () => {
  const dbBackend = new DenoKVBackend({
    name: "test_db_sessions",
    path: ":memory:",
  });
  await dbBackend.connect();
  try {
    const backend = new DatabaseSessionBackend({ backend: dbBackend });

    // Insert
    const key = await backend.save("db-key-1", { theme: "dark" }, 300);
    assertEquals(key, "db-key-1");
    assertEquals(await backend.exists("db-key-1"), true);
    assertEquals(await backend.load("db-key-1"), { theme: "dark" });

    // Upsert update
    await backend.save("db-key-1", { theme: "light", page: 2 }, 300);
    assertEquals(await backend.load("db-key-1"), { theme: "light", page: 2 });

    // Expired row cleanup
    await backend.save("db-key-exp", { old: true }, 0);
    await new Promise((r) => setTimeout(r, 5));
    await backend.clearExpired();
    assertEquals(await backend.load("db-key-exp"), null);
    assertEquals(
      await SessionModel.objects.using(dbBackend).filter({
        sessionKey: "db-key-exp",
      }).first(),
      null,
    );

    // Delete
    await backend.delete("db-key-1");
    assertEquals(await backend.exists("db-key-1"), false);
  } finally {
    await dbBackend.disconnect();
  }
});

// =============================================================================
// 5. Session Wrapper API
// =============================================================================

Deno.test("Session: get/set/delete/has/keys/clear/setExpiry/cycleKey/flush", async () => {
  const store = new MemorySessionBackend();
  const session = new Session({ store });

  assertEquals(session.isEmpty(), true);
  assertEquals(session.accessed, false);
  assertEquals(session.modified, false);

  assertEquals(session.get("missing", "fallback"), "fallback");
  assertEquals(session.accessed, true);
  assertEquals(session.modified, false);

  session.set("foo", "bar");
  session.set("num", 42);
  assertEquals(session.modified, true);
  assertEquals(session.has("foo"), true);
  assertEquals(session.keys(), ["foo", "num"]);
  assertEquals(session.toJSON(), { foo: "bar", num: 42 });

  const oldKey = await session.save();
  assert(oldKey.length > 0);
  assertEquals(session.sessionKey, oldKey);
  assertEquals(await store.exists(oldKey), true);

  // cycleKey rotates key, preserves data, removes old key
  await session.cycleKey();
  assertNotEquals(session.sessionKey, oldKey);
  assertEquals(await store.exists(oldKey), false);
  assertEquals(session.get("foo"), "bar");
  const rotatedKey = await session.save();
  assertEquals(await store.exists(rotatedKey), true);

  // setExpiry
  session.setExpiry(0);
  assertEquals(session.getExpireAtBrowserClose(), true);
  session.setExpiry(600);
  assertEquals(session.getExpireAtBrowserClose(), false);
  assertEquals(session.getExpiryAge(), 600);
  session.setExpiry(null);
  assertEquals(session.getExpiryAge(), 1_209_600);

  // delete key
  assertEquals(session.delete("num"), true);
  assertEquals(session.delete("num"), false);

  // clear keeps sessionKey
  session.clear();
  assertEquals(session.keys(), []);
  assertEquals(session.sessionKey, rotatedKey);

  // flush deletes from store and resets key
  await session.flush();
  assertEquals(session.isFlushed, true);
  assertEquals(session.isEmpty(), true);
  assertEquals(await store.exists(rotatedKey), false);
});

// =============================================================================
// 6. SessionMiddleware & Cookie Security Attributes
// =============================================================================

Deno.test("SessionMiddleware: instantiated once, persists across requests, cookie flags, Vary, flush, cycleKey", async () => {
  const store = new MemorySessionBackend();
  let middlewareInstantiations = 0;

  class CountingSessionMiddleware extends SessionMiddleware {
    constructor(next: (req?: Request) => Promise<Response>) {
      super(next, {
        store,
        cookieName: "sid",
        cookieAge: 3600,
        cookieSecure: true,
        cookieHttpOnly: true,
        cookieSameSite: "Strict",
        cookiePath: "/",
      });
      middlewareInstantiations++;
    }
  }

  const app = new Application({
    middleware: [CountingSessionMiddleware],
    urls: [
      path("untouched/", async () => new Response("ok")),
      path("read/", async (req) => {
        const s = getSession(req)!;
        return Response.json({ count: s.get("count", 0) });
      }),
      path("inc/", async (req) => {
        const s = getSession(req)!;
        const nextVal = (s.get<number>("count") ?? 0) + 1;
        s.set("count", nextVal);
        return Response.json({ count: nextVal });
      }),
      path("rotate/", async (req) => {
        const s = getSession(req)!;
        await s.cycleKey();
        return Response.json({ key: s.sessionKey, count: s.get("count") });
      }),
      path("flush/", async (req) => {
        const s = getSession(req)!;
        await s.flush();
        return new Response("flushed");
      }),
      path("browser-close/", async (req) => {
        const s = getSession(req)!;
        s.set("temp", true);
        s.setExpiry(0);
        return new Response("ok");
      }),
    ],
  });

  // 1. Untouched request emits neither Set-Cookie nor Vary
  const r0 = await app.handler(new Request("http://localhost/untouched/"));
  assertEquals(extractSetCookie(r0, "sid"), null);
  assertEquals(r0.headers.get("Vary"), null);

  // 2. Read-only access adds Vary: Cookie without Set-Cookie
  const rRead = await app.handler(new Request("http://localhost/read/"));
  assertEquals(await rRead.json(), { count: 0 });
  assertEquals(extractSetCookie(rRead, "sid"), null);
  assertStringIncludes(rRead.headers.get("Vary") ?? "", "Cookie");

  // 3. Write creates session and sets HttpOnly/SameSite/Secure cookie
  const r1 = await app.handler(new Request("http://localhost/inc/"));
  assertEquals(await r1.json(), { count: 1 });
  const setCookie1 = extractSetCookie(r1, "sid")!;
  assert(setCookie1 !== null);
  assertStringIncludes(setCookie1, "HttpOnly");
  assertStringIncludes(setCookie1, "Secure");
  assertStringIncludes(setCookie1, "SameSite=Strict");
  assertStringIncludes(setCookie1, "Max-Age=3600");
  const sid1 = extractCookieValue(r1, "sid")!;

  // 4. Subsequent request reads persisted session
  const r2 = await app.handler(
    new Request("http://localhost/inc/", {
      headers: { Cookie: `sid=${sid1}` },
    }),
  );
  assertEquals(await r2.json(), { count: 2 });

  // 5. Rotate key via cycleKey() preserves data and invalidates old key
  const rRot = await app.handler(
    new Request("http://localhost/rotate/", {
      headers: { Cookie: `sid=${sid1}` },
    }),
  );
  const rotBody = await rRot.json();
  assertEquals(rotBody.count, 2);
  const sid2 = extractCookieValue(rRot, "sid")!;
  assertNotEquals(sid2, sid1);
  assertEquals(await store.exists(sid1), false);
  assertEquals(await store.exists(sid2), true);

  // 6. Flush deletes cookie (Max-Age=0) and store entry
  const rFlush = await app.handler(
    new Request("http://localhost/flush/", {
      headers: { Cookie: `sid=${sid2}` },
    }),
  );
  const delCookie = extractSetCookie(rFlush, "sid")!;
  assertStringIncludes(delCookie, "Max-Age=0");
  assertEquals(await store.exists(sid2), false);

  // 7. Browser-close session omits Max-Age
  const rBc = await app.handler(new Request("http://localhost/browser-close/"));
  const bcCookie = extractSetCookie(rBc, "sid")!;
  assert(!bcCookie.includes("Max-Age="));

  // Verify middleware was instantiated strictly ONCE at startup
  assertEquals(middlewareInstantiations, 1);
});

Deno.test("SessionMiddleware: reads settings lazily from @alexi/core/conf with SignedCookieSessionBackend", async () => {
  configureSettings({
    SECRET_KEY: TEST_SECRET,
    SESSION_ENGINE: "signed_cookie",
    SESSION_COOKIE_NAME: "alexi_sid",
    SESSION_COOKIE_SAMESITE: "Lax",
  });
  try {
    const app = new Application({
      middleware: [SessionMiddleware],
      urls: [
        path("set/", async (req) => {
          getSession(req)!.set("greeting", "hello");
          return new Response("set");
        }),
        path("get/", async (req) => {
          return Response.json({
            greeting: getSession(req)!.get("greeting") ?? null,
          });
        }),
      ],
    });

    const r1 = await app.handler(new Request("http://localhost/set/"));
    const signedCookie = extractCookieValue(r1, "alexi_sid")!;
    assert(signedCookie && signedCookie.includes("."));

    const r2 = await app.handler(
      new Request("http://localhost/get/", {
        headers: { Cookie: `alexi_sid=${signedCookie}` },
      }),
    );
    assertEquals(await r2.json(), { greeting: "hello" });

    // Tampered cookie is treated as anonymous empty session
    const rTampered = await app.handler(
      new Request("http://localhost/get/", {
        headers: { Cookie: `alexi_sid=${signedCookie}tampered` },
      }),
    );
    assertEquals(await rTampered.json(), { greeting: null });
  } finally {
    resetSettings();
  }
});

// =============================================================================
// 7. Session-Backed Auth: login(), logout(), AuthenticationMiddleware
// =============================================================================

Deno.test("Session auth: login(), logout(), cycleKey fixation protection, AuthenticationMiddleware & decorators", async () => {
  const store = new MemorySessionBackend();

  const app = new Application({
    middleware: [
      sessionMiddleware({ store }),
      AuthenticationMiddleware,
    ],
    urls: [
      path("cart/", async (req) => {
        getSession(req)!.set("cart", ["book"]);
        return new Response("added");
      }),
      path("login/", async (req) => {
        const body = await req.json();
        await login(req, {
          id: body.id,
          email: body.email,
          isAdmin: body.isAdmin ?? false,
        });
        const user = getRequestUser(req);
        return Response.json({ loggedIn: user });
      }),
      path(
        "me/",
        loginRequired(async (req) => {
          const user = getRequestUser(req);
          const tplCtx = authContextProcessor(req);
          return Response.json({
            user,
            tplUser: tplCtx.user,
            cart: getSession(req)!.get("cart") ?? null,
          });
        }),
      ),
      path(
        "admin-only/",
        permissionRequired("admin", async (req) => {
          return Response.json({ admin: getRequestUser(req)?.email });
        }),
      ),
      path("logout/", async (req) => {
        await logout(req);
        return Response.json({ user: getRequestUser(req) ?? null });
      }),
    ],
  });

  // Anonymous user adds item to cart
  const rCart = await app.handler(new Request("http://localhost/cart/"));
  const anonSid = extractCookieValue(rCart)!;

  // Anonymous access to loginRequired returns 401
  const rUnauth = await app.handler(
    new Request("http://localhost/me/", {
      headers: { Cookie: `sessionid=${anonSid}` },
    }),
  );
  assertEquals(rUnauth.status, 401);

  // Login rotates session key while preserving anonymous cart
  const rLogin = await app.handler(
    new Request("http://localhost/login/", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `sessionid=${anonSid}`,
      },
      body: JSON.stringify({
        id: 7,
        email: "alice@example.com",
        isAdmin: false,
      }),
    }),
  );
  assertEquals(rLogin.status, 200);
  const authSid = extractCookieValue(rLogin)!;
  assertNotEquals(authSid, anonSid);
  assertEquals(await store.exists(anonSid), false);

  // Subsequent request authenticates via session cookie
  const rMe = await app.handler(
    new Request("http://localhost/me/", {
      headers: { Cookie: `sessionid=${authSid}` },
    }),
  );
  assertEquals(rMe.status, 200);
  const meData = await rMe.json();
  assertEquals(meData.user.id, 7);
  assertEquals(meData.user.email, "alice@example.com");
  assertEquals(meData.tplUser.id, 7);
  assertEquals(meData.cart, ["book"]);

  // Non-admin blocked from admin-only view
  const rAdminDenied = await app.handler(
    new Request("http://localhost/admin-only/", {
      headers: { Cookie: `sessionid=${authSid}` },
    }),
  );
  assertEquals(rAdminDenied.status, 403);

  // Switching to a different user flushes previous user's cart
  const rSwitch = await app.handler(
    new Request("http://localhost/login/", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `sessionid=${authSid}`,
      },
      body: JSON.stringify({
        id: 99,
        email: "admin@example.com",
        isAdmin: true,
      }),
    }),
  );
  const adminSid = extractCookieValue(rSwitch)!;
  assertNotEquals(adminSid, authSid);

  const rMeAdmin = await app.handler(
    new Request("http://localhost/me/", {
      headers: { Cookie: `sessionid=${adminSid}` },
    }),
  );
  assertEquals((await rMeAdmin.json()).cart, null);

  const rAdminOk = await app.handler(
    new Request("http://localhost/admin-only/", {
      headers: { Cookie: `sessionid=${adminSid}` },
    }),
  );
  assertEquals(rAdminOk.status, 200);
  assertEquals(await rAdminOk.json(), { admin: "admin@example.com" });

  // Logout flushes session and clears cookie
  const rLogout = await app.handler(
    new Request("http://localhost/logout/", {
      method: "POST",
      headers: { Cookie: `sessionid=${adminSid}` },
    }),
  );
  assertEquals(await rLogout.json(), { user: null });
  assertStringIncludes(extractSetCookie(rLogout)!, "Max-Age=0");
  assertEquals(await store.exists(adminSid), false);

  // Old cookie no longer authenticates
  const rAfterLogout = await app.handler(
    new Request("http://localhost/me/", {
      headers: { Cookie: `sessionid=${adminSid}` },
    }),
  );
  assertEquals(rAfterLogout.status, 401);
});

Deno.test("Session auth with ORM AbstractUser: resolves userInstance & invalidates on password change", async () => {
  configureSettings({ SECRET_KEY: TEST_SECRET });
  const dbBackend = new DenoKVBackend({
    name: "test_session_auth_orm",
    path: ":memory:",
  });
  await setup({ DATABASES: { default: dbBackend } });
  setBackend(dbBackend);

  try {
    const pwHash1 = await TestUserModel.hashPassword("initial-pass-123");
    const createdUser = await TestUserModel.objects.create({
      email: "bob@example.com",
      password: pwHash1,
      firstName: "Bob",
      isAdmin: true,
    });

    const store = new MemorySessionBackend();
    const app = new Application({
      middleware: [
        sessionMiddleware({ store }),
        AuthenticationMiddleware.configure({ userModel: TestUserModel }),
      ],
      urls: [
        path("login/", async (req) => {
          const u = await TestUserModel.objects.filter({
            email: "bob@example.com",
          }).first();
          await login(req, u!);
          return Response.json({
            hasHash: getSession(req)!.has(SESSION_AUTH_USER_HASH_KEY),
            userId: getSession(req)!.get(SESSION_AUTH_USER_ID_KEY),
          });
        }),
        path("profile/", async (req) => {
          const inst = getRequestUserInstance<TestUserModel>(req);
          if (!inst) return Response.json({ auth: false }, { status: 401 });
          return Response.json({
            auth: true,
            email: inst.email.get(),
            firstName: inst.firstName.get(),
          });
        }),
      ],
    });

    const rLogin = await app.handler(
      new Request("http://localhost/login/", { method: "POST" }),
    );
    const loginBody = await rLogin.json();
    assertEquals(loginBody.hasHash, true);
    assertEquals(loginBody.userId, createdUser.id.get());
    const sid = extractCookieValue(rLogin)!;

    // Authenticated request resolves full TestUserModel instance
    const rProfile = await app.handler(
      new Request("http://localhost/profile/", {
        headers: { Cookie: `sessionid=${sid}` },
      }),
    );
    assertEquals(rProfile.status, 200);
    assertEquals(await rProfile.json(), {
      auth: true,
      email: "bob@example.com",
      firstName: "Bob",
    });

    // Change user's password in DB -> old session is automatically invalidated!
    const pwHash2 = await TestUserModel.hashPassword("new-password-456");
    createdUser.password.set(pwHash2);
    await createdUser.save();

    const rInvalidated = await app.handler(
      new Request("http://localhost/profile/", {
        headers: { Cookie: `sessionid=${sid}` },
      }),
    );
    assertEquals(rInvalidated.status, 401);
  } finally {
    await resetDb();
    resetSettings();
  }
});

// =============================================================================
// 8. SessionAuthentication (Core + DRF APIView + CSRF Enforcement)
// =============================================================================

Deno.test("SessionAuthentication: DRF APIView auth, CSRF enforcement on unsafe methods, and JWT fallback", async () => {
  configureSettings({ SECRET_KEY: TEST_SECRET });
  try {
    const store = new MemorySessionBackend();

    class ProtectedApiView extends APIView {
      override authenticationClasses = [
        DrfSessionAuthentication,
        JWTAuthentication,
      ];
      override permissionClasses = [IsAuthenticated];

      override async get(
        ctx: { user?: { id: number | string; email?: string } },
      ): Promise<Response> {
        return Response.json({ method: "GET", user: ctx.user });
      }

      override async post(
        ctx: { user?: { id: number | string; email?: string } },
      ): Promise<Response> {
        return Response.json({ method: "POST", user: ctx.user });
      }
    }

    const app = new Application({
      middleware: [sessionMiddleware({ store })],
      urls: [
        path("login/", async (req) => {
          await login(req, { id: 42, email: "session@example.com" });
          return new Response("ok");
        }),
        path("api/secret/", ProtectedApiView.asView()),
      ],
    });

    // Login to get session cookie
    const rLogin = await app.handler(
      new Request("http://localhost/login/", { method: "POST" }),
    );
    const sid = extractCookieValue(rLogin)!;

    // 1. Safe GET with session cookie succeeds without CSRF token
    const rGet = await app.handler(
      new Request("http://localhost/api/secret/", {
        headers: { Cookie: `sessionid=${sid}` },
      }),
    );
    assertEquals(rGet.status, 200);
    assertEquals((await rGet.json()).user.email, "session@example.com");

    // 2. Unsafe POST with session cookie and NO CSRF token -> 403 CSRF Failed
    const rPostNoCsrf = await app.handler(
      new Request("http://localhost/api/secret/", {
        method: "POST",
        headers: {
          Cookie: `sessionid=${sid}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      }),
    );
    assertEquals(rPostNoCsrf.status, 403);
    assertStringIncludes((await rPostNoCsrf.json()).detail, "CSRF Failed");

    // 3. Unsafe POST with session cookie + matching CSRF cookie & header -> 200
    const csrfToken = generateCsrfToken();
    const rPostWithCsrf = await app.handler(
      new Request("http://localhost/api/secret/", {
        method: "POST",
        headers: {
          Cookie: `sessionid=${sid}; csrftoken=${csrfToken}`,
          [CSRF_HEADER_NAME]: csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      }),
    );
    assertEquals(rPostWithCsrf.status, 200);
    assertEquals((await rPostWithCsrf.json()).method, "POST");

    // 4. Anonymous request falls through SessionAuthentication to JWTAuthentication
    const { accessToken } = await createTokenPair(
      100,
      "jwt@example.com",
      false,
      TEST_SECRET,
    );
    const rJwt = await app.handler(
      new Request("http://localhost/api/secret/", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      }),
    );
    assertEquals(rJwt.status, 200);
    assertEquals((await rJwt.json()).user.email, "jwt@example.com");

    // 5. Core SessionAuthentication directly (enforceCsrf=true vs false)
    const coreAuthStrict = new SessionAuthentication({ enforceCsrf: true });
    const coreAuthRelaxed = new SessionAuthentication({ enforceCsrf: false });
    const mw = new SessionMiddleware(async (req) => {
      assertEquals(getSessionUser(req!)?.id, 42);
      await assertRejects(
        () => coreAuthStrict.authenticate(req!),
        PermissionDenied,
      );
      const u = await coreAuthRelaxed.authenticate(req!);
      assertEquals(u?.id, 42);
      return new Response("ok");
    }, { store });

    const rDirect = await mw.call(
      new Request("http://localhost/check", {
        method: "DELETE",
        headers: {
          Cookie: `sessionid=${sid}; ${
            buildCsrfCookieHeader(csrfToken).split(";")[0]
          }`,
        },
      }),
    );
    assertEquals(rDirect.status, 200);
  } finally {
    resetSettings();
  }
});

Deno.test("SessionMiddleware: saveEveryRequest refreshes cookie & 500 responses skip save", async () => {
  const store = new MemorySessionBackend();
  const app = new Application({
    middleware: [
      sessionMiddleware({ store, saveEveryRequest: true, cookieAge: 120 }),
    ],
    urls: [
      path("init/", async (req) => {
        getSession(req)!.set("v", 1);
        return new Response("ok");
      }),
      path("noop/", async () => new Response("ok")),
      path("crash/", async (req) => {
        getSession(req)!.set("v", 999);
        return new Response("err", { status: 500 });
      }),
      path("read/", async (req) => {
        return Response.json({ v: getSession(req)!.get("v") });
      }),
    ],
  });

  const rInit = await app.handler(new Request("http://localhost/init/"));
  const sid = extractCookieValue(rInit)!;

  // saveEveryRequest re-emits cookie even without modifying session
  const rNoop = await app.handler(
    new Request("http://localhost/noop/", {
      headers: { Cookie: `sessionid=${sid}` },
    }),
  );
  assert(extractSetCookie(rNoop) !== null);

  // 500 response does NOT persist modified session data
  const rCrash = await app.handler(
    new Request("http://localhost/crash/", {
      headers: { Cookie: `sessionid=${sid}` },
    }),
  );
  assertEquals(rCrash.status, 500);
  assertEquals(extractSetCookie(rCrash), null);

  const rRead = await app.handler(
    new Request("http://localhost/read/", {
      headers: { Cookie: `sessionid=${sid}` },
    }),
  );
  assertEquals(await rRead.json(), { v: 1 });
  assertEquals(SessionsConfig.name, "alexi_sessions");
});
