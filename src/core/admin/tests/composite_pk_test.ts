/**
 * Admin CompositePrimaryKey Integration Tests
 *
 * Verifies:
 * - Introspection (`getModelMeta`, `getModelFields`)
 * - URL encoding/decoding (`encodeCompositePk`, `decodeCompositePk`, `coercePrimaryKey`)
 * - Changelist rendering with encoded composite PK links
 * - Changeform Add (editable PK fields) & Change (readonly PK fields) GET/POST
 * - Delete confirmation GET/POST
 * - Bulk `deleteSelected` action with encoded composite PK strings
 */

import {
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1";
import {
  AutoField,
  CharField,
  CompositePrimaryKey,
  ForeignKey,
  Manager,
  Model,
  OnDelete,
  reset,
} from "../../db/mod.ts";
import { DenoKVBackend } from "../../db/backends/denokv/mod.ts";
import { configureSettings, resetSettings, setup } from "../../mod.ts";
import { signJWT } from "../../auth/jwt.ts";
import { AdminSite } from "../site.ts";
import {
  coercePrimaryKey,
  decodeCompositePk,
  encodeCompositePk,
  ModelAdmin,
} from "../model_admin.ts";
import { getModelFields, getModelMeta } from "../introspection.ts";
import { renderChangeList } from "../views/changelist_views.ts";
import { renderChangeForm } from "../views/changeform_views.ts";
import { renderDeleteConfirmation } from "../views/delete_views.ts";

class AdminCpkObligation extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 100 });

  static objects = new Manager(AdminCpkObligation);
  static override meta = {
    dbTable: "admin_cpk_obligations",
    verboseName: "Obligation",
    verboseNamePlural: "Obligations",
  };
}

class AdminCpkCompletion extends Model {
  id = new CompositePrimaryKey("obligation", "periodKey");
  obligation = new ForeignKey(AdminCpkObligation, {
    onDelete: OnDelete.CASCADE,
  });
  periodKey = new CharField({ maxLength: 32, dbColumn: "period_key" });
  status = new CharField({ maxLength: 32, default: "done" });

  static objects = new Manager(AdminCpkCompletion);
  static override meta = {
    dbTable: "admin_cpk_completions",
    verboseName: "Completion",
    verboseNamePlural: "Completions",
  };
}

class AdminCpkCompletionAdmin extends ModelAdmin {
  override listDisplay = ["obligation", "periodKey", "status"];
}

const TEST_SECRET = "admin-cpk-test-secret-key";
const TEST_CSRF_TOKEN = "admin-cpk-csrf-token";

const ADMIN_TOKEN = await signJWT(
  {
    userId: 1,
    email: "admin@example.com",
    isAdmin: true,
    tokenType: "access",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
  },
  TEST_SECRET,
);

