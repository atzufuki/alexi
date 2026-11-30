/**
 * Unit tests for Admin Inline Model Editing (#496)
 *
 * Covers:
 * - `InlineModelAdmin`, `TabularInline`, `StackedInline` defaults & exports (`admin.*`)
 * - `fkName` auto-detection, explicit `fkName`, missing FK error, ambiguous multiple-FK error
 * - `fields`, `exclude`, `readonlyFields`, `verboseName`, `verboseNamePlural`
 * - `extra`, `minNum`, `maxNum`, `canDelete`
 * - GET rendering (Add & Change views) for `TabularInline` and `StackedInline`
 * - POST creating parent + inline children atomically on Add
 * - POST creating, updating, and deleting inline children simultaneously on Change
 * - Blank extra rows are ignored on POST without validation errors
 * - Inline validation errors (422) prevent saving parent or any children & preserve inputs
 * - `minNum` / `maxNum` validation enforcement on GET, HTMX add-row, and POST
 * - Permission enforcement (`hasViewPermission`, `hasAddPermission`, `hasChangePermission`, `hasDeletePermission`)
 * - IDOR protection (rejecting forged PKs belonging to another parent)
 * - Transactional `atomic()` execution (verifies `atomic()` + rollback / discarded `onCommit` on child error)
 * - HTMX dynamic "Add another" endpoint (`GET /admin/<model>/inline-row/`) with OOB updates
 * - Two inlines targeting the same child model with distinct `fkName`s
 * - Custom template override via `@alexi/core/views` `templateRegistry` & XSS auto-escaping
 * - Zero external CDN scripts (no `unpkg.com`)
 */

import {
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1";
import {
  AutoField,
  BooleanField,
  CharField,
  ForeignKey,
  IntegerField,
  Manager,
  Model,
  onCommit,
  OnDelete,
  reset,
} from "../../db/mod.ts";
import { DenoKVBackend } from "../../db/backends/denokv/mod.ts";
import { setup } from "../../mod.ts";
import { createTokenPair } from "../../auth/mod.ts";
import { templateRegistry } from "../../views/mod.ts";
import {
  admin,
  AdminRouter,
  AdminSite,
  InlineModelAdmin,
  ModelAdmin,
  resolveInlinePrefixes,
  StackedInline,
  TabularInline,
} from "../mod.ts";
import {
  renderChangeForm,
  renderInlineRow,
} from "../views/changeform_views.ts";

// =============================================================================
// Test Models
// =============================================================================

class AuthorModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(AuthorModel);
  static override meta = {
    dbTable: "inline_authors",
    verboseName: "Author",
    verboseNamePlural: "Authors",
  };
}

class BookModel extends Model {
  id = new AutoField({ primaryKey: true });
  author = new ForeignKey<AuthorModel>(AuthorModel, {
    onDelete: OnDelete.CASCADE,
  });
  title = new CharField({ maxLength: 120 });
  pages = new IntegerField({ default: 100 });
  featured = new BooleanField({ default: false });
  internalNotes = new CharField({ maxLength: 200, blank: true, default: "" });

  static objects = new Manager(BookModel);
  static override meta = {
    dbTable: "inline_books",
    verboseName: "Book",
    verboseNamePlural: "Books",
  };
}

class DualFkRelationModel extends Model {
  id = new AutoField({ primaryKey: true });
  primaryAuthor = new ForeignKey<AuthorModel>(AuthorModel, {
    onDelete: OnDelete.CASCADE,
  });
  coAuthor = new ForeignKey<AuthorModel>(AuthorModel, {
    onDelete: OnDelete.SET_NULL,
    null: true,
    blank: true,
  });
  label = new CharField({ maxLength: 100 });

  static objects = new Manager(DualFkRelationModel);
  static override meta = {
    dbTable: "inline_dual_fk",
    verboseName: "Credit",
    verboseNamePlural: "Credits",
  };
}

class UnrelatedModel extends Model {
  id = new AutoField({ primaryKey: true });
  code = new CharField({ maxLength: 50 });

  static objects = new Manager(UnrelatedModel);
  static override meta = {
    dbTable: "inline_unrelated",
  };
}

// =============================================================================
// Test Helpers
// =============================================================================

const SECRET = "inline-admin-test-secret";
const CSRF = "inline-admin-csrf-token";
const TEST_SETTINGS = { SECRET_KEY: SECRET };

async function makeBackend(name = "inline_test"): Promise<DenoKVBackend> {
  const backend = new DenoKVBackend({ name, path: ":memory:" });
  await backend.connect();
  await setup({ DATABASES: { default: backend } });
  return backend;
}

async function teardownBackend(backend: DenoKVBackend): Promise<void> {
  await reset();
  await backend.disconnect();
}

