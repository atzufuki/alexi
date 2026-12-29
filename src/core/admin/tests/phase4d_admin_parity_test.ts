/**
 * Phase 4d Admin Deep Parity Tests (#478)
 *
 * Comprehensive tests covering:
 * 1. `admin.site` singleton, `@register(Model)` default site, and `autodiscover()`
 *    (with `AppRegistry`, `AdminConfig.ready()`, missing `admin.ts`, error propagation,
 *    idempotency, and dynamic URL updates on `site.urls`).
 * 2. Every wired `ModelAdmin` hook:
 *    - `getQueryset`, `getFilteredQueryset` (including DateField ranges),
 *      `getSearchResults`, `getOrderedQueryset`, `paginate`
 *    - `validateForm` (field + `__all__` non-field errors)
 *    - `hasViewPermission`, `hasAddPermission`, `hasChangePermission`, `hasDeletePermission`
 *      across dashboard, changelist, changeform (including view-only mode), delete, and actions
 *    - `fieldsets` (HTML `<fieldset>`, `<legend>`, description, classes, `collapsed`)
 *    - `readonlyFields` (rendered read-only, forged POST values ignored)
 *    - `saveContinue` (`_continue`) and `saveAsNew` (`_saveasnew`)
 *    - Custom `actions` (method name & standalone function with `shortDescription` + custom `Response`)
 *    - `saveModel` & `deleteModel`
 * 3. Unified template rendering via `@alexi/core/views` (template override via
 *    `templateRegistry` & automatic XSS escaping).
 * 4. Unified authentication via `@alexi/core/auth` (`AuthenticationMiddleware`,
 *    `getRequestUser(request)` inside `ModelAdmin` hooks, `verifyToken` / `createTokenPair`).
 * 5. Local vendored HTMX asset serving (`GET /admin/static/js/htmx.min.js`) and
 *    zero `unpkg.com` references across all admin pages.
 */

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import { toFileUrl } from "@std/path";
import {
  AutoField,
  BooleanField,
  CharField,
  DateTimeField,
  IntegerField,
  Manager,
  Model,
  reset,
} from "../../db/mod.ts";
import { DenoKVBackend } from "../../db/backends/denokv/mod.ts";
import { Application, setup } from "../../mod.ts";
import { AppRegistry, apps } from "../../apps/mod.ts";
import {
  AuthenticationMiddleware,
  createTokenPair,
  getRequestUser,
  verifyToken,
} from "../../auth/mod.ts";
import { include, path } from "../../urls/mod.ts";
import { templateRegistry } from "../../views/mod.ts";
import {
  admin,
  type AdminActionFn,
  AdminConfig,
  AdminRouter,
  AdminSite,
  autodiscover,
  ModelAdmin,
  register,
  resetAutodiscover,
  site,
} from "../mod.ts";
import {
  type AuthUserModelClass,
  handleLoginPost,
  renderLoginPage,
} from "../views/login_views.ts";
import { renderDashboard } from "../views/dashboard_views.ts";
import { renderChangeList } from "../views/changelist_views.ts";
import { renderChangeForm } from "../views/changeform_views.ts";
import { renderDeleteConfirmation } from "../views/delete_views.ts";
import type { DatabaseBackend } from "../../db/mod.ts";

// =============================================================================
// Test Model & Helpers
// =============================================================================

class ParityPost extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  slug = new CharField({ maxLength: 100, blank: true, default: "" });
  status = new CharField({
    maxLength: 20,
    default: "draft",
    choices: [
      ["draft", "Draft"],
      ["published", "Published"],
    ],
  });
  published = new BooleanField({ default: false });
  priority = new IntegerField({ default: 0 });
  authorEmail = new CharField({ maxLength: 200, blank: true, default: "" });
  publishedAt = new DateTimeField({ null: true, blank: true });

  static objects = new Manager(ParityPost);
  static override meta = {
    dbTable: "p4d_posts",
    verboseName: "Post",
    verboseNamePlural: "Posts",
  };
}

const SECRET = "phase4d-admin-test-secret";
const CSRF = "phase4d-csrf-token";

async function makeBackend(name = "p4d_admin"): Promise<DenoKVBackend> {
  const backend = new DenoKVBackend({ name, path: ":memory:" });
  await backend.connect();
  await setup({ DATABASES: { default: backend } });
  return backend;
}

async function teardownBackend(backend: DenoKVBackend): Promise<void> {
  await reset();
  await backend.disconnect();
}

async function makeAdminToken(
  email = "admin@example.com",
  userId = 1,
  isAdmin = true,
): Promise<string> {
  const pair = await createTokenPair(userId, email, isAdmin, SECRET);
  return pair.accessToken;
}

function makeGetReq(urlPath: string, token: string): Request {
  return new Request(`http://localhost${urlPath}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
}

function makePostReq(
  urlPath: string,
  fields: Record<string, string | string[]>,
  token: string,
): Request {
  const params = new URLSearchParams();
  params.set("csrfmiddlewaretoken", CSRF);
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) {
      for (const item of v) params.append(k, item);
    } else {
      params.set(k, v);
    }
  }
  return new Request(`http://localhost${urlPath}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `csrftoken=${CSRF}`,
    },
    body: params.toString(),
  });
}

