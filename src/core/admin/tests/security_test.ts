/**
 * Phase 1a Security Regression Tests for Alexi Admin (#462)
 *
 * Covers:
 * - Enforcement of `authResult.isAdmin` (403 Forbidden for non-admin users)
 *   across dashboard, changelist, changeform, and delete views
 * - Rejection of refresh tokens (`tokenType: "refresh"`) in `verifyAdminToken`
 * - UTF-8 JWT payload decoding in `verifyAdminToken`
 * - Open-redirect protection (`?next=//evil.com`, `/\evil.com`, etc.)
 * - Respecting custom `AdminSite.urlPrefix` in cookie `Path` on login & logout
 * - CSRF enforcement on ALL admin POST endpoints (login, logout, changelist
 *   bulk action, add form, change form, delete form)
 * - Escaping XSS payloads and blocking `javascript:` URLs in
 *   `introspection.ts` `getDisplayValue()` for FileField / ImageField
 */

import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { AutoField, CharField, Manager, Model, reset } from "../../db/mod.ts";
import { FileField, ImageField } from "../../db/fields/mod.ts";
import { DenoKVBackend } from "../../db/backends/denokv/mod.ts";
import {
  Application,
  configureSettings,
  resetSettings,
  setup,
} from "../../mod.ts";
import { include, path } from "../../urls/mod.ts";
import {
  AbstractUser,
  AuthenticationMiddleware,
  createTokenPair,
  getRequestUser,
  loginRequired,
} from "../../auth/mod.ts";
import { signJWT } from "../../auth/jwt.ts";
import { AdminSite } from "../site.ts";
import { ModelAdmin } from "../model_admin.ts";
import { getDisplayValue, getFieldInfo } from "../introspection.ts";
import { verifyAdminToken } from "../views/auth_guard.ts";
import { renderDashboard } from "../views/dashboard_views.ts";
import { renderChangeList } from "../views/changelist_views.ts";
import { renderChangeForm } from "../views/changeform_views.ts";
import { renderDeleteConfirmation } from "../views/delete_views.ts";
import {
  type AuthUserModelClass,
  handleLoginPost,
  handleLogout,
  isSafeRedirectUrl,
  renderLoginPage,
} from "../views/login_views.ts";
import type { DatabaseBackend } from "../../db/mod.ts";

// =============================================================================
// Test Models & Helpers
// =============================================================================

class SecArticle extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  attachment = new FileField({ null: true, blank: true });
  cover = new ImageField({ null: true, blank: true });

  static objects = new Manager(SecArticle);
  static override meta = {
    dbTable: "sec_articles",
    verboseName: "Article",
    verboseNamePlural: "Articles",
  };
}

const SECRET = "admin-security-test-secret";
const CSRF = "valid-admin-csrf-token";

async function makeSignedToken(
  claims: Record<string, unknown>,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await signJWT(
    {
      userId: 1,
      email: "user@example.com",
      tokenType: "access",
      iat: now,
      exp: now + 900,
      ...claims,
    },
    SECRET,
  );
}

async function makeBackend(): Promise<DenoKVBackend> {
  const backend = new DenoKVBackend({
    name: "admin_sec_test",
    path: ":memory:",
  });
  await backend.connect();
  await setup({ DATABASES: { default: backend } });
  return backend;
}

async function teardownBackend(backend: DenoKVBackend): Promise<void> {
  await reset();
  await backend.disconnect();
}

function makeAdminUserModel(): AuthUserModelClass {
  class FakeAdminUser {
    static objects = {
      using(_b: DatabaseBackend) {
        return {
          filter(_q: Record<string, unknown>) {
            return {
              async first() {
                return {
                  id: { get: () => 1 },
                  email: { get: () => "admin@example.com" },
                  password: { get: () => "hash" },
                  isAdmin: { get: () => true },
                  isActive: { get: () => true },
                  async verifyPassword() {
                    return true;
                  },
                };
              },
            };
          },
        };
      },
    };
  }
  return FakeAdminUser as unknown as AuthUserModelClass;
}

// =============================================================================
// 1. Enforce isAdmin across ALL admin views
// =============================================================================

