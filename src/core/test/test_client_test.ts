/**
 * Comprehensive unit & integration tests for `@alexi/core/test`.
 *
 * Covers:
 * - `TestClient` wrapping `Application`, `GetApplicationSettings`, active `conf`, and `{ handler }`
 * - All HTTP methods (`get`, `post`, `put`, `patch`, `delete`, `head`, `options`)
 * - JSON, form-urlencoded, multipart/form-data, polymorphic `data`, raw `body`, and query params
 * - Persistent `CookieJar` (multi-cookie, `Max-Age=0`, `Expires`, `Path`, `Domain`, `Secure`)
 * - Automatic CSRF handling vs opt-in `enforceCsrfChecks: true`
 * - Redirect following (`follow: true`, `redirectChain`, cookie persistence, RFC 9110 method rules, `maxRedirects`)
 * - Auth helpers: `forceLogin()`, `forceAuthenticate()`, `logout()` (sessions, JWT, decorators, plain views)
 * - `overrideSettings()` (sync, async, error/rejection restoration, unconfigured restoration, nesting, mail)
 * - Assertion helpers: `assertStatus()`, `assertRedirects()`, `assertContains()`, `assertNotContains()`
 */

import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1";
import { Application } from "../application.ts";
import {
  AuthenticationMiddleware,
  createTokenPair,
  getRequestUser,
  getRequestUserInstance,
  loginRequired,
  permissionRequired,
} from "../auth/mod.ts";
import {
  conf,
  configureSettings,
  isSettingsConfigured,
  resetSettings,
} from "../conf.ts";
import { ImproperlyConfigured } from "../exceptions/mod.ts";
import {
  HttpResponsePermanentRedirect,
  HttpResponseRedirect,
  JsonResponse,
  redirect,
} from "../http/mod.ts";
import { getMailSetting } from "../mail/settings.ts";
import { getMessages, MessageMiddleware, messages } from "../messages/mod.ts";
import { CsrfViewMiddleware, getCsrfToken } from "../middleware/csrf.ts";
import {
  getSession,
  getSessionUser,
  login as sessionLogin,
  logout as sessionLogout,
  MemorySessionBackend,
  SessionAuthentication,
  SessionMiddleware,
} from "../sessions/mod.ts";
import { path } from "../urls/mod.ts";
import {
  assertContains,
  AssertionError,
  assertNotContains,
  assertRedirects,
  assertStatus,
  CookieJar,
  overrideSettings,
  TestClient,
  TestResponse,
} from "./mod.ts";

// =============================================================================
// 1. TestClient Construction & HTTP Methods
// =============================================================================

Deno.test("TestClient: wraps Application and supports all HTTP methods", async () => {
  const app = new Application({
    urls: [
      path("echo/", async (request) => {
        const url = new URL(request.url);
        const body = request.method === "GET" || request.method === "HEAD"
          ? ""
          : await request.text();
        return Response.json({
          method: request.method,
          pathname: url.pathname,
          query: Object.fromEntries(url.searchParams.entries()),
          contentType: request.headers.get("Content-Type"),
          customHeader: request.headers.get("X-Custom"),
          body,
        });
      }),
      path("no-content/", () => new Response(null, { status: 204 })),
    ],
  });

  const client = new TestClient(app, {
    headers: { "X-Custom": "default-header" },
  });

  // GET
  const getRes = await client.get("/echo/");
  assertEquals(getRes instanceof TestResponse, true);
  assertEquals(getRes instanceof Response, true);
  assertStatus(getRes, 200);
  const getData = await getRes.json();
  assertEquals(getData.method, "GET");
  assertEquals(getData.customHeader, "default-header");

  // POST
  const postRes = await client.post("/echo/", {
    json: { name: "Alexi" },
    headers: { "X-Custom": "override" },
  });
  assertStatus(postRes, 200);
  const postData = await postRes.json();
  assertEquals(postData.method, "POST");
  assertEquals(postData.contentType, "application/json");
  assertEquals(postData.customHeader, "override");
  assertEquals(JSON.parse(postData.body), { name: "Alexi" });

  // PUT
  const putRes = await client.put("/echo/", { json: { updated: true } });
  assertEquals((await putRes.json()).method, "PUT");

  // PATCH
  const patchRes = await client.patch("/echo/", { json: { patched: 1 } });
  assertEquals((await patchRes.json()).method, "PATCH");

  // DELETE
  const delRes = await client.delete("/echo/");
  assertEquals((await delRes.json()).method, "DELETE");

  // OPTIONS
  const optRes = await client.options("/echo/");
  assertEquals((await optRes.json()).method, "OPTIONS");

  // HEAD (null body)
  const headRes = await client.head("/echo/");
  assertStatus(headRes, 200);
  assertEquals(await headRes.text(), "");

  // 204 No Content (null body)
  const noContentRes = await client.delete("/no-content/");
  assertStatus(noContentRes, 204);
  assertEquals(await noContentRes.text(), "");
});