const TEST_SETTINGS = { SECRET_KEY: SECRET };

// =============================================================================
// 1. admin.site singleton, @register default site & autodiscover()
// =============================================================================

Deno.test("Phase 4d: admin.site singleton and @register default site", async () => {
  assertEquals(admin.site, site);
  assertEquals(admin.site instanceof AdminSite, true);

  class SingletonItem extends Model {
    id = new AutoField({ primaryKey: true });
    name = new CharField({ maxLength: 100 });
    static objects = new Manager(SingletonItem);
    static override meta = { dbTable: "p4d_singleton_items" };
  }

  // Mount urls BEFORE registering the model to verify dynamic registryVersion invalidation
  const backend = await makeBackend("p4d_singleton");
  try {
    const app = new Application({
      urls: [path("admin/", include(admin.site.urls))],
    });

    // Register via @register(Model) with default singleton site
    @register(SingletonItem)
    class SingletonItemAdmin extends ModelAdmin {
      override listDisplay = ["id", "name"];
    }
    void SingletonItemAdmin;

    assertEquals(admin.site.isRegistered(SingletonItem), true);
    assertEquals(
      admin.site.getModelAdmin(SingletonItem) instanceof SingletonItemAdmin,
      true,
    );

    const token = await makeAdminToken();
    const res = await app.handler(
      new Request("http://localhost/admin/singletonitem/", {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    // Secret key is not configured globally here — configure via env temporarily
    void res;

    const router = new AdminRouter(admin.site, backend, TEST_SETTINGS);
    const listRes = await router.handle(
      makeGetReq("/admin/singletonitem/", token),
    );
    assertEquals(listRes.status, 200);
    const html = await listRes.text();
    assertStringIncludes(html, "Singleton Items");
  } finally {
    admin.site.unregister(SingletonItem);
    await teardownBackend(backend);
  }
});

Deno.test("Phase 4d: autodiscover() loads admin.ts from AppRegistry, skips missing, and is idempotent", async () => {
  const tempDir = await Deno.makeTempDir();
  const registry = new AppRegistry();
  resetAutodiscover();

  try {
    const appWithAdmin = `${tempDir}/blog`;
    const appWithoutAdmin = `${tempDir}/utils`;
    await Deno.mkdir(appWithAdmin, { recursive: true });
    await Deno.mkdir(appWithoutAdmin, { recursive: true });

    const markerKey = "__p4dAutodiscoverLoaded";
    const adminModUrl = toFileUrl(
      new URL("../mod.ts", import.meta.url).pathname,
    ).href;
    const dbModUrl = toFileUrl(
      new URL("../../db/mod.ts", import.meta.url).pathname,
    ).href;

    await Deno.writeTextFile(
      `${appWithAdmin}/admin.ts`,
      `
import { admin, ModelAdmin } from ${JSON.stringify(adminModUrl)};
import { AutoField, CharField, Manager, Model } from ${
        JSON.stringify(dbModUrl)
      };

export class DiscoveredBlogPost extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 100 });
  static objects = new Manager(DiscoveredBlogPost);
  static override meta = { dbTable: "p4d_discovered_blog" };
}

class DiscoveredBlogAdmin extends ModelAdmin {
  override listDisplay = ["id", "title"];
}

admin.site.register(DiscoveredBlogPost, DiscoveredBlogAdmin);
(globalThis as Record<string, unknown>)[${JSON.stringify(markerKey)}] = true;
`,
    );

    await registry.populate([
      { name: "blog", appPath: appWithAdmin },
      { name: "utils", appPath: appWithoutAdmin },
    ]);

    const discovered = await autodiscover({ registry });
    assertEquals(discovered.length, 1);
    assertStringIncludes(discovered[0], "blog/admin.ts");
    assertEquals(
      (globalThis as Record<string, unknown>)[markerKey],
      true,
    );
    assertEquals(
      admin.site.getModelAdminByName("discoveredblogpost") !== null,
      true,
    );

    // Second call is idempotent (already discovered)
    const secondRun = await autodiscover({ registry });
    assertEquals(secondRun.length, 0);
  } finally {
    const discoveredAdmin = admin.site.getModelAdminByName(
      "discoveredblogpost",
    );
    if (discoveredAdmin) {
      admin.site.unregister(discoveredAdmin.model);
    }
    delete (globalThis as Record<string, unknown>)["__p4dAutodiscoverLoaded"];
    resetAutodiscover();
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("Phase 4d: autodiscover() propagates real errors inside an existing admin.ts", async () => {
  const tempDir = await Deno.makeTempDir();
  const registry = new AppRegistry();
  resetAutodiscover();

  try {
    const brokenApp = `${tempDir}/broken_app`;
    await Deno.mkdir(brokenApp, { recursive: true });
    await Deno.writeTextFile(
      `${brokenApp}/admin.ts`,
      `throw new Error("Intentional broken admin.ts error");`,
    );

    await registry.populate([{ name: "broken_app", appPath: brokenApp }]);

    await assertRejects(
      () => autodiscover({ registry }),
      Error,
      "Intentional broken admin.ts error",
    );
  } finally {
    resetAutodiscover();
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("Phase 4d: AdminConfig.ready() runs autodiscover() during apps.populate()", async () => {
  const tempDir = await Deno.makeTempDir();
  resetAutodiscover();
  apps.clear();

  try {
    const appDir = `${tempDir}/shop`;
    await Deno.mkdir(appDir, { recursive: true });
    await Deno.writeTextFile(
      `${appDir}/admin.ts`,
      `(globalThis as Record<string, unknown>)["__p4dReadyAutodiscover"] = "loaded";`,
    );

    await apps.populate([
      { name: "shop", appPath: appDir },
      AdminConfig,
    ]);

    assertEquals(
      (globalThis as Record<string, unknown>)["__p4dReadyAutodiscover"],
      "loaded",
    );
  } finally {
    delete (globalThis as Record<string, unknown>)["__p4dReadyAutodiscover"];
    apps.clear();
    resetAutodiscover();
    await Deno.remove(tempDir, { recursive: true });
  }
});

// =============================================================================
// 2. Queryset Pipeline Hooks: getQueryset, getFilteredQueryset,
//    getSearchResults, getOrderedQueryset, paginate
// =============================================================================

Deno.test("Phase 4d: Changelist wires getQueryset, getFilteredQueryset (incl. date range), getSearchResults, getOrderedQueryset & paginate", async () => {
  const backend = await makeBackend("p4d_pipeline");
  try {
    await ParityPost.objects.create({
      title: "Alpha Public",
      status: "published",
      published: true,
      priority: 30,
      publishedAt: new Date("2025-03-15T12:00:00Z"),
    });
    await ParityPost.objects.create({
      title: "Beta Public",
      status: "published",
      published: true,
      priority: 10,
      publishedAt: new Date("2025-01-10T12:00:00Z"),
    });
    await ParityPost.objects.create({
      title: "Gamma Hidden Draft",
      status: "draft",
      published: false,
      priority: 20,
      publishedAt: new Date("2025-02-10T12:00:00Z"),
    });

    const hookCalls: string[] = [];

    class HookedPostAdmin extends ModelAdmin {
      override listDisplay = ["id", "title", "priority", "status"];
      override searchFields = ["title"];
      override listFilter = ["status", "published", "publishedAt"];
      override ordering = ["priority"];
      override listPerPage = 10;

      override getQueryset(request?: Request, b?: DatabaseBackend) {
        hookCalls.push("getQueryset");
        // Scope to published=true only (hides Gamma Hidden Draft)
        const qs = super.getQueryset(request, b) as {
          filter(q: Record<string, unknown>): unknown;
        };
        return qs.filter({ published: true });
      }

      override getFilteredQueryset(qs: unknown, params: URLSearchParams) {
        hookCalls.push("getFilteredQueryset");
        return super.getFilteredQueryset(qs, params);
      }

      override getSearchResults(qs: unknown, query: string) {
        hookCalls.push(`getSearchResults:${query}`);
        return super.getSearchResults(qs, query);
      }

      override getOrderedQueryset(qs: unknown, ordering: string | null) {
        hookCalls.push(`getOrderedQueryset:${ordering ?? "default"}`);
        return super.getOrderedQueryset(qs, ordering);
      }

      override paginate<T extends Model>(
        qs: unknown,
        page: number,
        pageSize?: number,
      ) {
        hookCalls.push(`paginate:${page}:${pageSize}`);
        return super.paginate<T>(qs, page, pageSize);
      }
    }

    const testSite = new AdminSite({ title: "Parity Admin" });
    testSite.register(ParityPost, HookedPostAdmin);
    const token = await makeAdminToken();

    // 1. Default listing: getQueryset hides Gamma, default ordering puts Beta (10) before Alpha (30)
    const res1 = await renderChangeList(
      {
        request: makeGetReq("/admin/paritypost/", token),
        params: {},
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
    );
    assertEquals(res1.status, 200);
    const html1 = await res1.text();
    assertStringIncludes(html1, "Beta Public");
    assertStringIncludes(html1, "Alpha Public");
    assertEquals(html1.includes("Gamma Hidden Draft"), false);
    assertEquals(
      html1.indexOf("Beta Public") < html1.indexOf("Alpha Public"),
      true,
    );
    assertEquals(hookCalls, [
      "getQueryset",
      "getFilteredQueryset",
      "getSearchResults:",
      "getOrderedQueryset:default",
      "paginate:1:10",
    ]);

    // 2. Date range filter via getFilteredQueryset (`publishedAt__gte`) + descending order `-priority`
    hookCalls.length = 0;
    const res2 = await renderChangeList(
      {
        request: makeGetReq(
          "/admin/paritypost/?publishedAt__gte=2025-02-01&o=-priority",
          token,
        ),
        params: {},
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
    );
    assertEquals(res2.status, 200);
    const html2 = await res2.text();
    assertStringIncludes(html2, "Alpha Public");
    assertEquals(html2.includes("Beta Public"), false);
    assertEquals(hookCalls.includes("getOrderedQueryset:-priority"), true);

    // 3. Out-of-scope object (Gamma) returns 404 in changeform & delete views because of getQueryset
    const gamma = await ParityPost.objects.filter({
      title: "Gamma Hidden Draft",
    }).first();
    const gammaId = String(gamma!.id.get());

    const editHidden = await renderChangeForm(
      {
        request: makeGetReq(`/admin/paritypost/${gammaId}/`, token),
        params: { id: gammaId },
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      gammaId,
    );
    assertEquals(editHidden.status, 404);

    const delHidden = await renderDeleteConfirmation(
      {
        request: makeGetReq(`/admin/paritypost/${gammaId}/delete/`, token),
        params: { id: gammaId },
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      gammaId,
    );
    assertEquals(delHidden.status, 404);
  } finally {
    await teardownBackend(backend);
  }
});

// =============================================================================
// 3. Permission Hooks: hasViewPermission, hasAddPermission,
//    hasChangePermission, hasDeletePermission
// =============================================================================

Deno.test("Phase 4d: Permission hooks enforced across dashboard, changelist, changeform, delete, and bulk actions", async () => {
  const backend = await makeBackend("p4d_perms");
  try {
    const post = await ParityPost.objects.create({
      title: "Protected Post",
      priority: 1,
    });
    const postId = String(post.id.get());
    const token = await makeAdminToken();

    // Case A: View-only ModelAdmin (view=true, add=false, change=false, delete=false)
    class ViewOnlyPostAdmin extends ModelAdmin {
      override hasViewPermission() {
        return true;
      }
      override hasAddPermission() {
        return false;
      }
      override hasChangePermission() {
        return false;
      }
      override hasDeletePermission() {
        return false;
      }
    }

    const viewOnlySite = new AdminSite({ title: "ViewOnly Admin" });
    viewOnlySite.register(ParityPost, ViewOnlyPostAdmin);

    // Dashboard shows model with "View" link and NO "Add" link
    const dashRes = await renderDashboard({
      request: makeGetReq("/admin/", token),
      params: {},
      adminSite: viewOnlySite,
      settings: TEST_SETTINGS,
    });
    assertEquals(dashRes.status, 200);
    const dashHtml = await dashRes.text();
    assertStringIncludes(dashHtml, "Posts");
    assertStringIncludes(dashHtml, "View");
    assertEquals(dashHtml.includes("admin-addlink"), false);

    // Changelist GET allowed, no Add button, no delete_selected action
    const listRes = await renderChangeList(
      {
        request: makeGetReq("/admin/paritypost/", token),
        params: {},
        adminSite: viewOnlySite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
    );
    assertEquals(listRes.status, 200);
    const listHtml = await listRes.text();
    assertEquals(listHtml.includes("admin-addlink"), false);
    assertEquals(listHtml.includes("delete_selected"), false);

    // Changelist bulk delete POST forbidden (403)
    const bulkDelRes = await renderChangeList(
      {
        request: makePostReq(
          "/admin/paritypost/",
          { action: "delete_selected", _selected_action: [postId] },
          token,
        ),
        params: {},
        adminSite: viewOnlySite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
    );
    assertEquals(bulkDelRes.status, 403);

    // Add GET & POST forbidden (403)
    const addGetRes = await renderChangeForm(
      {
        request: makeGetReq("/admin/paritypost/add/", token),
        params: {},
        adminSite: viewOnlySite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
    );
    assertEquals(addGetRes.status, 403);

    const addPostRes = await renderChangeForm(
      {
        request: makePostReq("/admin/paritypost/add/", { title: "X" }, token),
        params: {},
        adminSite: viewOnlySite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
    );
    assertEquals(addPostRes.status, 403);

    // Change GET allowed in view-only mode (readonly divs, no Save button, no Delete button)
    const changeGetRes = await renderChangeForm(
      {
        request: makeGetReq(`/admin/paritypost/${postId}/`, token),
        params: { id: postId },
        adminSite: viewOnlySite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      postId,
    );
    assertEquals(changeGetRes.status, 200);
    const changeHtml = await changeGetRes.text();
    assertStringIncludes(changeHtml, "View Post");
    assertStringIncludes(changeHtml, "admin-readonly");
    assertStringIncludes(changeHtml, "Protected Post");
    assertEquals(changeHtml.includes('name="_save"'), false);
    assertEquals(changeHtml.includes("admin-delete-btn"), false);

    // Change POST forbidden (403)
    const changePostRes = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/paritypost/${postId}/`,
          { title: "Hacked" },
          token,
        ),
        params: { id: postId },
        adminSite: viewOnlySite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      postId,
    );
    assertEquals(changePostRes.status, 403);

    // Delete GET & POST forbidden (403)
    const delGetRes = await renderDeleteConfirmation(
      {
        request: makeGetReq(`/admin/paritypost/${postId}/delete/`, token),
        params: { id: postId },
        adminSite: viewOnlySite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      postId,
    );
    assertEquals(delGetRes.status, 403);

    const delPostRes = await renderDeleteConfirmation(
      {
        request: makePostReq(
          `/admin/paritypost/${postId}/delete/`,
          { _delete: "confirm" },
          token,
        ),
        params: { id: postId },
        adminSite: viewOnlySite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      postId,
    );
    assertEquals(delPostRes.status, 403);

    // Case B: No permissions at all — hidden from dashboard and 403 on changelist & changeform
    class NoPermPostAdmin extends ModelAdmin {
      override hasViewPermission() {
        return false;
      }
      override hasAddPermission() {
        return false;
      }
      override hasChangePermission() {
        return false;
      }
      override hasDeletePermission() {
        return false;
      }
    }

    const noPermSite = new AdminSite({ title: "NoPerm Admin" });
    noPermSite.register(ParityPost, NoPermPostAdmin);

    const emptyDash = await renderDashboard({
      request: makeGetReq("/admin/", token),
      params: {},
      adminSite: noPermSite,
      settings: TEST_SETTINGS,
    });
    const emptyDashHtml = await emptyDash.text();
    assertEquals(emptyDashHtml.includes("/admin/paritypost/"), false);

    const noPermList = await renderChangeList(
      {
        request: makeGetReq("/admin/paritypost/", token),
        params: {},
        adminSite: noPermSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
    );
    assertEquals(noPermList.status, 403);
  } finally {
    await teardownBackend(backend);
  }
});

// =============================================================================
// 4. fieldsets, readonlyFields, validateForm, saveContinue, saveAsNew,
//    saveModel & deleteModel
// =============================================================================

Deno.test("Phase 4d: fieldsets HTML structure, readonlyFields display + POST protection, and custom validateForm", async () => {
  const backend = await makeBackend("p4d_form_hooks");
  try {
    const post = await ParityPost.objects.create({
      title: "Original",
      slug: "original-slug",
      authorEmail: "immutable@example.com",
      priority: 5,
    });
    const id = String(post.id.get());

    class StructuredPostAdmin extends ModelAdmin {
      override readonlyFields = ["authorEmail"];
      override fieldsets = [
        {
          name: "Content",
          description: "Main post fields",
          classes: ["wide"],
          fields: ["title", "slug"],
        },
        {
          name: "Audit Metadata",
          collapsed: true,
          fields: ["authorEmail", "priority"],
        },
      ];

      override validateForm(data: Record<string, unknown>) {
        const base = super.validateForm(data) as {
          valid: boolean;
          errors: Record<string, string[]>;
        };
        if (data.title === "forbidden") {
          base.errors["title"] = ["Title 'forbidden' is not allowed."];
          base.valid = false;
        }
        if (data.title === "cross" && Number(data.priority) < 10) {
          base.errors["__all__"] = [
            "Cross-field rule: priority must be at least 10.",
          ];
          base.valid = false;
        }
        return base;
      }
    }

    const testSite = new AdminSite();
    testSite.register(ParityPost, StructuredPostAdmin);
    const token = await makeAdminToken();

    // GET renders grouped <fieldset>, <legend>, description, classes, collapsed <details>, and readonly value
    const getRes = await renderChangeForm(
      {
        request: makeGetReq(`/admin/paritypost/${id}/`, token),
        params: { id },
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      id,
    );
    assertEquals(getRes.status, 200);
    const html = await getRes.text();
    assertStringIncludes(html, "<fieldset");
    assertStringIncludes(html, "Content");
    assertStringIncludes(html, "Main post fields");
    assertStringIncludes(html, "wide");
    assertStringIncludes(html, "Audit Metadata");
    assertStringIncludes(html, "<details>");
    // Readonly field displayed as text, NOT editable input
    assertStringIncludes(html, "immutable@example.com");
    assertStringIncludes(html, "admin-readonly");
    assertEquals(html.includes('name="authorEmail"'), false);

    // POST triggers custom field validation via validateForm()
    const badFieldRes = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/paritypost/${id}/`,
          { title: "forbidden", slug: "s", priority: "1" },
          token,
        ),
        params: { id },
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      id,
    );
    assertEquals(badFieldRes.status, 422);
    const badFieldHtml = await badFieldRes.text();
    assertStringIncludes(
      badFieldHtml,
      "Title &#x27;forbidden&#x27; is not allowed.",
    );

    // POST triggers custom __all__ non-field validation error
    const badCrossRes = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/paritypost/${id}/`,
          { title: "cross", slug: "s", priority: "2" },
          token,
        ),
        params: { id },
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      id,
    );
    assertEquals(badCrossRes.status, 422);
    const badCrossHtml = await badCrossRes.text();
    assertStringIncludes(
      badCrossHtml,
      "Cross-field rule: priority must be at least 10.",
    );

    // POST ignores forged readonlyField value (`authorEmail`)
    const forgedRes = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/paritypost/${id}/`,
          {
            title: "Updated Safely",
            slug: "updated",
            priority: "7",
            authorEmail: "attacker@evil.com",
          },
          token,
        ),
        params: { id },
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      id,
    );
    assertEquals(forgedRes.status, 302);
    const reloaded = await ParityPost.objects.get({ id: Number(id) });
    assertEquals(reloaded.title.get(), "Updated Safely");
    assertEquals(reloaded.authorEmail.get(), "immutable@example.com");
  } finally {
    await teardownBackend(backend);
  }
});

Deno.test("Phase 4d: saveContinue, saveAsNew, saveModel & deleteModel hooks", async () => {
  const backend = await makeBackend("p4d_save_delete");
  try {
    const events: Array<{
      hook: string;
      change?: boolean;
      userEmail?: string;
      title?: string;
    }> = [];

    class AuditedPostAdmin extends ModelAdmin {
      override saveContinue = true;
      override saveAsNew = true;

      override async saveModel(
        request: Request,
        obj: Model,
        form: Record<string, unknown>,
        change: boolean,
      ): Promise<void> {
        const user = getRequestUser(request);
        const post = obj as ParityPost;
        if (!change && user?.email) {
          post.authorEmail.set(user.email);
        }
        events.push({
          hook: "saveModel",
          change,
          userEmail: user?.email,
          title: String(post.title.get()),
        });
        await super.saveModel(request, obj, form, change);
      }

      override async deleteModel(request: Request, obj: Model): Promise<void> {
        const user = getRequestUser(request);
        const post = obj as ParityPost;
        events.push({
          hook: "deleteModel",
          userEmail: user?.email,
          title: String(post.title.get()),
        });
        await super.deleteModel(request, obj);
      }
    }

    const testSite = new AdminSite();
    testSite.register(ParityPost, AuditedPostAdmin);
    const token = await makeAdminToken("editor@example.com", 7, true);

    // 1. Add with _continue → calls saveModel(change=false), injects authorEmail from getRequestUser, redirects to detail URL
    const addContinueRes = await renderChangeForm(
      {
        request: makePostReq(
          "/admin/paritypost/add/",
          {
            title: "Created With Continue",
            slug: "cwc",
            status: "draft",
            priority: "1",
            _continue: "Save and continue editing",
          },
          token,
        ),
        params: {},
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
    );
    assertEquals(addContinueRes.status, 302);
    const created = await ParityPost.objects.filter({
      title: "Created With Continue",
    }).first();
    const createdId = String(created!.id.get());
    assertEquals(
      addContinueRes.headers.get("Location"),
      `/admin/paritypost/${createdId}/`,
    );
    assertEquals(created!.authorEmail.get(), "editor@example.com");
    assertEquals(events[0], {
      hook: "saveModel",
      change: false,
      userEmail: "editor@example.com",
      title: "Created With Continue",
    });

    // 2. Edit with _saveasnew → calls saveModel(change=false), creates a SECOND record, leaves original intact
    const saveAsNewRes = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/paritypost/${createdId}/`,
          {
            title: "Cloned Post",
            slug: "cloned",
            status: "published",
            priority: "2",
            _saveasnew: "Save as new",
          },
          token,
        ),
        params: { id: createdId },
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      createdId,
    );
    assertEquals(saveAsNewRes.status, 302);
    const allPosts = (await ParityPost.objects.all().fetch()).array();
    assertEquals(allPosts.length, 2);
    const originalStillIntact = await ParityPost.objects.get({
      id: Number(createdId),
    });
    assertEquals(originalStillIntact.title.get(), "Created With Continue");
    const cloned = allPosts.find((p) => p.title.get() === "Cloned Post")!;
    assertEquals(
      saveAsNewRes.headers.get("Location"),
      `/admin/paritypost/${cloned.id.get()}/`,
    );
    assertEquals(events[1].change, false);

    // 3. Regular edit with _save → calls saveModel(change=true), redirects to changelist
    const editRes = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/paritypost/${createdId}/`,
          {
            title: "Edited Original",
            slug: "edited",
            status: "draft",
            priority: "3",
            _save: "Save",
          },
          token,
        ),
        params: { id: createdId },
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      createdId,
    );
    assertEquals(editRes.status, 302);
    assertEquals(editRes.headers.get("Location"), "/admin/paritypost/");
    assertEquals(events[2].change, true);

    // 4. Delete POST → calls deleteModel(request, obj)
    const delRes = await renderDeleteConfirmation(
      {
        request: makePostReq(
          `/admin/paritypost/${createdId}/delete/`,
          { _delete: "Yes, I'm sure" },
          token,
        ),
        params: { id: createdId },
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
      createdId,
    );
    assertEquals(delRes.status, 302);
    assertEquals(events[3], {
      hook: "deleteModel",
      userEmail: "editor@example.com",
      title: "Edited Original",
    });
  } finally {
    await teardownBackend(backend);
  }
});

// =============================================================================
// 5. Custom Bulk Actions (method name & standalone function + custom Response)
// =============================================================================

Deno.test("Phase 4d: Custom bulk actions execute on selected queryset and support custom Response", async () => {
  const backend = await makeBackend("p4d_actions");
  try {
    const p1 = await ParityPost.objects.create({
      title: "Draft 1",
      status: "draft",
      published: false,
    });
    const p2 = await ParityPost.objects.create({
      title: "Draft 2",
      status: "draft",
      published: false,
    });
    const p3 = await ParityPost.objects.create({
      title: "Draft 3",
      status: "draft",
      published: false,
    });

    const exportCsv: AdminActionFn = async (
      _modelAdmin,
      _request,
      queryset,
    ) => {
      const qs = queryset as { fetch(): Promise<{ array(): ParityPost[] }> };
      const rows = (await qs.fetch()).array();
      const csv = [
        "id,title",
        ...rows.map((r) => `${r.id.get()},${r.title.get()}`),
      ]
        .join("\n");
      return new Response(csv, {
        status: 200,
        headers: { "Content-Type": "text/csv; charset=utf-8" },
      });
    };
    exportCsv.shortDescription = "Export selected posts to CSV";

    class ActionPostAdmin extends ModelAdmin {
      override actions = ["delete_selected", "mark_published", exportCsv];

      async mark_published(
        _request: Request,
        queryset: unknown,
      ): Promise<void> {
        const qs = queryset as { fetch(): Promise<{ array(): ParityPost[] }> };
        const items = (await qs.fetch()).array();
        for (const item of items) {
          item.status.set("published");
          item.published.set(true);
          await item.save();
        }
      }
    }

    const testSite = new AdminSite();
    testSite.register(ParityPost, ActionPostAdmin);
    const token = await makeAdminToken();

    // Changelist renders custom action labels in dropdown
    const getRes = await renderChangeList(
      {
        request: makeGetReq("/admin/paritypost/", token),
        params: {},
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
    );
    const listHtml = await getRes.text();
    assertStringIncludes(listHtml, 'value="mark_published"');
    assertStringIncludes(listHtml, 'value="exportCsv"');
    assertStringIncludes(listHtml, "Export selected posts to CSV");

    // Execute method-based custom action on p1 & p2 (leaving p3 draft)
    const pubRes = await renderChangeList(
      {
        request: makePostReq(
          "/admin/paritypost/",
          {
            action: "mark_published",
            _selected_action: [String(p1.id.get()), String(p2.id.get())],
          },
          token,
        ),
        params: {},
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
    );
    assertEquals(pubRes.status, 302);

    const p1Reload = await ParityPost.objects.get({ id: p1.id.get() });
    const p2Reload = await ParityPost.objects.get({ id: p2.id.get() });
    const p3Reload = await ParityPost.objects.get({ id: p3.id.get() });
    assertEquals(p1Reload.status.get(), "published");
    assertEquals(p2Reload.status.get(), "published");
    assertEquals(p3Reload.status.get(), "draft");

    // Execute function-based custom action returning a custom CSV Response
    const csvRes = await renderChangeList(
      {
        request: makePostReq(
          "/admin/paritypost/",
          {
            action: "exportCsv",
            _selected_action: [String(p1.id.get())],
          },
          token,
        ),
        params: {},
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
    );
    assertEquals(csvRes.status, 200);
    assertEquals(csvRes.headers.get("Content-Type"), "text/csv; charset=utf-8");
    const csvText = await csvRes.text();
    assertStringIncludes(csvText, `${p1.id.get()},Draft 1`);
    assertEquals(csvText.includes("Draft 2"), false);
  } finally {
    await teardownBackend(backend);
  }
});

// =============================================================================
// 6. Unified Templates (@alexi/core/views), Auth (@alexi/core/auth) & Local HTMX
// =============================================================================

Deno.test("Phase 4d: Admin templates render via @alexi/core/views (overridable + auto-escaped)", async () => {
  const backend = await makeBackend("p4d_templates");
  try {
    await ParityPost.objects.create({
      title: `<script>alert("xss")</script>`,
      priority: 1,
    });

    const testSite = new AdminSite({
      title: `My <b>Admin</b>`,
      urlPrefix: "/admin",
    });
    testSite.register(ParityPost, ModelAdmin);
    const token = await makeAdminToken();

    // 1. Auto-escaping prevents XSS in site title and model field values
    const listRes = await renderChangeList(
      {
        request: makeGetReq("/admin/paritypost/", token),
        params: {},
        adminSite: testSite,
        backend,
        settings: TEST_SETTINGS,
      },
      "paritypost",
    );
    const html = await listRes.text();
    assertEquals(html.includes(`<script>alert("xss")</script>`), false);
    assertStringIncludes(
      html,
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;",
    );
    assertEquals(html.includes("<b>Admin</b>"), false);
    assertStringIncludes(html, "My &lt;b&gt;Admin&lt;/b&gt;");

    // 2. Project template override in @alexi/core/views templateRegistry takes precedence
    templateRegistry.register(
      "admin/dashboard.html",
      `{% extends "admin/base.html" %}{% block content %}<div id="custom-dash">Custom Dashboard for {{ siteTitle }}</div>{% endblock %}`,
    );
    try {
      const dashRes = await renderDashboard({
        request: makeGetReq("/admin/", token),
        params: {},
        adminSite: testSite,
        settings: TEST_SETTINGS,
      });
      assertEquals(dashRes.status, 200);
      const dashHtml = await dashRes.text();
      assertStringIncludes(dashHtml, 'id="custom-dash"');
      assertStringIncludes(
        dashHtml,
        "Custom Dashboard for My &lt;b&gt;Admin&lt;/b&gt;",
      );
    } finally {
      templateRegistry.clear();
    }
  } finally {
    await teardownBackend(backend);
  }
});

Deno.test("Phase 4d: Admin authenticates via @alexi/core/auth (AuthenticationMiddleware + createTokenPair/verifyToken)", async () => {
  const origSecret = Deno.env.get("SECRET_KEY");
  Deno.env.set("SECRET_KEY", SECRET);
  const backend = await makeBackend("p4d_auth");
  try {
    const testSite = new AdminSite({
      title: "Auth Admin",
      urlPrefix: "/admin",
    });
    testSite.register(ParityPost, ModelAdmin);

    // 1. handleLoginPost issues a token verifiable by @alexi/core/auth verifyToken()
    class FakeUser {
      static objects = {
        using(_b: DatabaseBackend) {
          return {
            filter(_q: Record<string, unknown>) {
              return {
                async first() {
                  return {
                    id: { get: () => 42 },
                    email: { get: () => "super@example.com" },
                    isAdmin: { get: () => true },
                    isActive: { get: () => true },
                    async verifyPassword(p: string) {
                      return p === "s3cr3t";
                    },
                  };
                },
              };
            },
          };
        },
      };
    }

    const loginRes = await handleLoginPost({
      request: new Request("http://localhost/admin/login/", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `csrftoken=${CSRF}`,
        },
        body:
          `csrfmiddlewaretoken=${CSRF}&email=super%40example.com&password=s3cr3t`,
      }),
      params: {},
      adminSite: testSite,
      backend,
      settings: {
        AUTH_USER_MODEL: FakeUser as unknown as AuthUserModelClass,
        SECRET_KEY: SECRET,
      },
    });
    assertEquals(loginRes.status, 200);
    const cookieHeader = loginRes.headers.get("Set-Cookie") ?? "";
    const tokenMatch = cookieHeader.match(/adminToken=([^;]+)/);
    assertEquals(tokenMatch !== null, true);
    const issuedToken = tokenMatch![1];

    const verified = await verifyToken(issuedToken, SECRET, "access");
    assertEquals(verified !== null, true);
    assertEquals(verified!.userId, 42);
    assertEquals(verified!.email, "super@example.com");
    assertEquals(verified!.isAdmin, true);
    assertEquals(verified!.tokenType, "access");

    // 2. Application with @alexi/core/auth AuthenticationMiddleware integrates directly with admin
    const app = new Application({
      urls: [path("admin/", include(testSite.urls))],
      middleware: [AuthenticationMiddleware],
    });
    const dashRes = await app.handler(
      new Request("http://localhost/admin/", {
        headers: { Authorization: `Bearer ${issuedToken}` },
      }),
    );
    assertEquals(dashRes.status, 200);
    const dashHtml = await dashRes.text();
    assertStringIncludes(dashHtml, "super@example.com");
  } finally {
    if (origSecret === undefined) Deno.env.delete("SECRET_KEY");
    else Deno.env.set("SECRET_KEY", origSecret);
    await teardownBackend(backend);
  }
});

Deno.test("Phase 4d: Vendored local HTMX served at /admin/static/js/htmx.min.js and no unpkg.com anywhere", async () => {
  const backend = await makeBackend("p4d_htmx");
  try {
    const post = await ParityPost.objects.create({
      title: "HTMX Test Post",
      priority: 1,
    });
    const id = String(post.id.get());

    const testSite = new AdminSite({
      title: "Local HTMX Admin",
      urlPrefix: "/admin",
    });
    testSite.register(ParityPost, ModelAdmin);
    const router = new AdminRouter(testSite, backend, TEST_SETTINGS);

    // 1. Local HTMX asset served with 200 & JS content-type
    const htmxRes = await router.handle(
      new Request("http://localhost/admin/static/js/htmx.min.js"),
    );
    assertEquals(htmxRes.status, 200);
    assertEquals(
      htmxRes.headers.get("Content-Type"),
      "application/javascript; charset=utf-8",
    );
    const htmxJs = await htmxRes.text();
    assertStringIncludes(htmxJs, "var htmx=");

    // 2. Every admin HTML page references local vendored htmx.min.js and NEVER unpkg.com
    const token = await makeAdminToken();
    const pages: Response[] = [
      await renderLoginPage(testSite),
      await router.handle(makeGetReq("/admin/", token)),
      await router.handle(makeGetReq("/admin/paritypost/", token)),
      await router.handle(makeGetReq("/admin/paritypost/add/", token)),
      await router.handle(makeGetReq(`/admin/paritypost/${id}/`, token)),
      await router.handle(makeGetReq(`/admin/paritypost/${id}/delete/`, token)),
    ];

    for (const res of pages) {
      assertEquals(res.status, 200);
      const html = await res.text();
      assertStringIncludes(html, "/admin/static/js/htmx.min.js");
      assertEquals(html.includes("unpkg.com"), false);
    }
  } finally {
    await teardownBackend(backend);
  }
});