Deno.test("Admin Auth Guard: non-admin JWT receives 403 on dashboard, changelist, changeform, and delete", async () => {
  const backend = await makeBackend();
  try {
    const article = await SecArticle.objects.create({ title: "Protected" });
    const id = String(article.id.get());

    const site = new AdminSite({ title: "Admin", urlPrefix: "/admin" });
    site.register(SecArticle, ModelAdmin);

    const nonAdminToken = await makeSignedToken({
      userId: 2,
      email: "regular@example.com",
      isAdmin: false,
    });
    const settings = { SECRET_KEY: SECRET };

    // Dashboard GET
    const dashRes = await renderDashboard({
      request: new Request("http://localhost/admin/", {
        headers: { Authorization: `Bearer ${nonAdminToken}` },
      }),
      params: {},
      adminSite: site,
      settings,
    });
    assertEquals(dashRes.status, 403);

    // Changelist GET
    const listRes = await renderChangeList(
      {
        request: new Request("http://localhost/admin/secarticle/", {
          headers: { Authorization: `Bearer ${nonAdminToken}` },
        }),
        params: {},
        adminSite: site,
        backend,
        settings,
      },
      "secarticle",
    );
    assertEquals(listRes.status, 403);

    // Changelist POST (bulk action)
    const listPostRes = await renderChangeList(
      {
        request: new Request("http://localhost/admin/secarticle/", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${nonAdminToken}`,
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: `csrftoken=${CSRF}`,
          },
          body:
            `csrfmiddlewaretoken=${CSRF}&action=delete_selected&_selected_action=${id}`,
        }),
        params: {},
        adminSite: site,
        backend,
        settings,
      },
      "secarticle",
    );
    assertEquals(listPostRes.status, 403);

    // Changeform Add GET & POST
    const addGetRes = await renderChangeForm(
      {
        request: new Request("http://localhost/admin/secarticle/add/", {
          headers: { Authorization: `Bearer ${nonAdminToken}` },
        }),
        params: {},
        adminSite: site,
        backend,
        settings,
      },
      "secarticle",
    );
    assertEquals(addGetRes.status, 403);

    const addPostRes = await renderChangeForm(
      {
        request: new Request("http://localhost/admin/secarticle/add/", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${nonAdminToken}`,
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: `csrftoken=${CSRF}`,
          },
          body: `csrfmiddlewaretoken=${CSRF}&title=Hacked`,
        }),
        params: {},
        adminSite: site,
        backend,
        settings,
      },
      "secarticle",
    );
    assertEquals(addPostRes.status, 403);

    // Changeform Edit GET
    const editGetRes = await renderChangeForm(
      {
        request: new Request(`http://localhost/admin/secarticle/${id}/`, {
          headers: { Authorization: `Bearer ${nonAdminToken}` },
        }),
        params: { id },
        adminSite: site,
        backend,
        settings,
      },
      "secarticle",
      id,
    );
    assertEquals(editGetRes.status, 403);

    // Delete GET & POST
    const delGetRes = await renderDeleteConfirmation(
      {
        request: new Request(
          `http://localhost/admin/secarticle/${id}/delete/`,
          {
            headers: { Authorization: `Bearer ${nonAdminToken}` },
          },
        ),
        params: { id },
        adminSite: site,
        backend,
        settings,
      },
      "secarticle",
      id,
    );
    assertEquals(delGetRes.status, 403);

    const delPostRes = await renderDeleteConfirmation(
      {
        request: new Request(
          `http://localhost/admin/secarticle/${id}/delete/`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${nonAdminToken}`,
              "Content-Type": "application/x-www-form-urlencoded",
              Cookie: `csrftoken=${CSRF}`,
            },
            body: `csrfmiddlewaretoken=${CSRF}&_delete=confirm`,
          },
        ),
        params: { id },
        adminSite: site,
        backend,
        settings,
      },
      "secarticle",
      id,
    );
    assertEquals(delPostRes.status, 403);

    // Verify object was NOT deleted
    const stillExists = await SecArticle.objects.filter({ id: Number(id) })
      .first();
    assertEquals(stillExists !== null, true);
  } finally {
    await teardownBackend(backend);
  }
});

// =============================================================================
// 2. verifyAdminToken rejects refresh tokens & handles UTF-8
// =============================================================================

Deno.test("verifyAdminToken: rejects refresh token from createTokenPair", async () => {
  const orig = Deno.env.get("SECRET_KEY");
  Deno.env.set("SECRET_KEY", SECRET);
  try {
    const { accessToken, refreshToken } = await createTokenPair(
      1,
      "admin@example.com",
      true,
    );

    const accessRes = await verifyAdminToken(
      new Request("http://localhost/admin/", {
        headers: { Authorization: `Bearer ${accessToken}` },
      }),
    );
    assertEquals(accessRes.authenticated, true);
    assertEquals(accessRes.isAdmin, true);

    const refreshRes = await verifyAdminToken(
      new Request("http://localhost/admin/", {
        headers: { Authorization: `Bearer ${refreshToken}` },
      }),
    );
    assertEquals(refreshRes.authenticated, false);
  } finally {
    if (orig === undefined) Deno.env.delete("SECRET_KEY");
    else Deno.env.set("SECRET_KEY", orig);
  }
});

Deno.test("verifyAdminToken: decodes UTF-8 email properly", async () => {
  const token = await makeSignedToken({
    email: "åke@öberg.fi",
    isAdmin: true,
  });
  const res = await verifyAdminToken(
    new Request("http://localhost/admin/", {
      headers: { Authorization: `Bearer ${token}` },
    }),
    { SECRET_KEY: SECRET },
  );
  assertEquals(res.authenticated, true);
  assertEquals(res.email, "åke@öberg.fi");
});

// =============================================================================
// 3. Open-redirect protection & urlPrefix cookie Path
// =============================================================================

Deno.test("isSafeRedirectUrl: blocks protocol-relative, backslash, and external URLs", () => {
  // Unsafe
  assertEquals(isSafeRedirectUrl("//evil.com"), false);
  assertEquals(isSafeRedirectUrl("//evil.com/admin/"), false);
  assertEquals(isSafeRedirectUrl("///evil.com"), false);
  assertEquals(isSafeRedirectUrl("/\\evil.com"), false);
  assertEquals(isSafeRedirectUrl("https://evil.com"), false);
  assertEquals(isSafeRedirectUrl("http://evil.com/admin/"), false);
  assertEquals(isSafeRedirectUrl("javascript:alert(1)"), false);
  assertEquals(isSafeRedirectUrl("/admin/\r\nSet-Cookie: evil=1"), false);
  assertEquals(isSafeRedirectUrl(""), false);

  // Safe
  assertEquals(isSafeRedirectUrl("/admin/"), true);
  assertEquals(isSafeRedirectUrl("/admin/posts/?q=hello"), true);
  assertEquals(isSafeRedirectUrl("/custom-admin/users/42/"), true);
});

Deno.test("handleLoginPost: ignores unsafe ?next=//evil.com and uses AdminSite.urlPrefix in cookie Path", async () => {
  const site = new AdminSite({ title: "Custom", urlPrefix: "/custom-admin" });
  const UserModel = makeAdminUserModel();

  const req = new Request("http://localhost/custom-admin/login/", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `csrftoken=${CSRF}`,
    },
    body:
      `csrfmiddlewaretoken=${CSRF}&email=admin%40example.com&password=secret&next=%2F%2Fevil.com`,
  });

  const res = await handleLoginPost({
    request: req,
    params: {},
    adminSite: site,
    backend: {} as DatabaseBackend,
    settings: { AUTH_USER_MODEL: UserModel, SECRET_KEY: SECRET },
  });

  assertEquals(res.status, 200);
  // Must NOT redirect to //evil.com
  assertEquals(res.headers.get("X-Admin-Redirect"), "/custom-admin/");
  // Must NOT expose JWT via X-Admin-Token
  assertEquals(res.headers.get("X-Admin-Token"), null);
  // Cookie Path must match AdminSite.urlPrefix
  const setCookie = res.headers.get("Set-Cookie") ?? "";
  assertStringIncludes(setCookie, "Path=/custom-admin");
  assertStringIncludes(setCookie, "HttpOnly");
  assertStringIncludes(setCookie, "SameSite=Strict");
});

Deno.test("renderLoginPage: omits unsafe next value from hidden input", async () => {
  const site = new AdminSite({ title: "Admin", urlPrefix: "/admin" });
  const res = await renderLoginPage(site, { next: "//evil.com/phish" });
  const html = await res.text();
  assertEquals(html.includes("//evil.com"), false);
  assertStringIncludes(html, 'name="csrfmiddlewaretoken"');
});

Deno.test("handleLogout: uses AdminSite.urlPrefix in cookie Path", async () => {
  const site = new AdminSite({ title: "Custom", urlPrefix: "/custom-admin" });
  const req = new Request("http://localhost/custom-admin/logout/", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `csrftoken=${CSRF}`,
    },
    body: `csrfmiddlewaretoken=${CSRF}`,
  });

  const res = await handleLogout(site, req);
  assertEquals(res.status, 302);
  assertEquals(res.headers.get("Location"), "/custom-admin/login/");
  const cookie = res.headers.get("Set-Cookie") ?? "";
  assertStringIncludes(cookie, "Path=/custom-admin");
  assertStringIncludes(cookie, "Max-Age=0");
});

// =============================================================================
// 4. CSRF Enforcement on ALL Admin POST endpoints
// =============================================================================

Deno.test("Admin CSRF: rejects POST without CSRF token with 403 on all admin forms", async () => {
  const backend = await makeBackend();
  try {
    const article = await SecArticle.objects.create({ title: "Keep Me" });
    const id = String(article.id.get());

    const site = new AdminSite({ title: "Admin", urlPrefix: "/admin" });
    site.register(SecArticle, ModelAdmin);

    const adminToken = await makeSignedToken({
      userId: 1,
      email: "admin@example.com",
      isAdmin: true,
    });
    const settings = {
      SECRET_KEY: SECRET,
      AUTH_USER_MODEL: makeAdminUserModel(),
    };

    // 1. Login POST without CSRF
    const loginRes = await handleLoginPost({
      request: new Request("http://localhost/admin/login/", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=admin%40example.com&password=secret",
      }),
      params: {},
      adminSite: site,
      backend,
      settings,
    });
    assertEquals(loginRes.status, 403);

    // 2. Logout POST without CSRF
    const logoutRes = await handleLogout(
      site,
      new Request("http://localhost/admin/logout/", { method: "POST" }),
    );
    assertEquals(logoutRes.status, 403);

    // 3. Changelist bulk action POST without CSRF
    const listRes = await renderChangeList(
      {
        request: new Request("http://localhost/admin/secarticle/", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminToken}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: `action=delete_selected&_selected_action=${id}`,
        }),
        params: {},
        adminSite: site,
        backend,
        settings,
      },
      "secarticle",
    );
    assertEquals(listRes.status, 403);

    // 4. Add form POST without CSRF
    const addRes = await renderChangeForm(
      {
        request: new Request("http://localhost/admin/secarticle/add/", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminToken}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "title=CSRF+Attack",
        }),
        params: {},
        adminSite: site,
        backend,
        settings,
      },
      "secarticle",
    );
    assertEquals(addRes.status, 403);

    // 5. Change form POST with mismatched CSRF
    const changeRes = await renderChangeForm(
      {
        request: new Request(`http://localhost/admin/secarticle/${id}/`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminToken}`,
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: `csrftoken=${CSRF}`,
          },
          body: "csrfmiddlewaretoken=wrong-token&title=Hijacked",
        }),
        params: { id },
        adminSite: site,
        backend,
        settings,
      },
      "secarticle",
      id,
    );
    assertEquals(changeRes.status, 403);

    // 6. Delete POST without CSRF
    const delRes = await renderDeleteConfirmation(
      {
        request: new Request(
          `http://localhost/admin/secarticle/${id}/delete/`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${adminToken}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: "_delete=confirm",
          },
        ),
        params: { id },
        adminSite: site,
        backend,
        settings,
      },
      "secarticle",
      id,
    );
    assertEquals(delRes.status, 403);

    // Confirm article was neither modified nor deleted
    const unchanged = await SecArticle.objects.get({ id: Number(id) });
    assertEquals(unchanged.title.get(), "Keep Me");
  } finally {
    await teardownBackend(backend);
  }
});