async function makeToken(): Promise<string> {
  const pair = await createTokenPair(1, "admin@example.com", true, SECRET);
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
  fields: Record<string, string>,
  token: string,
): Request {
  const params = new URLSearchParams();
  params.set("csrfmiddlewaretoken", CSRF);
  for (const [k, v] of Object.entries(fields)) {
    params.set(k, v);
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

// =============================================================================
// 1. InlineModelAdmin / TabularInline / StackedInline API & FK Resolution
// =============================================================================

Deno.test("Inline: exports, defaults, and admin namespace parity", () => {
  assertEquals(admin.InlineModelAdmin, InlineModelAdmin);
  assertEquals(admin.TabularInline, TabularInline);
  assertEquals(admin.StackedInline, StackedInline);

  const tab = new TabularInline(AuthorModel);
  assertEquals(tab.layout, "tabular");
  assertEquals(tab.template, "admin/edit_inline/tabular.html");
  assertEquals(tab.extra, 3);
  assertEquals(tab.minNum, 0);
  assertEquals(tab.maxNum, null);
  assertEquals(tab.canDelete, true);

  const stacked = new StackedInline(AuthorModel);
  assertEquals(stacked.layout, "stacked");
  assertEquals(stacked.template, "admin/edit_inline/stacked.html");
});

Deno.test("Inline: getFkField auto-detects single FK and rejects missing or ambiguous FKs", () => {
  class GoodBookInline extends TabularInline {
    override model = BookModel;
  }
  const good = new GoodBookInline(AuthorModel);
  assertEquals(good.getFkField().name, "author");

  // Missing FK
  class BadUnrelatedInline extends TabularInline {
    override model = UnrelatedModel;
  }
  const bad = new BadUnrelatedInline(AuthorModel);
  assertThrows(
    () => bad.getFkField(),
    Error,
    "has no ForeignKey to 'AuthorModel'",
  );

  // Ambiguous multiple FKs without fkName
  class AmbiguousInline extends TabularInline {
    override model = DualFkRelationModel;
  }
  const amb = new AmbiguousInline(AuthorModel);
  assertThrows(
    () => amb.getFkField(),
    Error,
    "more than one ForeignKey",
  );

  // Explicit fkName resolves cleanly
  class PrimaryCreditInline extends TabularInline {
    override model = DualFkRelationModel;
    override fkName = "primaryAuthor";
  }
  const primary = new PrimaryCreditInline(AuthorModel);
  assertEquals(primary.getFkField().name, "primaryAuthor");

  // Invalid fkName throws
  class WrongFkNameInline extends TabularInline {
    override model = BookModel;
    override fkName = "nonexistent";
  }
  const wrong = new WrongFkNameInline(AuthorModel);
  assertThrows(
    () => wrong.getFkField(),
    Error,
    "does not exist on model",
  );
});

Deno.test("Inline: getFormFields respects fields, exclude, readonlyFields, and omits parent FK", () => {
  class DefaultBookInline extends TabularInline {
    override model = BookModel;
    override exclude = ["internalNotes"];
  }
  const def = new DefaultBookInline(AuthorModel);
  assertEquals(
    def.getFormFields().map((f) => f.name),
    ["title", "pages", "featured"],
  );

  class ExplicitFieldsInline extends StackedInline {
    override model = BookModel;
    override fields = ["title", "pages"];
    override readonlyFields = ["pages"];
    override verboseName = "Publication";
    override verboseNamePlural = "Publications";
  }
  const exp = new ExplicitFieldsInline(AuthorModel);
  assertEquals(exp.getFormFields().map((f) => f.name), ["title", "pages"]);
  assertEquals(exp.isFieldReadonly("pages"), true);
  assertEquals(exp.isFieldReadonly("title"), false);
  assertEquals(exp.getVerboseName(), "Publication");
  assertEquals(exp.getVerboseNamePlural(), "Publications");
});

Deno.test("Inline: resolveInlinePrefixes disambiguates duplicate child models by fkName", () => {
  class PrimaryInline extends TabularInline {
    override model = DualFkRelationModel;
    override fkName = "primaryAuthor";
  }
  class CoAuthorInline extends TabularInline {
    override model = DualFkRelationModel;
    override fkName = "coAuthor";
  }
  const p1 = new PrimaryInline(AuthorModel);
  const p2 = new CoAuthorInline(AuthorModel);
  const resolved = resolveInlinePrefixes([p1, p2]);
  assertEquals(resolved[0].prefix, "dualfkrelationmodel_set_primaryauthor");
  assertEquals(resolved[1].prefix, "dualfkrelationmodel_set_coauthor");
});

// =============================================================================
// 2. GET Rendering (TabularInline & StackedInline)
// =============================================================================

Deno.test("Inline GET: renders TabularInline and StackedInline with existing rows, extra rows, and HTMX add button", async () => {
  const backend = await makeBackend("inline_get");
  try {
    const author = await AuthorModel.objects.create({ name: "Ada Lovelace" });
    const authorId = String(author.id.get());
    await BookModel.objects.create({
      author: author.id.get(),
      title: "Notes on the Engine",
      pages: 64,
      featured: true,
    });

    class BookTabularInline extends TabularInline {
      override model = BookModel;
      override fields = ["title", "pages", "featured"];
      override extra = 1;
      override verboseName = "Book";
      override verboseNamePlural = "Published Books";
    }

    class CreditStackedInline extends StackedInline {
      override model = DualFkRelationModel;
      override fkName = "primaryAuthor";
      override fields = ["label"];
      override extra = 1;
      override verboseName = "Credit";
      override verboseNamePlural = "Author Credits";
    }

    class AuthorAdmin extends ModelAdmin {
      override inlines = [BookTabularInline, CreditStackedInline];
    }

    const site = new AdminSite({ title: "Inline Admin" });
    site.register(AuthorModel, AuthorAdmin);
    const token = await makeToken();

    const res = await renderChangeForm(
      {
        request: makeGetReq(`/admin/authormodel/${authorId}/`, token),
        params: { id: authorId },
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
      authorId,
    );

    assertEquals(res.status, 200);
    const html = await res.text();

    // TabularInline rendered with table, management form, existing row + 1 extra row
    assertStringIncludes(html, "admin-inline-tabular");
    assertStringIncludes(html, "Published Books");
    assertStringIncludes(html, 'name="bookmodel_set-TOTAL_FORMS"');
    assertStringIncludes(html, 'value="2"');
    assertStringIncludes(html, 'name="bookmodel_set-INITIAL_FORMS"');
    assertStringIncludes(html, 'name="bookmodel_set-0-title"');
    assertStringIncludes(html, 'value="Notes on the Engine"');
    assertStringIncludes(html, 'name="bookmodel_set-0-DELETE"');
    assertStringIncludes(html, 'name="bookmodel_set-1-title"');
    assertStringIncludes(html, "+ Add another Book");
    assertStringIncludes(html, "/admin/authormodel/inline-row/");

    // Parent FK field 'author' must NOT appear in inline inputs
    assertEquals(html.includes('name="bookmodel_set-0-author"'), false);

    // StackedInline rendered with stacked cards
    assertStringIncludes(html, "admin-inline-stacked");
    assertStringIncludes(html, "Author Credits");
    assertStringIncludes(html, 'name="dualfkrelationmodel_set-0-label"');
    assertStringIncludes(html, "+ Add another Credit");

    // Zero external CDN scripts
    assertEquals(html.includes("unpkg.com"), false);
  } finally {
    await teardownBackend(backend);
  }
});

// =============================================================================
// 3. POST Add & Change (Create, Update, Delete, Ignore Blank Extra Rows)
// =============================================================================

Deno.test("Inline POST Add: creates parent and inline children atomically, ignoring blank extra rows", async () => {
  const backend = await makeBackend("inline_post_add");
  try {
    class BookInline extends TabularInline {
      override model = BookModel;
      override fields = ["title", "pages", "featured"];
      override extra = 2;
    }
    class AuthorAdmin extends ModelAdmin {
      override inlines = [BookInline];
    }

    const site = new AdminSite();
    site.register(AuthorModel, AuthorAdmin);
    const token = await makeToken();

    const res = await renderChangeForm(
      {
        request: makePostReq(
          "/admin/authormodel/add/",
          {
            name: "Grace Hopper",
            "bookmodel_set-TOTAL_FORMS": "2",
            "bookmodel_set-INITIAL_FORMS": "0",
            "bookmodel_set-0-id": "",
            "bookmodel_set-0-title": "Compiler Design",
            "bookmodel_set-0-pages": "250",
            "bookmodel_set-0-featured": "on",
            // Row 1 is blank (pages stays at default 100, title empty) — should be skipped
            "bookmodel_set-1-id": "",
            "bookmodel_set-1-title": "",
            "bookmodel_set-1-pages": "100",
          },
          token,
        ),
        params: {},
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
    );

    assertEquals(res.status, 302);
    assertEquals(res.headers.get("Location"), "/admin/authormodel/");

    const authors = (await AuthorModel.objects.all().fetch()).array();
    assertEquals(authors.length, 1);
    assertEquals(authors[0].name.get(), "Grace Hopper");

    const books = (await BookModel.objects.all().fetch()).array();
    assertEquals(books.length, 1);
    assertEquals(books[0].title.get(), "Compiler Design");
    assertEquals(books[0].pages.get(), 250);
    assertEquals(books[0].featured.get(), true);
    assertEquals(books[0].author.id, authors[0].id.get());
  } finally {
    await teardownBackend(backend);
  }
});

Deno.test("Inline POST Change: updates existing child, deletes checked child, and creates new child in one submit", async () => {
  const backend = await makeBackend("inline_post_change");
  try {
    const author = await AuthorModel.objects.create({ name: "Alan Turing" });
    const authorId = String(author.id.get());
    const book1 = await BookModel.objects.create({
      author: author.id.get(),
      title: "Computable Numbers",
      pages: 36,
      featured: false,
    });
    const book2 = await BookModel.objects.create({
      author: author.id.get(),
      title: "Draft To Delete",
      pages: 10,
      featured: false,
    });

    class BookInline extends TabularInline {
      override model = BookModel;
      override fields = ["title", "pages", "featured"];
      override readonlyFields = ["featured"];
      override extra = 1;
    }
    class AuthorAdmin extends ModelAdmin {
      override inlines = [BookInline];
    }

    const site = new AdminSite();
    site.register(AuthorModel, AuthorAdmin);
    const token = await makeToken();

    const res = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/authormodel/${authorId}/`,
          {
            name: "Alan M. Turing",
            "bookmodel_set-TOTAL_FORMS": "3",
            "bookmodel_set-INITIAL_FORMS": "2",
            // Row 0: update title & pages (forged readonly 'featured=on' must be ignored)
            "bookmodel_set-0-id": String(book1.id.get()),
            "bookmodel_set-0-title": "On Computable Numbers",
            "bookmodel_set-0-pages": "42",
            "bookmodel_set-0-featured": "on",
            // Row 1: mark for deletion
            "bookmodel_set-1-id": String(book2.id.get()),
            "bookmodel_set-1-title": "Draft To Delete",
            "bookmodel_set-1-pages": "10",
            "bookmodel_set-1-DELETE": "on",
            // Row 2: add brand new book
            "bookmodel_set-2-id": "",
            "bookmodel_set-2-title": "Computing Machinery",
            "bookmodel_set-2-pages": "28",
          },
          token,
        ),
        params: { id: authorId },
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
      authorId,
    );

    assertEquals(res.status, 302);

    const updatedAuthor = await AuthorModel.objects.get({
      id: author.id.get(),
    });
    assertEquals(updatedAuthor.name.get(), "Alan M. Turing");

    const books = (
      await BookModel.objects.filter({ author: author.id.get() }).fetch()
    ).array();
    assertEquals(books.length, 2);

    const titles = books.map((b) => b.title.get()).sort();
    assertEquals(titles, ["Computing Machinery", "On Computable Numbers"]);

    const updatedBook1 = books.find((b) => b.id.get() === book1.id.get())!;
    assertEquals(updatedBook1.pages.get(), 42);
    // readonlyFields protected from forged POST
    assertEquals(updatedBook1.featured.get(), false);
  } finally {
    await teardownBackend(backend);
  }
});

// =============================================================================
// 4. Validation, minNum, maxNum, and IDOR Protection
// =============================================================================

Deno.test("Inline Validation: invalid inline row returns 422 and saves neither parent nor children", async () => {
  const backend = await makeBackend("inline_validation");
  try {
    class BookInline extends TabularInline {
      override model = BookModel;
      override fields = ["title", "pages"];
    }
    class AuthorAdmin extends ModelAdmin {
      override inlines = [BookInline];
    }

    const site = new AdminSite();
    site.register(AuthorModel, AuthorAdmin);
    const token = await makeToken();

    const res = await renderChangeForm(
      {
        request: makePostReq(
          "/admin/authormodel/add/",
          {
            name: "Should Not Save",
            "bookmodel_set-TOTAL_FORMS": "1",
            "bookmodel_set-INITIAL_FORMS": "0",
            "bookmodel_set-0-id": "",
            "bookmodel_set-0-title": "Valid Title",
            "bookmodel_set-0-pages": "not-an-integer",
          },
          token,
        ),
        params: {},
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
    );

    assertEquals(res.status, 422);
    const html = await res.text();
    assertStringIncludes(html, "Enter a whole number.");
    assertStringIncludes(html, "Should Not Save");
    assertStringIncludes(html, "Valid Title");

    // Neither parent nor child persisted
    assertEquals((await AuthorModel.objects.all().fetch()).array().length, 0);
    assertEquals((await BookModel.objects.all().fetch()).array().length, 0);
  } finally {
    await teardownBackend(backend);
  }
});

Deno.test("Inline minNum & maxNum: enforced on GET, HTMX add-row, and POST", async () => {
  const backend = await makeBackend("inline_minmax");
  try {
    class BoundedBookInline extends TabularInline {
      override model = BookModel;
      override fields = ["title", "pages"];
      override extra = 0;
      override minNum = 1;
      override maxNum = 2;
    }
    class AuthorAdmin extends ModelAdmin {
      override inlines = [BoundedBookInline];
    }

    const site = new AdminSite();
    site.register(AuthorModel, AuthorAdmin);
    const token = await makeToken();

    // GET renders at least minNum (1) empty row even though extra = 0
    const getRes = await renderChangeForm(
      {
        request: makeGetReq("/admin/authormodel/add/", token),
        params: {},
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
    );
    assertEquals(getRes.status, 200);
    const getHtml = await getRes.text();
    assertStringIncludes(getHtml, 'name="bookmodel_set-0-title"');
    assertStringIncludes(getHtml, "+ Add another Book");

    // POST with 0 filled rows violates minNum = 1
    const underRes = await renderChangeForm(
      {
        request: makePostReq(
          "/admin/authormodel/add/",
          {
            name: "No Books Author",
            "bookmodel_set-TOTAL_FORMS": "1",
            "bookmodel_set-INITIAL_FORMS": "0",
            "bookmodel_set-0-id": "",
            "bookmodel_set-0-title": "",
            "bookmodel_set-0-pages": "100",
          },
          token,
        ),
        params: {},
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
    );
    assertEquals(underRes.status, 422);
    assertStringIncludes(
      await underRes.text(),
      "Please submit at least 1 Book.",
    );

    // POST with 3 filled rows violates maxNum = 2
    const overRes = await renderChangeForm(
      {
        request: makePostReq(
          "/admin/authormodel/add/",
          {
            name: "Too Many Books",
            "bookmodel_set-TOTAL_FORMS": "3",
            "bookmodel_set-INITIAL_FORMS": "0",
            "bookmodel_set-0-id": "",
            "bookmodel_set-0-title": "Book 1",
            "bookmodel_set-0-pages": "10",
            "bookmodel_set-1-id": "",
            "bookmodel_set-1-title": "Book 2",
            "bookmodel_set-1-pages": "20",
            "bookmodel_set-2-id": "",
            "bookmodel_set-2-title": "Book 3",
            "bookmodel_set-2-pages": "30",
          },
          token,
        ),
        params: {},
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
    );
    assertEquals(overRes.status, 422);
    assertStringIncludes(
      await overRes.text(),
      "Please submit at most 2 Books.",
    );

    // HTMX add-row at index=1 succeeds (nextTotalForms=2, hides add button since maxNum=2)
    const rowRes1 = await renderInlineRow(
      {
        request: makeGetReq(
          "/admin/authormodel/inline-row/?prefix=bookmodel_set&index=1",
          token,
        ),
        params: {},
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
    );
    assertEquals(rowRes1.status, 200);
    const rowHtml1 = await rowRes1.text();
    assertStringIncludes(rowHtml1, 'name="bookmodel_set-1-title"');
    assertStringIncludes(rowHtml1, 'value="2"');
    assertEquals(rowHtml1.includes("+ Add another Book"), false);

    // HTMX add-row at index=2 rejected (maxNum reached)
    const rowRes2 = await renderInlineRow(
      {
        request: makeGetReq(
          "/admin/authormodel/inline-row/?prefix=bookmodel_set&index=2",
          token,
        ),
        params: {},
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
    );
    assertEquals(rowRes2.status, 400);
  } finally {
    await teardownBackend(backend);
  }
});

Deno.test("Inline Security: rejects forged child PK belonging to a different parent (IDOR)", async () => {
  const backend = await makeBackend("inline_idor");
  try {
    const authorA = await AuthorModel.objects.create({ name: "Author A" });
    const authorB = await AuthorModel.objects.create({ name: "Author B" });
    const bookOfB = await BookModel.objects.create({
      author: authorB.id.get(),
      title: "Secret Book of B",
      pages: 50,
    });

    class BookInline extends TabularInline {
      override model = BookModel;
      override fields = ["title", "pages"];
    }
    class AuthorAdmin extends ModelAdmin {
      override inlines = [BookInline];
    }

    const site = new AdminSite();
    site.register(AuthorModel, AuthorAdmin);
    const token = await makeToken();

    const authorAId = String(authorA.id.get());
    const res = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/authormodel/${authorAId}/`,
          {
            name: "Author A",
            "bookmodel_set-TOTAL_FORMS": "1",
            "bookmodel_set-INITIAL_FORMS": "1",
            "bookmodel_set-0-id": String(bookOfB.id.get()),
            "bookmodel_set-0-title": "Hijacked!",
            "bookmodel_set-0-pages": "99",
          },
          token,
        ),
        params: { id: authorAId },
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
      authorAId,
    );

    assertEquals(res.status, 422);
    assertStringIncludes(await res.text(), "Invalid inline object reference.");

    // Book of B must remain completely untouched
    const reloaded = await BookModel.objects.get({ id: bookOfB.id.get() });
    assertEquals(reloaded.title.get(), "Secret Book of B");
  } finally {
    await teardownBackend(backend);
  }
});

// =============================================================================
// 5. Child Model Permission Enforcement
// =============================================================================

Deno.test("Inline Permissions: enforces hasAddPermission, hasChangePermission, hasDeletePermission, and hasViewPermission", async () => {
  const backend = await makeBackend("inline_perms");
  try {
    const author = await AuthorModel.objects.create({ name: "Perm Author" });
    const authorId = String(author.id.get());
    const book = await BookModel.objects.create({
      author: author.id.get(),
      title: "Original Book",
      pages: 123,
    });
    const bookId = String(book.id.get());
    const token = await makeToken();

    // Case A: View-only inline (add=false, change=false, delete=false)
    class ViewOnlyBookInline extends TabularInline {
      override model = BookModel;
      override fields = ["title", "pages"];
      override extra = 2;

      override hasViewPermission(): boolean {
        return true;
      }
      override hasAddPermission(): boolean {
        return false;
      }
      override hasChangePermission(): boolean {
        return false;
      }
      override hasDeletePermission(): boolean {
        return false;
      }
    }

    class ViewOnlyInlineAuthorAdmin extends ModelAdmin {
      override inlines = [ViewOnlyBookInline];
    }

    const siteA = new AdminSite();
    siteA.register(AuthorModel, ViewOnlyInlineAuthorAdmin);

    // GET renders existing row read-only, 0 extra rows, no Add button, no Delete checkbox
    const getRes = await renderChangeForm(
      {
        request: makeGetReq(`/admin/authormodel/${authorId}/`, token),
        params: { id: authorId },
        adminSite: siteA,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
      authorId,
    );
    assertEquals(getRes.status, 200);
    const getHtml = await getRes.text();
    assertStringIncludes(getHtml, "Original Book");
    assertStringIncludes(getHtml, "admin-readonly");
    assertEquals(getHtml.includes('name="bookmodel_set-0-title"'), false);
    assertEquals(getHtml.includes('name="bookmodel_set-1-title"'), false);
    assertEquals(getHtml.includes("+ Add another"), false);
    assertEquals(getHtml.includes("-DELETE"), false);

    // HTMX inline-row returns 403 when hasAddPermission is false
    const htmxDenied = await renderInlineRow(
      {
        request: makeGetReq(
          `/admin/authormodel/inline-row/?prefix=bookmodel_set&index=1&parentId=${authorId}`,
          token,
        ),
        params: {},
        adminSite: siteA,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
    );
    assertEquals(htmxDenied.status, 403);

    // Forged POST edit to existing child is ignored (child unchanged, parent updates)
    const forgedEditRes = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/authormodel/${authorId}/`,
          {
            name: "Updated Parent Only",
            "bookmodel_set-TOTAL_FORMS": "1",
            "bookmodel_set-INITIAL_FORMS": "1",
            "bookmodel_set-0-id": bookId,
            "bookmodel_set-0-title": "Forged Title",
            "bookmodel_set-0-pages": "999",
          },
          token,
        ),
        params: { id: authorId },
        adminSite: siteA,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
      authorId,
    );
    assertEquals(forgedEditRes.status, 302);
    const reloadedBook = await BookModel.objects.get({ id: book.id.get() });
    assertEquals(reloadedBook.title.get(), "Original Book");

    // Forged POST add when hasAddPermission=false returns 403
    const forgedAddRes = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/authormodel/${authorId}/`,
          {
            name: "Updated Parent Only",
            "bookmodel_set-TOTAL_FORMS": "2",
            "bookmodel_set-INITIAL_FORMS": "1",
            "bookmodel_set-0-id": bookId,
            "bookmodel_set-1-id": "",
            "bookmodel_set-1-title": "Unauthorized New Book",
            "bookmodel_set-1-pages": "50",
          },
          token,
        ),
        params: { id: authorId },
        adminSite: siteA,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
      authorId,
    );
    assertEquals(forgedAddRes.status, 403);
    assertEquals((await BookModel.objects.all().fetch()).array().length, 1);

    // Forged POST delete when hasDeletePermission=false returns 403
    const forgedDelRes = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/authormodel/${authorId}/`,
          {
            name: "Updated Parent Only",
            "bookmodel_set-TOTAL_FORMS": "1",
            "bookmodel_set-INITIAL_FORMS": "1",
            "bookmodel_set-0-id": bookId,
            "bookmodel_set-0-DELETE": "on",
          },
          token,
        ),
        params: { id: authorId },
        adminSite: siteA,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
      authorId,
    );
    assertEquals(forgedDelRes.status, 403);
    assertEquals((await BookModel.objects.all().fetch()).array().length, 1);

    // Case B: Inline with NO permissions at all is hidden completely
    class HiddenBookInline extends TabularInline {
      override model = BookModel;
      override hasViewPermission(): boolean {
        return false;
      }
      override hasAddPermission(): boolean {
        return false;
      }
      override hasChangePermission(): boolean {
        return false;
      }
      override hasDeletePermission(): boolean {
        return false;
      }
    }
    class HiddenInlineAuthorAdmin extends ModelAdmin {
      override inlines = [HiddenBookInline];
    }
    const siteB = new AdminSite();
    siteB.register(AuthorModel, HiddenInlineAuthorAdmin);

    const hiddenRes = await renderChangeForm(
      {
        request: makeGetReq(`/admin/authormodel/${authorId}/`, token),
        params: { id: authorId },
        adminSite: siteB,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
      authorId,
    );
    assertEquals(hiddenRes.status, 200);
    const hiddenHtml = await hiddenRes.text();
    assertEquals(hiddenHtml.includes("admin-inline-group"), false);
  } finally {
    await teardownBackend(backend);
  }
});

// =============================================================================
// 6. Transactional atomic() Execution & Rollback Behavior
// =============================================================================

Deno.test("Inline atomic(): executes parent + inline saves inside active transaction and discards onCommit on failure", async () => {
  const backend = await makeBackend("inline_atomic");
  try {
    let parentHadActiveTx = false;
    let childHadActiveTx = false;
    const committedEvents: string[] = [];

    class FailingBookInline extends TabularInline {
      override model = BookModel;
      override fields = ["title", "pages"];

      override async saveModel(
        _req: Request,
        obj: Model,
        _form: Record<string, unknown>,
        _change: boolean,
      ): Promise<void> {
        childHadActiveTx = backend.getActiveTransaction() !== undefined;
        onCommit(() => {
          committedEvents.push("child_committed");
        }, { using: backend });
        if ((obj as BookModel).title.get() === "TRIGGER_ERROR") {
          throw new Error("Simulated inline persistence failure");
        }
        await obj.save();
      }
    }

    class TrackedAuthorAdmin extends ModelAdmin {
      override inlines = [FailingBookInline];

      override async saveModel(
        _req: Request,
        obj: Model,
        _form: Record<string, unknown>,
        _change: boolean,
      ): Promise<void> {
        parentHadActiveTx = backend.getActiveTransaction() !== undefined;
        onCommit(() => {
          committedEvents.push("parent_committed");
        }, { using: backend });
        await obj.save();
      }
    }

    const site = new AdminSite();
    site.register(AuthorModel, TrackedAuthorAdmin);
    const token = await makeToken();

    // 1. Failing child save rolls back transaction -> onCommit callbacks discarded, returns 500
    const failRes = await renderChangeForm(
      {
        request: makePostReq(
          "/admin/authormodel/add/",
          {
            name: "Atomic Rollback Author",
            "bookmodel_set-TOTAL_FORMS": "1",
            "bookmodel_set-INITIAL_FORMS": "0",
            "bookmodel_set-0-id": "",
            "bookmodel_set-0-title": "TRIGGER_ERROR",
            "bookmodel_set-0-pages": "50",
          },
          token,
        ),
        params: {},
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
    );

    assertEquals(failRes.status, 500);
    assertEquals(parentHadActiveTx, true);
    assertEquals(childHadActiveTx, true);
    assertEquals(committedEvents, []);
    assertStringIncludes(
      await failRes.text(),
      "Simulated inline persistence failure",
    );

    // 2. Successful save commits transaction -> both onCommit callbacks run
    parentHadActiveTx = false;
    childHadActiveTx = false;
    const okRes = await renderChangeForm(
      {
        request: makePostReq(
          "/admin/authormodel/add/",
          {
            name: "Atomic Success Author",
            "bookmodel_set-TOTAL_FORMS": "1",
            "bookmodel_set-INITIAL_FORMS": "0",
            "bookmodel_set-0-id": "",
            "bookmodel_set-0-title": "Clean Book",
            "bookmodel_set-0-pages": "80",
          },
          token,
        ),
        params: {},
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
    );

    assertEquals(okRes.status, 302);
    assertEquals(parentHadActiveTx, true);
    assertEquals(childHadActiveTx, true);
    assertEquals(committedEvents, ["parent_committed", "child_committed"]);
  } finally {
    await teardownBackend(backend);
  }
});

// =============================================================================
// 7. AdminRouter Routing for HTMX Inline Row & Template Override / XSS Escaping
// =============================================================================

Deno.test("Inline Router & Templates: AdminRouter dispatches /inline-row/ and escapes XSS", async () => {
  const backend = await makeBackend("inline_router");
  try {
    const author = await AuthorModel.objects.create({ name: "XSS Author" });
    await BookModel.objects.create({
      author: author.id.get(),
      title: '<script>alert("xss")</script>',
      pages: 10,
    });

    class BookInline extends TabularInline {
      override model = BookModel;
      override fields = ["title", "pages"];
      override extra = 1;
    }
    class AuthorAdmin extends ModelAdmin {
      override inlines = [BookInline];
    }

    const site = new AdminSite({ urlPrefix: "/admin" });
    site.register(AuthorModel, AuthorAdmin);
    const router = new AdminRouter(site, backend, TEST_SETTINGS);
    const token = await makeToken();

    // GET changeform escapes child field XSS payload
    const cfRes = await router.handle(
      makeGetReq(`/admin/authormodel/${author.id.get()}/`, token),
    );
    assertEquals(cfRes.status, 200);
    const cfHtml = await cfRes.text();
    assertEquals(cfHtml.includes('<script>alert("xss")</script>'), false);
    assertStringIncludes(
      cfHtml,
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;",
    );

    // GET /admin/authormodel/inline-row/ routed properly (not swallowed by :id/)
    const rowRes = await router.handle(
      makeGetReq(
        `/admin/authormodel/inline-row/?prefix=bookmodel_set&index=2&parentId=${author.id.get()}`,
        token,
      ),
    );
    assertEquals(rowRes.status, 200);
    const rowHtml = await rowRes.text();
    assertStringIncludes(rowHtml, 'name="bookmodel_set-2-title"');
    assertStringIncludes(rowHtml, 'name="bookmodel_set-TOTAL_FORMS"');
    assertStringIncludes(rowHtml, 'value="3"');
    assertStringIncludes(rowHtml, 'hx-swap-oob="true"');

    // Template override via @alexi/core/views templateRegistry works for inline templates
    templateRegistry.register(
      "admin/edit_inline/tabular.html",
      '<section class="custom-tabular-override">{{ inline.verboseNamePlural }}</section>',
    );
    try {
      const overrideRes = await router.handle(
        makeGetReq(`/admin/authormodel/${author.id.get()}/`, token),
      );
      assertEquals(overrideRes.status, 200);
      assertStringIncludes(
        await overrideRes.text(),
        '<section class="custom-tabular-override">Books</section>',
      );
    } finally {
      templateRegistry.clear();
    }
  } finally {
    await teardownBackend(backend);
  }
});

// =============================================================================
// 8. Multiple Inlines to Same Child Model (fkName), canDelete=false & Custom validateForm
// =============================================================================

Deno.test("Inline: multiple inlines to same child model via distinct fkName save independently", async () => {
  const backend = await makeBackend("inline_multi_fk");
  try {
    class PrimaryCreditInline extends TabularInline {
      override model = DualFkRelationModel;
      override fkName = "primaryAuthor";
      override fields = ["label"];
      override extra = 1;
      override verboseName = "Primary Credit";
      override verboseNamePlural = "Primary Credits";
    }

    class CoAuthorCreditInline extends StackedInline {
      override model = DualFkRelationModel;
      override fkName = "coAuthor";
      override fields = ["label"];
      override extra = 1;
      override verboseName = "Co-Author Credit";
      override verboseNamePlural = "Co-Author Credits";
    }

    class AuthorAdmin extends ModelAdmin {
      override inlines = [PrimaryCreditInline, CoAuthorCreditInline];
    }

    const site = new AdminSite();
    site.register(AuthorModel, AuthorAdmin);
    const token = await makeToken();

    const getRes = await renderChangeForm(
      {
        request: makeGetReq("/admin/authormodel/add/", token),
        params: {},
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
    );
    assertEquals(getRes.status, 200);
    const getHtml = await getRes.text();
    assertStringIncludes(
      getHtml,
      'name="dualfkrelationmodel_set_primaryauthor-0-label"',
    );
    assertStringIncludes(
      getHtml,
      'name="dualfkrelationmodel_set_coauthor-0-label"',
    );

    const postRes = await renderChangeForm(
      {
        request: makePostReq(
          "/admin/authormodel/add/",
          {
            name: "Multi-Credit Author",
            "dualfkrelationmodel_set_primaryauthor-TOTAL_FORMS": "1",
            "dualfkrelationmodel_set_primaryauthor-INITIAL_FORMS": "0",
            "dualfkrelationmodel_set_primaryauthor-0-id": "",
            "dualfkrelationmodel_set_primaryauthor-0-label": "Lead Writer",
            "dualfkrelationmodel_set_coauthor-TOTAL_FORMS": "1",
            "dualfkrelationmodel_set_coauthor-INITIAL_FORMS": "0",
            "dualfkrelationmodel_set_coauthor-0-id": "",
            "dualfkrelationmodel_set_coauthor-0-label": "Guest Editor",
          },
          token,
        ),
        params: {},
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
    );
    assertEquals(postRes.status, 302);

    const authors = (await AuthorModel.objects.all().fetch()).array();
    assertEquals(authors.length, 1);
    const authorPk = authors[0].id.get();

    const primaryCredits = (
      await DualFkRelationModel.objects.filter({ primaryAuthor: authorPk })
        .fetch()
    ).array();
    assertEquals(primaryCredits.length, 1);
    assertEquals(primaryCredits[0].label.get(), "Lead Writer");

    const coCredits = (
      await DualFkRelationModel.objects.filter({ coAuthor: authorPk }).fetch()
    ).array();
    assertEquals(coCredits.length, 1);
    assertEquals(coCredits[0].label.get(), "Guest Editor");
  } finally {
    await teardownBackend(backend);
  }
});

Deno.test("Inline: canDelete=false hides delete checkbox and blocks forged delete; custom validateForm __all__ renders row error", async () => {
  const backend = await makeBackend("inline_candelete_customval");
  try {
    const author = await AuthorModel.objects.create({ name: "Strict Author" });
    const authorId = String(author.id.get());
    const book = await BookModel.objects.create({
      author: author.id.get(),
      title: "Protected Book",
      pages: 200,
    });
    const bookId = String(book.id.get());

    class StrictBookInline extends StackedInline {
      override model = BookModel;
      override fields = ["title", "pages"];
      override canDelete = false;
      override extra = 1;

      override validateForm(data: Record<string, unknown>) {
        const res = super.validateForm(data) as {
          valid: boolean;
          errors: Record<string, string[]>;
        };
        if (data.title === "Banned" && Number(data.pages) < 50) {
          res.errors["__all__"] = [
            "Banned books must have at least 50 pages.",
          ];
          res.valid = false;
        }
        return res;
      }
    }

    class StrictAuthorAdmin extends ModelAdmin {
      override inlines = [StrictBookInline];
    }

    const site = new AdminSite();
    site.register(AuthorModel, StrictAuthorAdmin);
    const token = await makeToken();

    // GET must not render any DELETE checkbox
    const getRes = await renderChangeForm(
      {
        request: makeGetReq(`/admin/authormodel/${authorId}/`, token),
        params: { id: authorId },
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
      authorId,
    );
    assertEquals(getRes.status, 200);
    assertEquals((await getRes.text()).includes("-DELETE"), false);

    // Forged DELETE returns 403
    const delRes = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/authormodel/${authorId}/`,
          {
            name: "Strict Author",
            "bookmodel_set-TOTAL_FORMS": "1",
            "bookmodel_set-INITIAL_FORMS": "1",
            "bookmodel_set-0-id": bookId,
            "bookmodel_set-0-DELETE": "on",
          },
          token,
        ),
        params: { id: authorId },
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
      authorId,
    );
    assertEquals(delRes.status, 403);

    // Custom validateForm __all__ row error returns 422
    const valRes = await renderChangeForm(
      {
        request: makePostReq(
          `/admin/authormodel/${authorId}/`,
          {
            name: "Strict Author",
            "bookmodel_set-TOTAL_FORMS": "2",
            "bookmodel_set-INITIAL_FORMS": "1",
            "bookmodel_set-0-id": bookId,
            "bookmodel_set-0-title": "Protected Book",
            "bookmodel_set-0-pages": "200",
            "bookmodel_set-1-id": "",
            "bookmodel_set-1-title": "Banned",
            "bookmodel_set-1-pages": "10",
          },
          token,
        ),
        params: { id: authorId },
        adminSite: site,
        backend,
        settings: TEST_SETTINGS,
      },
      "authormodel",
      authorId,
    );
    assertEquals(valRes.status, 422);
    assertStringIncludes(
      await valRes.text(),
      "Banned books must have at least 50 pages.",
    );
  } finally {
    await teardownBackend(backend);
  }
});