Deno.test("TestClient: supports query params, form-urlencoded, multipart, data, and raw body", async () => {
  const app = new Application({
    urls: [
      path("search/", (request) => {
        const url = new URL(request.url);
        return Response.json({
          q: url.searchParams.get("q"),
          page: url.searchParams.get("page"),
          tags: url.searchParams.getAll("tag"),
          sort: url.searchParams.get("sort"),
        });
      }),
      path("form/", async (request) => {
        const text = await request.text();
        const params = new URLSearchParams(text);
        return Response.json({
          contentType: request.headers.get("Content-Type"),
          title: params.get("title"),
          tags: params.getAll("tag"),
        });
      }),
      path("upload/", async (request) => {
        const fd = await request.formData();
        const file = fd.get("file") as File | null;
        return Response.json({
          isMultipart: (request.headers.get("Content-Type") ?? "").startsWith(
            "multipart/form-data; boundary=",
          ),
          title: fd.get("title"),
          fileName: file?.name,
          fileContent: file ? await file.text() : null,
        });
      }),
      path("raw/", async (request) => {
        return Response.json({
          contentType: request.headers.get("Content-Type"),
          text: await request.text(),
        });
      }),
    ],
  });

  const client = new TestClient(app);

  // Query params merged with existing query string
  const searchRes = await client.get("/search/?sort=asc", {
    params: {
      q: "alexi",
      page: 2,
      tag: ["deno", "django"],
      ignored: undefined,
    },
  });
  assertEquals(await searchRes.json(), {
    q: "alexi",
    page: "2",
    tags: ["deno", "django"],
    sort: "asc",
  });

  // Form-urlencoded
  const formRes = await client.post("/form/", {
    form: { title: "Hello World", tag: ["a", "b"], empty: undefined },
  });
  assertEquals(await formRes.json(), {
    contentType: "application/x-www-form-urlencoded",
    title: "Hello World",
    tags: ["a", "b"],
  });

  // Multipart upload with File
  const uploadFile = new File(["hello file bytes"], "notes.txt", {
    type: "text/plain",
  });
  const mpRes = await client.post("/upload/", {
    multipart: { title: "My Doc", file: uploadFile },
  });
  assertEquals(await mpRes.json(), {
    isMultipart: true,
    title: "My Doc",
    fileName: "notes.txt",
    fileContent: "hello file bytes",
  });

  // Polymorphic `data` shorthand: plain object -> form-urlencoded
  const dataFormRes = await client.post("/form/", {
    data: { title: "Via Data", tag: "x" },
  });
  assertEquals((await dataFormRes.json()).title, "Via Data");

  // Polymorphic `data` shorthand: object with File -> multipart
  const dataFileRes = await client.post("/upload/", {
    data: { title: "Auto Multipart", file: uploadFile },
  });
  assertEquals((await dataFileRes.json()).isMultipart, true);

  // Polymorphic `data` shorthand: JSON via contentType
  const dataJsonRes = await client.post("/raw/", {
    data: { ok: true },
    contentType: "application/json",
  });
  assertEquals(await dataJsonRes.json(), {
    contentType: "application/json",
    text: '{"ok":true}',
  });

  // Raw body + contentType
  const rawRes = await client.post("/raw/", {
    body: "plain payload",
    contentType: "text/plain",
  });
  assertEquals(await rawRes.json(), {
    contentType: "text/plain",
    text: "plain payload",
  });
});