// =============================================================================
// 5. Introspection FileField/ImageField XSS escaping
// =============================================================================

Deno.test("getDisplayValue: HTML-escapes FileField and ImageField values and blocks javascript: URLs", () => {
  const instance = new SecArticle();
  // deno-lint-ignore no-explicit-any
  const fileInfo = getFieldInfo("attachment", instance.attachment as any);
  // deno-lint-ignore no-explicit-any
  const imgInfo = getFieldInfo("cover", instance.cover as any);

  const xssPayload = '"><script>alert(1)</script>';
  const fileHtml = getDisplayValue(fileInfo, xssPayload);
  assertEquals(fileHtml.includes("<script>"), false);
  assertStringIncludes(fileHtml, "&lt;script&gt;");
  assertStringIncludes(fileHtml, "&quot;");

  const imgHtml = getDisplayValue(imgInfo, xssPayload);
  assertEquals(imgHtml.includes("<script>"), false);
  assertStringIncludes(imgHtml, "&lt;script&gt;");

  // javascript: scheme must NOT be rendered into href or src
  const jsUrlFile = getDisplayValue(fileInfo, "javascript:alert(1)");
  assertEquals(jsUrlFile.includes("<a "), false);
  assertEquals(jsUrlFile, "javascript:alert(1)");

  const jsUrlImg = getDisplayValue(imgInfo, "javascript:alert(1)");
  assertEquals(jsUrlImg.includes("<img "), false);
  assertEquals(jsUrlImg.includes("<a "), false);
});