function makeGet(path: string): Request {
  return new Request(`http://localhost${path}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
  });
}

function makePost(path: string, data: Record<string, string>): Request {
  const body = new URLSearchParams({
    ...data,
    csrfmiddlewaretoken: TEST_CSRF_TOKEN,
  });
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `csrftoken=${TEST_CSRF_TOKEN}`,
    },
    body: body.toString(),
  });
}

Deno.test("Admin CompositePrimaryKey: introspection and URL encoding/decoding", () => {
  const meta = getModelMeta(AdminCpkCompletion);
  assertEquals(meta.isCompositePrimaryKey, true);
  assertEquals(meta.primaryKey, "id");
  assertEquals(meta.primaryKeyFields, ["obligation", "periodKey"]);

  // Virtual CompositePrimaryKey field is excluded from form/table fields
  const fields = getModelFields(AdminCpkCompletion);
  assertEquals(fields.map((f) => f.name), [
    "obligation",
    "periodKey",
    "status",
  ]);

  // Lossless URL encoding with special characters (commas, slashes, tildes, %)
  const encodedSimple = encodeCompositePk([42, "2026-01"]);
  assertEquals(encodedSimple, "42,2026-01");
  assertEquals(decodeCompositePk(encodedSimple, 2), ["42", "2026-01"]);

  const encodedSpecial = encodeCompositePk([7, "a,b/c~d%e"]);
  assertEquals(encodedSpecial.includes("/"), false);
  assertEquals(decodeCompositePk(encodedSpecial, 2), ["7", "a,b/c~d%e"]);

  assertThrows(
    () => decodeCompositePk("only-one", 2),
    Error,
    "expected 2 components",
  );

  // coercePrimaryKey coerces integer FK component + string component
  assertEquals(coercePrimaryKey(AdminCpkCompletion, "42,2026-01"), [
    42,
    "2026-01",
  ]);
});

Deno.test("Admin CompositePrimaryKey: changelist, add, edit (readonly PK), delete, and bulk deleteSelected", async () => {
  const backend = new DenoKVBackend({
    name: "admin_cpk_views_test",
    path: ":memory:",
  });
  await backend.connect();
  configureSettings({ SECRET_KEY: TEST_SECRET, DEBUG: true });
  await setup({ DATABASES: { default: backend } });

  try {
    const site = new AdminSite({ urlPrefix: "/admin" });
    site.register(AdminCpkCompletion, AdminCpkCompletionAdmin);
    const modelAdmin = site.getModelAdmin(AdminCpkCompletion)!;

    const ob = await AdminCpkObligation.objects.using(backend).create({
      title: "Quarterly Report",
    });
    const obId = ob.id.get()!;

    // 1. Add via Changeform POST
    const addPost = await renderChangeForm(
      {
        request: makePost("/admin/admincpkcompletion/add/", {
          obligation: String(obId),
          periodKey: "2026-Q1",
          status: "submitted",
        }),
        params: {},
        adminSite: site,
        backend,
        settings: { SECRET_KEY: TEST_SECRET },
      },
      "admincpkcompletion",
    );
    assertEquals(addPost.status, 302);
    assertEquals(
      await backend.existsById(AdminCpkCompletion, [obId, "2026-Q1"]),
      true,
    );

    // 2. Changelist renders encoded composite PK link
    const listRes = await renderChangeList(
      {
        request: makeGet("/admin/admincpkcompletion/"),
        params: {},
        adminSite: site,
        backend,
        settings: { SECRET_KEY: TEST_SECRET },
      },
      "admincpkcompletion",
    );
    assertEquals(listRes.status, 200);
    const listHtml = await listRes.text();
    assertStringIncludes(
      listHtml,
      `/admin/admincpkcompletion/${obId},2026-Q1/`,
    );

    // 3. Changeform GET loads existing record and treats PK fields as readonly
    const changeGet = await renderChangeForm(
      {
        request: makeGet(`/admin/admincpkcompletion/${obId},2026-Q1/`),
        params: { id: `${obId},2026-Q1` },
        adminSite: site,
        backend,
        settings: { SECRET_KEY: TEST_SECRET },
      },
      "admincpkcompletion",
      `${obId},2026-Q1`,
    );
    assertEquals(changeGet.status, 200);
    const changeHtml = await changeGet.text();
    assertStringIncludes(changeHtml, "2026-Q1");
    assertStringIncludes(changeHtml, "submitted");

    // 4. Changeform POST updates non-PK field while keeping composite PK immutable
    const changePost = await renderChangeForm(
      {
        request: makePost(`/admin/admincpkcompletion/${obId},2026-Q1/`, {
          periodKey: "TAMPERED",
          status: "approved",
        }),
        params: { id: `${obId},2026-Q1` },
        adminSite: site,
        backend,
        settings: { SECRET_KEY: TEST_SECRET },
      },
      "admincpkcompletion",
      `${obId},2026-Q1`,
    );
    assertEquals(changePost.status, 302);
    const updated = await AdminCpkCompletion.objects.using(backend).get({
      pk: [obId, "2026-Q1"],
    });
    assertEquals(updated.status.get(), "approved");
    assertEquals(updated.periodKey.get(), "2026-Q1");

    // 5. Delete confirmation GET & POST
    const delGet = await renderDeleteConfirmation(
      {
        request: makeGet(`/admin/admincpkcompletion/${obId},2026-Q1/delete/`),
        params: { id: `${obId},2026-Q1` },
        adminSite: site,
        backend,
        settings: { SECRET_KEY: TEST_SECRET },
      },
      "admincpkcompletion",
      `${obId},2026-Q1`,
    );
    assertEquals(delGet.status, 200);

    const delPost = await renderDeleteConfirmation(
      {
        request: makePost(
          `/admin/admincpkcompletion/${obId},2026-Q1/delete/`,
          {},
        ),
        params: { id: `${obId},2026-Q1` },
        adminSite: site,
        backend,
        settings: { SECRET_KEY: TEST_SECRET },
      },
      "admincpkcompletion",
      `${obId},2026-Q1`,
    );
    assertEquals(delPost.status, 302);
    assertEquals(
      await backend.existsById(AdminCpkCompletion, [obId, "2026-Q1"]),
      false,
    );

    // 6. Bulk deleteSelected using encoded composite PK strings
    await AdminCpkCompletion.objects.using(backend).create({
      pk: [obId, "2026-Q2"],
      status: "done",
    });
    await AdminCpkCompletion.objects.using(backend).create({
      pk: [obId, "2026-Q3"],
      status: "done",
    });
    const deletedCount = await modelAdmin.deleteSelected(
      [`${obId},2026-Q2`, `${obId},2026-Q3`],
      backend,
    );
    assertEquals(deletedCount, 2);
    assertEquals(
      await AdminCpkCompletion.objects.using(backend).count(),
      0,
    );
  } finally {
    await reset();
    resetSettings();
    await backend.disconnect();
  }
});

Deno.test("Admin CompositePrimaryKey: changelist encodes loaded toField ForeignKey component using stored FK value", async () => {
  class AdminToFieldOrg extends Model {
    id = new AutoField({ primaryKey: true });
    orgCode = new CharField({
      maxLength: 32,
      unique: true,
      dbColumn: "org_code",
    });
    name = new CharField({ maxLength: 100 });

    static objects = new Manager(AdminToFieldOrg);
    static override meta = {
      dbTable: "admin_cpk_tofield_orgs",
      verboseName: "Org",
      verboseNamePlural: "Orgs",
    };
  }

  class AdminToFieldQuota extends Model {
    id = new CompositePrimaryKey("org", "periodKey");
    org = new ForeignKey(AdminToFieldOrg, {
      toField: "orgCode",
      onDelete: OnDelete.CASCADE,
    });
    periodKey = new CharField({ maxLength: 32, dbColumn: "period_key" });
    limit = new CharField({ maxLength: 32, default: "100" });

    static objects = new Manager(AdminToFieldQuota);
    static override meta = {
      dbTable: "admin_cpk_tofield_quotas",
      verboseName: "Quota",
      verboseNamePlural: "Quotas",
    };
  }

  class AdminToFieldQuotaAdmin extends ModelAdmin {
    override listDisplay = ["org", "periodKey", "limit"];
  }

  const backend = new DenoKVBackend({
    name: "admin_cpk_tofield_changelist_test",
    path: ":memory:",
  });
  await backend.connect();
  configureSettings({ SECRET_KEY: TEST_SECRET, DEBUG: true });
  await setup({ DATABASES: { default: backend } });

  try {
    const site = new AdminSite({ urlPrefix: "/admin" });
    site.register(AdminToFieldQuota, AdminToFieldQuotaAdmin);

    const org = await AdminToFieldOrg.objects.using(backend).create({
      orgCode: "ACME-EU",
      name: "Acme Europe",
    });
    const orgAutoId = org.id.get()!;

    await AdminToFieldQuota.objects.using(backend).create({
      org,
      periodKey: "2026-Q2",
      limit: "250",
    });

    // renderChangeList eagerly loads `org` via selectRelated("org").
    // The encoded composite PK must use the stored toField value ("ACME-EU"),
    // NOT related.pk (numeric orgAutoId).
    const listRes = await renderChangeList(
      {
        request: makeGet("/admin/admintofieldquota/"),
        params: {},
        adminSite: site,
        backend,
        settings: { SECRET_KEY: TEST_SECRET },
      },
      "admintofieldquota",
    );
    assertEquals(listRes.status, 200);
    const listHtml = await listRes.text();
    assertStringIncludes(
      listHtml,
      "/admin/admintofieldquota/ACME-EU,2026-Q2/",
    );
    assertStringIncludes(listHtml, 'value="ACME-EU,2026-Q2"');
    assertEquals(
      listHtml.includes(`/admin/admintofieldquota/${orgAutoId},2026-Q2/`),
      false,
    );

    // Following the encoded changelist link resolves the record cleanly
    const changeGet = await renderChangeForm(
      {
        request: makeGet("/admin/admintofieldquota/ACME-EU,2026-Q2/"),
        params: { id: "ACME-EU,2026-Q2" },
        adminSite: site,
        backend,
        settings: { SECRET_KEY: TEST_SECRET },
      },
      "admintofieldquota",
      "ACME-EU,2026-Q2",
    );
    assertEquals(changeGet.status, 200);
    const changeHtml = await changeGet.text();
    assertStringIncludes(changeHtml, "250");
  } finally {
    await reset();
    resetSettings();
    await backend.disconnect();
  }
});
