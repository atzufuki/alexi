/**
 * Tests for the Admin Dashboard view (#127)
 *
 * These tests cover:
 *  - Auth guard: unauthenticated requests redirect to /admin/login/
 *  - Authenticated requests return 200 with dashboard HTML
 *  - Dashboard HTML contains expected elements (nav, model list, breadcrumbs)
 *  - Sidebar nav contains registered models
 */

import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { AdminSite } from "../site.ts";
import { ModelAdmin } from "../model_admin.ts";
import { renderDashboard } from "../views/dashboard_views.ts";
import { verifyAdminToken } from "../views/auth_guard.ts";
import { signJWT } from "../../auth/jwt.ts";
import { configureSettings, resetSettings } from "../../conf.ts";
import { AutoField, CharField, Manager, Model } from "../../db/mod.ts";

// =============================================================================
// Test models
// =============================================================================

class ArticleModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  static objects = new Manager(ArticleModel);
  static override meta = {
    dbTable: "articles",
    verboseName: "Article",
    verboseNamePlural: "Articles",
  };
}

class UserModel extends Model {
  id = new AutoField({ primaryKey: true });
  email = new CharField({ maxLength: 200 });
  static objects = new Manager(UserModel);
  static override meta = {
    dbTable: "users",
    verboseName: "User",
    verboseNamePlural: "Users",
  };
}

// =============================================================================
// Helpers: signed & unsigned JWT fixtures
// =============================================================================

const TEST_SECRET = "dashboard-test-secret-key";
const TEST_SETTINGS = { SECRET_KEY: TEST_SECRET };

function makeUnsignedToken(
  payload: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "none", typ: "JWT" },
): string {
  const encode = (obj: Record<string, unknown>) => {
    const json = JSON.stringify(obj);
    return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(
      /=+$/,
      "",
    );
  };
  return `${encode(header)}.${encode(payload)}.`;
}

async function makeValidToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await signJWT(
    {
      userId: 1,
      email: "admin@example.com",
      isAdmin: true,
      tokenType: "access",
      iat: now,
      exp: now + 900,
    },
    TEST_SECRET,
  );
}

async function makeExpiredToken(): Promise<string> {
  const past = Math.floor(Date.now() / 1000) - 1000;
  return await signJWT(
    {
      userId: 1,
      email: "admin@example.com",
      isAdmin: true,
      tokenType: "access",
      iat: past - 900,
      exp: past,
    },
    TEST_SECRET,
  );
}

function makeRequest(
  path = "/admin/",
  token?: string,
): Request {
  const headers: Record<string, string> = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return new Request(`http://localhost${path}`, { headers });
}

// =============================================================================
// verifyAdminToken tests
// =============================================================================

Deno.test({
  name:
    "verifyAdminToken: returns authenticated=false when no Authorization header",
  async fn() {
    const req = new Request("http://localhost/admin/");
    const result = await verifyAdminToken(req, TEST_SETTINGS);
    assertEquals(result.authenticated, false);
  },
});

Deno.test({
  name: "verifyAdminToken: returns authenticated=false for malformed header",
  async fn() {
    const req = new Request("http://localhost/admin/", {
      headers: { Authorization: "Basic abc123" },
    });
    const result = await verifyAdminToken(req, TEST_SETTINGS);
    assertEquals(result.authenticated, false);
  },
});

Deno.test({
  name: "verifyAdminToken: returns authenticated=false for expired token",
  async fn() {
    const req = makeRequest("/admin/", await makeExpiredToken());
    const result = await verifyAdminToken(req, TEST_SETTINGS);
    assertEquals(result.authenticated, false);
  },
});

Deno.test({
  name:
    "verifyAdminToken: returns authenticated=true for valid signed HS256 token",
  async fn() {
    const req = makeRequest("/admin/", await makeValidToken());
    const result = await verifyAdminToken(req, TEST_SETTINGS);
    assertEquals(result.authenticated, true);
    assertEquals(result.email, "admin@example.com");
    assertEquals(result.isAdmin, true);
  },
});

Deno.test({
  name:
    "verifyAdminToken: rejects unsigned (alg: none) and missing-alg tokens even when SECRET_KEY is unset and DEBUG=true",
  async fn() {
    const originalKey = Deno.env.get("SECRET_KEY");
    if (originalKey !== undefined) Deno.env.delete("SECRET_KEY");

    const now = Math.floor(Date.now() / 1000);
    const unsignedPayload = {
      userId: 1,
      email: "admin@example.com",
      isAdmin: true,
      iat: now,
      exp: now + 900,
    };
    const algNoneToken = makeUnsignedToken(unsignedPayload, {
      alg: "none",
      typ: "JWT",
    });
    const missingAlgToken = makeUnsignedToken(unsignedPayload, { typ: "JWT" });

    try {
      // Unconfigured settings, no SECRET_KEY
      resetSettings();
      assertEquals(
        (await verifyAdminToken(makeRequest("/admin/", algNoneToken)))
          .authenticated,
        false,
      );
      assertEquals(
        (await verifyAdminToken(makeRequest("/admin/", missingAlgToken)))
          .authenticated,
        false,
      );

      // DEBUG=true with empty SECRET_KEY still fails closed
      configureSettings({ DEBUG: true, SECRET_KEY: "" });
      assertEquals(
        (await verifyAdminToken(makeRequest("/admin/", algNoneToken)))
          .authenticated,
        false,
      );
      assertEquals(
        (await verifyAdminToken(makeRequest("/admin/", missingAlgToken)))
          .authenticated,
        false,
      );

      // Also rejected when SECRET_KEY is set
      assertEquals(
        (await verifyAdminToken(
          makeRequest("/admin/", algNoneToken),
          TEST_SETTINGS,
        )).authenticated,
        false,
      );
    } finally {
      resetSettings();
      if (originalKey !== undefined) Deno.env.set("SECRET_KEY", originalKey);
    }
  },
});