// =============================================================================
// 6. Live DB isActive / isAdmin revocation enforcement (#540)
// =============================================================================

class LiveAdminUser extends AbstractUser {
  static objects = new Manager(LiveAdminUser);
  static override meta = {
    dbTable: "sec_live_admin_users",
    verboseName: "Live Admin User",
    verboseNamePlural: "Live Admin Users",
  };
}

Deno.test("Live privilege revocation (#540): revoking isAdmin or isActive in DB immediately denies access on existing signed JWT (AuthenticationMiddleware + Admin)", async () => {
  const backend = await makeBackend();
  configureSettings({ SECRET_KEY: SECRET });
  try {
    const user = await LiveAdminUser.objects.create({
      email: "live-admin@example.com",
      password: "hash",
      isAdmin: true,
      isActive: true,
    });
    const userId = user.id.get()!;

    // Issue a valid signed JWT while user is an active admin
    const { accessToken } = await createTokenPair(
      userId,
      "live-admin@example.com",
      true,
      SECRET,
    );

    const site = new AdminSite({ title: "Live Admin", urlPrefix: "/admin" });
    site.register(SecArticle, ModelAdmin);

    const app = new Application({
      urls: [
        path("admin/", include(site.urls)),
        path(
          "api/me/",
          loginRequired(async (req) => {
            const u = getRequestUser(req)!;
            return Response.json({
              id: u.id,
              isAdmin: u.isAdmin,
              isActive: u.isActive,
            });
          }),
        ),
      ],
      middleware: [
        AuthenticationMiddleware.configure({ userModel: LiveAdminUser }),
      ],
    });

    const authHeaders = { Authorization: `Bearer ${accessToken}` };

    // 1. Active admin -> 200 on admin dashboard and protected API
    const okDash = await app.handler(
      new Request("http://localhost/admin/", { headers: authHeaders }),
    );
    assertEquals(okDash.status, 200);

    // 2. Revoke isAdmin in DB -> same JWT immediately gets 403 on admin,
    //    and getRequestUser(req).isAdmin reflects live false
    await LiveAdminUser.objects.filter({ id: userId }).update({
      isAdmin: false,
    });

    const revokedDash = await app.handler(
      new Request("http://localhost/admin/", { headers: authHeaders }),
    );
    assertEquals(revokedDash.status, 403);

    const meAfterRevoke = await app.handler(
      new Request("http://localhost/api/me/", { headers: authHeaders }),
    );
    assertEquals(meAfterRevoke.status, 200);
    assertEquals(await meAfterRevoke.json(), {
      id: userId,
      isAdmin: false,
      isActive: true,
    });

    // 3. Restore isAdmin=true, deactivate user (isActive=false) -> same JWT
    //    immediately denied everywhere (302 on admin, 401 on loginRequired)
    await LiveAdminUser.objects.filter({ id: userId }).update({
      isAdmin: true,
      isActive: false,
    });

    const inactiveDash = await app.handler(
      new Request("http://localhost/admin/", { headers: authHeaders }),
    );
    assertEquals(inactiveDash.status, 302);
    assertEquals(inactiveDash.headers.get("Location"), "/admin/login/");

    const inactiveApi = await app.handler(
      new Request("http://localhost/api/me/", { headers: authHeaders }),
    );
    assertEquals(inactiveApi.status, 401);

    // 4. Delete user from DB -> same JWT immediately denied
    await LiveAdminUser.objects.filter({ id: userId }).delete();

    const deletedDash = await app.handler(
      new Request("http://localhost/admin/", { headers: authHeaders }),
    );
    assertEquals(deletedDash.status, 302);
    assertEquals(deletedDash.headers.get("Location"), "/admin/login/");
  } finally {
    resetSettings();
    await teardownBackend(backend);
  }
});