Deno.test("TestClient: wraps GetApplicationSettings and active conf lazily", async () => {
  resetSettings();
  try {
    // 1. Explicit settings object
    const clientFromSettings = new TestClient({
      DEBUG: true,
      SECRET_KEY: "test-settings-secret",
      ROOT_URLCONF: [
        path("ping/", () => JsonResponse.json({ debug: conf.DEBUG })),
      ],
    });

    const res1 = await clientFromSettings.get("/ping/");
    assertStatus(res1, 200);
    assertEquals(await res1.json(), { debug: true });

    // 2. Active conf (no target passed, only options)
    configureSettings({
      DEBUG: false,
      ROOT_URLCONF: [
        path("info/", (req) => Response.json({ url: req.url })),
      ],
    });
    const clientFromConf = new TestClient({ baseUrl: "https://api.test" });
    const res2 = await clientFromConf.get("/info/");
    assertStatus(res2, 200);
    assertEquals(await res2.json(), { url: "https://api.test/info/" });
  } finally {
    resetSettings();
  }
});

// =============================================================================
// 2. Persistent Cookie Jar
// =============================================================================

Deno.test("CookieJar & TestClient: persists multiple cookies, respects Path/Secure/Domain, and handles deletion", async () => {
  const app = new Application({
    urls: [
      path("set-cookies/", () => {
        const headers = new Headers();
        headers.append(
          "Set-Cookie",
          "theme=dark; Path=/; Expires=Wed, 01 Jan 2099 00:00:00 GMT",
        );
        headers.append("Set-Cookie", "admin_only=1; Path=/admin/");
        headers.append("Set-Cookie", "https_only=secret; Path=/; Secure");
        return new Response("ok", { headers });
      }),
      path("clear-theme/", () => {
        const headers = new Headers();
        headers.append(
          "Set-Cookie",
          "theme=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
        );
        return new Response("cleared", { headers });
      }),
      path("read/", (request) => {
        return Response.json({ cookie: request.headers.get("Cookie") ?? "" });
      }),
      path("admin/read/", (request) => {
        return Response.json({ cookie: request.headers.get("Cookie") ?? "" });
      }),
    ],
  });

  // HTTP client: `Secure` cookie should NOT be sent
  const httpClient = new TestClient(app, { baseUrl: "http://testserver" });
  const setRes = await httpClient.get("/set-cookies/");
  assertEquals(setRes.cookies["theme"], "dark");
  assertEquals(httpClient.cookies.get("theme"), "dark");
  assertEquals(httpClient.cookies.get("admin_only"), "1");
  assertEquals(httpClient.cookies.get("https_only"), "secret");

  // /read/ receives only `theme` (not admin_only due to Path, not https_only due to http:)
  const readRoot = await httpClient.get("/read/");
  assertEquals((await readRoot.json()).cookie, "theme=dark");

  // /admin/read/ receives `theme` AND `admin_only`
  const readAdmin = await httpClient.get("/admin/read/");
  const adminCookieHeader = (await readAdmin.json()).cookie as string;
  assertStringIncludes(adminCookieHeader, "theme=dark");
  assertStringIncludes(adminCookieHeader, "admin_only=1");

  // Explicit per-request Cookie header merges and overrides jar cookies
  const mergedRes = await httpClient.get("/read/", {
    headers: { Cookie: "theme=light; extra=yes" },
  });
  const mergedCookie = (await mergedRes.json()).cookie as string;
  assertStringIncludes(mergedCookie, "theme=light");
  assertStringIncludes(mergedCookie, "extra=yes");

  // Clearing cookie via Max-Age=0 removes it from jar
  await httpClient.get("/clear-theme/");
  assertEquals(httpClient.cookies.has("theme"), false);
  const afterClear = await httpClient.get("/read/");
  assertEquals((await afterClear.json()).cookie, "");

  // HTTPS client sends `Secure` cookies
  const httpsClient = new TestClient(app, { baseUrl: "https://testserver" });
  await httpsClient.get("/set-cookies/");
  const httpsRead = await httpsClient.get("/read/");
  const httpsCookie = (await httpsRead.json()).cookie as string;
  assertStringIncludes(httpsCookie, "https_only=secret");

  // Direct CookieJar unit checks
  const jar = new CookieJar();
  jar.set("a", "1", { domain: ".example.com", path: "/" });
  assertEquals(
    jar.buildCookieHeader(new URL("http://sub.example.com/test")),
    "a=1",
  );
  assertEquals(
    jar.buildCookieHeader(new URL("http://other.org/test")),
    "",
  );
  jar.set("a", "", { maxAge: 0 });
  assertEquals(jar.has("a"), false);
});