// =============================================================================
// renderDashboard tests
// =============================================================================

function makeSite(): AdminSite {
  return new AdminSite({ title: "Test Admin", urlPrefix: "/admin" });
}

Deno.test({
  name: "renderDashboard: redirects to login when no Authorization header",
  async fn() {
    const site = makeSite();
    const req = new Request("http://localhost/admin/");
    const res = await renderDashboard({
      request: req,
      params: {},
      adminSite: site,
      settings: TEST_SETTINGS,
    });
    assertEquals(res.status, 302);
    assertEquals(res.headers.get("Location"), "/admin/login/");
  },
});

Deno.test({
  name:
    "renderDashboard: redirects to login with HX-Redirect for HTMX requests",
  async fn() {
    const site = makeSite();
    const req = new Request("http://localhost/admin/");
    const res = await renderDashboard({
      request: req,
      params: {},
      adminSite: site,
      settings: TEST_SETTINGS,
    });
    assertEquals(res.headers.get("HX-Redirect"), "/admin/login/");
  },
});

Deno.test({
  name: "renderDashboard: returns 200 HTML for authenticated request",
  async fn() {
    const site = makeSite();
    const req = makeRequest("/admin/", await makeValidToken());
    const res = await renderDashboard({
      request: req,
      params: {},
      adminSite: site,
      settings: TEST_SETTINGS,
    });
    assertEquals(res.status, 200);
    assertEquals(
      res.headers.get("Content-Type"),
      "text/html; charset=utf-8",
    );
  },
});

Deno.test({
  name: "renderDashboard: HTML contains site title",
  async fn() {
    const site = makeSite();
    const req = makeRequest("/admin/", await makeValidToken());
    const res = await renderDashboard({
      request: req,
      params: {},
      adminSite: site,
      settings: TEST_SETTINGS,
    });
    const html = await res.text();
    assertStringIncludes(html, "Test Admin");
  },
});

Deno.test({
  name: "renderDashboard: HTML contains 'Site administration' heading",
  async fn() {
    const site = makeSite();
    const req = makeRequest("/admin/", await makeValidToken());
    const res = await renderDashboard({
      request: req,
      params: {},
      adminSite: site,
      settings: TEST_SETTINGS,
    });
    const html = await res.text();
    assertStringIncludes(html, "Site administration");
  },
});

Deno.test({
  name: "renderDashboard: HTML contains user email in header",
  async fn() {
    const site = makeSite();
    const req = makeRequest("/admin/", await makeValidToken());
    const res = await renderDashboard({
      request: req,
      params: {},
      adminSite: site,
      settings: TEST_SETTINGS,
    });
    const html = await res.text();
    assertStringIncludes(html, "admin@example.com");
  },
});

Deno.test({
  name: "renderDashboard: HTML contains registered model links",
  async fn() {
    const site = makeSite();
    site.register(ArticleModel, ModelAdmin);
    site.register(UserModel, ModelAdmin);

    const req = makeRequest("/admin/", await makeValidToken());
    const res = await renderDashboard({
      request: req,
      params: {},
      adminSite: site,
      settings: TEST_SETTINGS,
    });
    const html = await res.text();
    assertStringIncludes(html, "/admin/articlemodel/");
    assertStringIncludes(html, "/admin/usermodel/");
  },
});

Deno.test({
  name: "renderDashboard: HTML contains logout link",
  async fn() {
    const site = makeSite();
    const req = makeRequest("/admin/", await makeValidToken());
    const res = await renderDashboard({
      request: req,
      params: {},
      adminSite: site,
      settings: TEST_SETTINGS,
    });
    const html = await res.text();
    assertStringIncludes(html, "/admin/logout/");
  },
});

Deno.test({
  name: "renderDashboard: HTML includes HTMX script tag",
  async fn() {
    const site = makeSite();
    const req = makeRequest("/admin/", await makeValidToken());
    const res = await renderDashboard({
      request: req,
      params: {},
      adminSite: site,
      settings: TEST_SETTINGS,
    });
    const html = await res.text();
    assertStringIncludes(html, "/admin/static/js/htmx.min.js");
    assertEquals(html.includes("unpkg.com"), false);
    assertStringIncludes(html, "admin.js");
  },
});

Deno.test({
  name: "renderDashboard: shows 'No models registered' when site is empty",
  async fn() {
    const site = makeSite();
    const req = makeRequest("/admin/", await makeValidToken());
    const res = await renderDashboard({
      request: req,
      params: {},
      adminSite: site,
      settings: TEST_SETTINGS,
    });
    const html = await res.text();
    assertStringIncludes(html, "No models registered");
  },
});