Deno.test("Live privilege revocation (#540): adminToken cookie & verifyAdminToken enforce live isActive/isAdmin via AUTH_USER_MODEL", async () => {
  const backend = await makeBackend();
  try {
    const user = await LiveAdminUser.objects.create({
      email: "cookie-admin@example.com",
      password: "hash",
      isAdmin: true,
      isActive: true,
    });
    const userId = user.id.get()!;

    const { accessToken } = await createTokenPair(
      userId,
      "cookie-admin@example.com",
      true,
      SECRET,
    );

    const site = new AdminSite({ title: "Cookie Admin", urlPrefix: "/admin" });
    site.register(SecArticle, ModelAdmin);
    const settings = { SECRET_KEY: SECRET, AUTH_USER_MODEL: LiveAdminUser };

    // 1. Active admin with adminToken cookie -> allowed
    const okReq = new Request("http://localhost/admin/", {
      headers: { Cookie: `adminToken=${accessToken}` },
    });
    const okGuard = await verifyAdminToken(okReq, settings, backend);
    assertEquals(okGuard.authenticated, true);
    assertEquals(okGuard.isAdmin, true);

    const okDash = await renderDashboard({
      request: new Request("http://localhost/admin/", {
        headers: { Cookie: `adminToken=${accessToken}` },
      }),
      params: {},
      adminSite: site,
      backend,
      settings,
    });
    assertEquals(okDash.status, 200);

    // 2. Revoke isAdmin in DB -> same cookie immediately gets 403 Forbidden
    await LiveAdminUser.objects.filter({ id: userId }).update({
      isAdmin: false,
    });

    const revokedGuard = await verifyAdminToken(
      new Request("http://localhost/admin/", {
        headers: { Cookie: `adminToken=${accessToken}` },
      }),
      settings,
      backend,
    );
    assertEquals(revokedGuard.authenticated, true);
    assertEquals(revokedGuard.isAdmin, false);

    const revokedDash = await renderDashboard({
      request: new Request("http://localhost/admin/", {
        headers: { Cookie: `adminToken=${accessToken}` },
      }),
      params: {},
      adminSite: site,
      backend,
      settings,
    });
    assertEquals(revokedDash.status, 403);

    // 3. Deactivate user (isActive=false) -> same cookie immediately gets 302 redirect
    await LiveAdminUser.objects.filter({ id: userId }).update({
      isAdmin: true,
      isActive: false,
    });

    const inactiveGuard = await verifyAdminToken(
      new Request("http://localhost/admin/", {
        headers: { Cookie: `adminToken=${accessToken}` },
      }),
      settings,
      backend,
    );
    assertEquals(inactiveGuard.authenticated, false);

    const inactiveList = await renderChangeList(
      {
        request: new Request("http://localhost/admin/secarticle/", {
          headers: { Cookie: `adminToken=${accessToken}` },
        }),
        params: {},
        adminSite: site,
        backend,
        settings,
      },
      "secarticle",
    );
    assertEquals(inactiveList.status, 302);
    assertEquals(inactiveList.headers.get("Location"), "/admin/login/");
  } finally {
    await teardownBackend(backend);
  }
});