// =============================================================================
// 3. Automatic CSRF Handling & enforceCsrfChecks
// =============================================================================

Deno.test("TestClient: automatically handles CSRF by default and enforces strictly when enforceCsrfChecks=true", async () => {
  const app = new Application({
    middleware: [CsrfViewMiddleware],
    urls: [
      path("form/", (request) => {
        const token = getCsrfToken(request);
        return Response.json({ token });
      }),
      path("submit/", async (request) => {
        const contentType = request.headers.get("Content-Type") ?? "";
        if (contentType.includes("application/json")) {
          return Response.json({ ok: true, payload: await request.json() });
        }
        const text = await request.text();
        return Response.json({
          ok: true,
          title: new URLSearchParams(text).get("title"),
        });
      }),
    ],
  });

  // 1. Default mode (enforceCsrfChecks: false) — POST succeeds even before GET!
  const defaultClient = new TestClient(app);
  assertEquals(defaultClient.enforceCsrfChecks, false);

  const autoPost = await defaultClient.post("/submit/", {
    json: { title: "Auto CSRF" },
  });
  assertStatus(autoPost, 200);
  assertEquals(await autoPost.json(), {
    ok: true,
    payload: { title: "Auto CSRF" },
  });
  assertExists(defaultClient.cookies.get("csrftoken"));

  // Explicit wrong X-CSRFToken is preserved (not silently overwritten) -> 403
  const badHeaderPost = await defaultClient.post("/submit/", {
    json: { title: "Tampered" },
    headers: { "X-CSRFToken": "wrong-token" },
  });
  assertStatus(badHeaderPost, 403);

  // 2. Strict mode (enforceCsrfChecks: true)
  const strictClient = new TestClient(app, { enforceCsrfChecks: true });
  assertEquals(strictClient.enforceCsrfChecks, true);

  // POST without token -> 403 Forbidden
  const rejected1 = await strictClient.post("/submit/", {
    json: { title: "Blocked" },
  });
  assertStatus(rejected1, 403);
  await assertContains(rejected1, "CSRF");

  // GET sets csrftoken cookie in jar
  const formRes = await strictClient.get("/form/");
  assertStatus(formRes, 200);
  const csrfCookie = strictClient.cookies.get("csrftoken");
  assertExists(csrfCookie);

  // Still rejected if cookie is present but X-CSRFToken / form field is missing
  const rejected2 = await strictClient.post("/submit/", {
    form: { title: "Still Blocked" },
  });
  assertStatus(rejected2, 403);

  // Succeeds when caller submits matching X-CSRFToken header
  const viaHeader = await strictClient.post("/submit/", {
    json: { title: "Header OK" },
    headers: { "X-CSRFToken": csrfCookie },
  });
  assertStatus(viaHeader, 200);

  // Succeeds when caller submits matching csrfmiddlewaretoken form field
  const viaFormField = await strictClient.post("/submit/", {
    form: {
      title: "Form OK",
      csrfmiddlewaretoken: csrfCookie,
    },
  });
  assertStatus(viaFormField, 200);
  assertEquals(await viaFormField.json(), { ok: true, title: "Form OK" });
});

// =============================================================================
// 4. Redirect Following (`follow: true`) & Flash Messages / Sessions Across Hops
// =============================================================================

Deno.test("TestClient: follows redirects, preserves cookies/messages, handles method rules, and guards loops", async () => {
  const store = new MemorySessionBackend();
  const app = new Application({
    middleware: [
      SessionMiddleware.configure({ store }),
      MessageMiddleware.configure({ storage: "session" }),
    ],
    urls: [
      path("step1/", () => new HttpResponsePermanentRedirect("/step2/")),
      path("step2/", () => new HttpResponseRedirect("/final/")),
      path("final/", (request) => {
        const msgs = [...getMessages(request)].map((m) => m.message);
        return Response.json({
          reached: true,
          method: request.method,
          messages: msgs,
          user: getSession(request)?.get<string>("who") ?? null,
        });
      }),
      path("post-redirect/", (request) => {
        getSession(request)?.set("who", "alice");
        messages.success(request, "Saved!");
        return redirect("/final/");
      }),
      path("preserve-post/", () => {
        return new Response(null, {
          status: 307,
          headers: { Location: "/post-target/" },
        });
      }),
      path("post-target/", async (request) => {
        return Response.json({
          method: request.method,
          data: await request.json(),
        });
      }),
      path("loop/", () => new HttpResponseRedirect("/loop/")),
    ],
  });

  const client = new TestClient(app);

  // Unfollowed redirect
  const unfollowed = await client.get("/step1/");
  assertRedirects(unfollowed, "/step2/", 301);
  assertEquals(unfollowed.redirectChain, []);

  // Multi-hop followed redirect
  const followed = await client.get("/step1/", { follow: true });
  assertRedirects(followed, "/final/", 301, 200);
  assertEquals(followed.redirectChain, [
    ["/step2/", 301],
    ["/final/", 302],
  ]);
  assertEquals((await followed.json()).reached, true);

  // POST -> 302 -> GET switches to GET, drops body, and preserves session + flash message cookies
  const postRedir = await client.post("/post-redirect/", {
    form: { title: "New Post" },
    follow: true,
  });
  assertRedirects(postRedir, "/final/", 302, 200);
  assertEquals(await postRedir.json(), {
    reached: true,
    method: "GET",
    messages: ["Saved!"],
    user: "alice",
  });

  // POST -> 307 preserves POST method and JSON body
  const preserve307 = await client.post("/preserve-post/", {
    json: { keep: "me" },
    follow: true,
  });
  assertRedirects(preserve307, "/post-target/", 307, 200);
  assertEquals(await preserve307.json(), {
    method: "POST",
    data: { keep: "me" },
  });

  // Redirect loop throws after maxRedirects
  await assertRejects(
    () => client.get("/loop/", { follow: true, maxRedirects: 3 }),
    Error,
    "Too many redirects",
  );
});

// =============================================================================
// 5. Auth Helpers: forceLogin, forceAuthenticate, logout
// =============================================================================

Deno.test("TestClient: forceLogin + logout with SessionMiddleware & AuthenticationMiddleware", async () => {
  const store = new MemorySessionBackend();
  const sessionAuth = new SessionAuthentication();

  const app = new Application({
    middleware: [
      SessionMiddleware.configure({ store }),
      AuthenticationMiddleware,
    ],
    urls: [
      path("me/", (request) => {
        const user = getRequestUser(request);
        if (!user) {
          return Response.json({ detail: "Unauthorized" }, { status: 401 });
        }
        return Response.json({
          id: user.id,
          email: user.email,
          isAdmin: user.isAdmin,
          fromSession: getSessionUser(request)?.id ?? null,
        });
      }),
      path("session-api/", async (request) => {
        const user = await sessionAuth.authenticate(request);
        if (!user) {
          return Response.json({ detail: "Unauthorized" }, { status: 401 });
        }
        return Response.json({ ok: true, userId: user.id });
      }),
      path("server-logout/", async (request) => {
        await sessionLogout(request);
        return Response.json({ loggedOut: true });
      }),
      path("server-login/", async (request) => {
        await sessionLogin(request, { id: 99, email: "bob@example.com" });
        return Response.json({ loggedIn: true });
      }),
    ],
  });

  const client = new TestClient(app);

  // Anonymous before forceLogin
  assertStatus(await client.get("/me/"), 401);

  // forceLogin with plain AuthenticatedUser
  await client.forceLogin({
    id: 42,
    email: "alice@example.com",
    isAdmin: true,
  });
  assertExists(client.cookies.get("sessionid"));

  const meRes = await client.get("/me/");
  assertStatus(meRes, 200);
  assertEquals(await meRes.json(), {
    id: 42,
    email: "alice@example.com",
    isAdmin: true,
    fromSession: 42,
  });

  // SessionAuthentication on unsafe POST works seamlessly (auto CSRF + session cookie!)
  const apiPost = await client.post("/session-api/", { json: { a: 1 } });
  assertStatus(apiPost, 200);
  assertEquals(await apiPost.json(), { ok: true, userId: 42 });

  // Server-side logout view clears session cookie so subsequent request is anonymous
  assertStatus(await client.post("/server-logout/"), 200);
  assertEquals(client.cookies.has("sessionid"), false);
  assertStatus(await client.get("/me/"), 401);

  // forceLogin with ORM-like model instance
  const mockModelUser = {
    id: { get: () => 7 },
    email: { get: () => "model@example.com" },
    isAdmin: { get: () => false },
  };
  await client.forceLogin(mockModelUser);
  const modelRes = await client.get("/me/");
  assertStatus(modelRes, 200);
  assertEquals((await modelRes.json()).id, 7);

  // client.logout() clears cookies and deletes session from store
  const sessionKey = client.cookies.get("sessionid")!;
  assertEquals(await store.exists(sessionKey), true);
  await client.logout();
  assertEquals(await store.exists(sessionKey), false);
  assertStatus(await client.get("/me/"), 401);

  // Unsaved user model without id throws ImproperlyConfigured
  await assertRejects(
    () => client.forceLogin({ id: { get: () => null } }),
    ImproperlyConfigured,
  );
});

Deno.test("TestClient: forceLogin works with SESSION_ENGINE='memory' and signed_cookie via conf", async () => {
  await overrideSettings(
    {
      SECRET_KEY: "signed-session-test-secret",
      SESSION_ENGINE: "memory",
    },
    async () => {
      const app = new Application({
        middleware: [SessionMiddleware, AuthenticationMiddleware],
        urls: [
          path("whoami/", (request) => {
            const user = getRequestUser(request);
            return Response.json({ id: user?.id ?? null });
          }),
        ],
      });

      const client = new TestClient(app);
      await client.forceLogin({ id: 101, email: "mem@example.com" });
      assertEquals(await (await client.get("/whoami/")).json(), { id: 101 });
      await client.logout();
      assertEquals(await (await client.get("/whoami/")).json(), { id: null });
    },
  );
});

Deno.test("TestClient: forceLogin & forceAuthenticate with JWT, decorators, and plain views", async () => {
  await overrideSettings({ SECRET_KEY: "jwt-test-secret" }, async () => {
    const app = new Application({
      middleware: [AuthenticationMiddleware],
      urls: [
        path(
          "protected/",
          loginRequired(async (request) => {
            const user = getRequestUser(request)!;
            return Response.json({
              id: user.id,
              email: user.email,
              isAdmin: user.isAdmin,
            });
          }),
        ),
        path(
          "admin-only/",
          permissionRequired("admin", async (request) => {
            const user = getRequestUser(request)!;
            return Response.json({ adminId: user.id });
          }),
        ),
        path("auth-header/", (request) => {
          return Response.json({
            auth: request.headers.get("Authorization"),
          });
        }),
      ],
    });

    const client = new TestClient(app);

    // Unauthenticated -> 401
    assertStatus(await client.get("/protected/"), 401);

    // forceLogin on JWT-only app (no SessionMiddleware)
    await client.forceLogin({
      id: 5,
      email: "user@example.com",
      isAdmin: false,
    });
    const protRes = await client.get("/protected/");
    assertStatus(protRes, 200);
    assertEquals(await protRes.json(), {
      id: 5,
      email: "user@example.com",
      isAdmin: false,
    });
    // Non-admin -> 403 on permissionRequired("admin")
    assertStatus(await client.get("/admin-only/"), 403);

    // Switch to admin user
    await client.forceLogin({
      id: 1,
      email: "admin@example.com",
      isAdmin: true,
    });
    assertStatus(await client.get("/admin-only/"), 200);

    // logout clears forced auth
    await client.logout();
    assertStatus(await client.get("/protected/"), 401);

    // forceAuthenticate with real JWT access token
    const tokens = await createTokenPair(88, "jwt@example.com", true);
    client.forceAuthenticate(tokens.accessToken);
    const jwtRes = await client.get("/protected/");
    assertStatus(jwtRes, 200);
    assertEquals((await jwtRes.json()).id, 88);

    // forceAuthenticate preserves pre-prefixed scheme
    client.forceAuthenticate(`Bearer ${tokens.accessToken}`);
    assertEquals(
      (await (await client.get("/auth-header/")).json()).auth,
      `Bearer ${tokens.accessToken}`,
    );

    // forceAuthenticate with custom scheme
    client.forceAuthenticate("my-api-key", "Token");
    assertEquals(
      (await (await client.get("/auth-header/")).json()).auth,
      "Token my-api-key",
    );

    // forceAuthenticate(null) clears Authorization header
    client.forceAuthenticate(null);
    assertEquals(
      (await (await client.get("/auth-header/")).json()).auth,
      null,
    );
  });

  // Plain app with NO auth middleware at all: forceLogin populates RequestContext & userInstance
  const plainApp = new Application({
    urls: [
      path("plain/", (request) => {
        const user = getRequestUser(request);
        const instance = getRequestUserInstance<{ role?: string }>(request);
        return Response.json({
          id: user?.id ?? null,
          hasInstance: instance !== undefined,
          hasRequestUser:
            (request as unknown as Record<string, unknown>)["user"] != null,
        });
      }),
    ],
  });
  const plainClient = new TestClient(plainApp);
  const mockOrmUser = {
    id: { get: () => 12 },
    email: { get: () => "plain@example.com" },
    isAdmin: { get: () => false },
    role: "editor",
  };
  await plainClient.forceLogin(mockOrmUser);
  assertEquals(await (await plainClient.get("/plain/")).json(), {
    id: 12,
    hasInstance: true,
    hasRequestUser: true,
  });
});

// =============================================================================
// 6. overrideSettings()
// =============================================================================

Deno.test("overrideSettings: restores conf cleanly for sync, async, errors, nesting, and unconfigured state", async () => {
  resetSettings();

  // 1. When conf was NOT configured beforehand -> restored to unconfigured
  assertEquals(isSettingsConfigured(), false);
  const syncVal = overrideSettings({ DEBUG: true, CUSTOM_FLAG: "yes" }, () => {
    assertEquals(isSettingsConfigured(), true);
    assertEquals(conf.DEBUG, true);
    assertEquals(conf.CUSTOM_FLAG, "yes");
    return "returned-sync";
  });
  assertEquals(syncVal, "returned-sync");
  assertEquals(isSettingsConfigured(), false);

  // 2. When conf WAS configured beforehand -> restores original values & removes added keys
  configureSettings({
    DEBUG: false,
    SECRET_KEY: "orig-secret",
    SITE_NAME: "Original",
  });

  try {
    const asyncVal = await overrideSettings(
      { DEBUG: true, SITE_NAME: undefined, TEMP_KEY: 123 },
      async () => {
        await Promise.resolve();
        assertEquals(conf.DEBUG, true);
        assertEquals(conf.SECRET_KEY, "orig-secret");
        assertEquals(conf.SITE_NAME, undefined);
        assertEquals(conf.TEMP_KEY, 123);

        // Nested override
        overrideSettings({ SECRET_KEY: "inner-secret" }, () => {
          assertEquals(conf.SECRET_KEY, "inner-secret");
          assertEquals(conf.DEBUG, true);
        });
        assertEquals(conf.SECRET_KEY, "orig-secret");

        return "returned-async";
      },
    );
    assertEquals(asyncVal, "returned-async");
    assertEquals(conf.DEBUG, false);
    assertEquals(conf.SECRET_KEY, "orig-secret");
    assertEquals(conf.SITE_NAME, "Original");
    assertEquals("TEMP_KEY" in conf, false);

    // 3. Synchronous throw restores settings in finally
    assertThrows(
      () => {
        overrideSettings({ DEBUG: true }, () => {
          assertEquals(conf.DEBUG, true);
          throw new Error("sync boom");
        });
      },
      Error,
      "sync boom",
    );
    assertEquals(conf.DEBUG, false);

    // 4. Async rejection restores settings in finally
    await assertRejects(
      async () => {
        await overrideSettings({ DEBUG: true }, async () => {
          assertEquals(conf.DEBUG, true);
          await Promise.resolve();
          throw new Error("async boom");
        });
      },
      Error,
      "async boom",
    );
    assertEquals(conf.DEBUG, false);

    // 5. Mail settings also reflect overrides when active
    await overrideSettings({ DEFAULT_FROM_EMAIL: "test@alexi.dev" }, () => {
      assertEquals(
        getMailSetting("DEFAULT_FROM_EMAIL", "fallback"),
        "test@alexi.dev",
      );
    });
    assertEquals(
      getMailSetting("DEFAULT_FROM_EMAIL", "fallback"),
      "webmaster@localhost",
    );
  } finally {
    resetSettings();
  }
});

// =============================================================================
// 7. Assertion Helpers
// =============================================================================

Deno.test("Assertions: assertStatus, assertRedirects, assertContains, assertNotContains", async () => {
  const app = new Application({
    urls: [
      path("page/", () => {
        return new Response("<h1>Hello Alexi</h1><p>item</p><p>item</p>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }),
      path(
        "created/",
        () => Response.json({ title: "Created Item" }, { status: 201 }),
      ),
      path("old/", () => new HttpResponsePermanentRedirect("/page/")),
      path(
        "redir/",
        () => Response.redirect("http://testserver/page/?a=1", 302),
      ),
      path("no-loc/", () => new Response(null, { status: 302 })),
    ],
  });

  const client = new TestClient(app);

  // assertStatus
  const pageRes = await client.get("/page/");
  assertStatus(pageRes, 200);
  assertThrows(
    () => assertStatus(pageRes, 404, "Page check"),
    AssertionError,
    "Page check: Expected HTTP status 404, got 200.",
  );

  // assertContains & assertNotContains (reusable body reads + text() still works!)
  await assertContains(pageRes, "Hello Alexi");
  await assertContains(pageRes, "<p>item</p>", { count: 2, statusCode: 200 });
  await assertNotContains(pageRes, "Forbidden Secret", { statusCode: 200 });
  assertStringIncludes(await pageRes.text(), "Hello Alexi");
  // Still works even AFTER response.text() consumed the Response stream!
  await assertContains(pageRes, "Hello Alexi");

  // Works on non-200 status (e.g. 201 Created) without requiring statusCode option
  const createdRes = await client.post("/created/");
  assertStatus(createdRes, 201);
  await assertContains(createdRes, "Created Item");
  assertEquals(await createdRes.json(), { title: "Created Item" });

  // assertContains / assertNotContains failures
  await assertRejects(
    () => assertContains(pageRes, "Missing Text"),
    AssertionError,
    'Couldn\'t find "Missing Text"',
  );
  await assertRejects(
    () => assertContains(pageRes, "<p>item</p>", { count: 3 }),
    AssertionError,
    "Found 2 instance(s)",
  );
  await assertRejects(
    () => assertNotContains(pageRes, "Hello Alexi"),
    AssertionError,
    'unexpectedly contained "Hello Alexi"',
  );

  // Works on plain Web Fetch Response objects too (without consuming stream)
  const plain = new Response("alpha beta", { status: 200 });
  await assertContains(plain, "alpha");
  await assertNotContains(plain, "gamma");
  assertEquals(await plain.text(), "alpha beta");

  // assertRedirects — unfollowed (relative & absolute Location matching)
  const oldRes = await client.get("/old/");
  assertRedirects(oldRes, "/page/", 301);
  assertRedirects(oldRes, "http://testserver/page/", 301);

  const redirRes = await client.get("/redir/");
  assertRedirects(redirRes, "/page/?a=1"); // defaults statusCode to 302

  // assertRedirects — followed
  const followedRes = await client.get("/old/", { follow: true });
  assertRedirects(followedRes, "/page/", 301, 200);

  // assertRedirects failures
  assertThrows(
    () => assertRedirects(pageRes, "/other/"),
    AssertionError,
    "expected HTTP status 302, got 200",
  );
  assertThrows(
    () => assertRedirects(oldRes, "/wrong/", 301),
    AssertionError,
    'redirected to "/page/", expected "/wrong/"',
  );
  assertThrows(
    () => assertRedirects(oldRes, "/page/", 302),
    AssertionError,
    "expected HTTP status 302, got 301",
  );
  const noLocRes = await client.get("/no-loc/");
  assertThrows(
    () => assertRedirects(noLocRes, "/page/", 302),
    AssertionError,
    "missing a Location header",
  );
  assertThrows(
    () => assertRedirects(followedRes, "/page/", 301, 404),
    AssertionError,
    "expected target status 404, got 200",
  );
});
