/**
 * Tests for ModelSerializer lifecycle:
 * - performCreate calling serializer.save(extra)
 * - ModelSerializer.update() database persistence
 * - FileField / ImageField async upload via @alexi/core/storage + URL resolution
 * - Async field & object validation
 * - Nested serializers (single & many, read & write, ORM ForeignKey)
 *
 * @module @alexi/restframework/serializers/model_serializer_lifecycle_test
 */

import { assertEquals, assertExists } from "jsr:@std/assert@1";
import { setup } from "@alexi/core";
import {
  AutoField,
  CharField as ModelCharField,
  FileField as ModelFileField,
  ForeignKey,
  IntegerField as ModelIntegerField,
  Manager,
  Model,
  OnDelete,
  reset,
} from "@alexi/core/db";
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";
import { resetStorage, setStorage } from "@alexi/core/storage";
import { MemoryStorage } from "@alexi/core/storage/backends/memory";
import {
  type AuthenticatedUser,
  BaseAuthentication,
} from "../authentication/mod.ts";
import { DefaultRouter } from "../routers/default_router.ts";
import { ModelViewSet } from "../viewsets/model_viewset.ts";
import type { ViewSetContext } from "../viewsets/viewset.ts";
import { CharField, FileField, ImageField, IntegerField } from "./fields.ts";
import { ModelSerializer } from "./model_serializer.ts";
import {
  FieldValidationError,
  Serializer,
  ValidationError,
} from "./serializer.ts";

// ============================================================================
// Test Models
// ============================================================================

class AuthorModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new ModelCharField({ maxLength: 100 });
  email = new ModelCharField({ maxLength: 200 });

  static objects = new Manager(AuthorModel);
  static override meta = { dbTable: "ms_lifecycle_authors", ordering: ["id"] };
}

class ArticleModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new ModelCharField({ maxLength: 200 });
  slug = new ModelCharField({ maxLength: 100, blank: true });
  ownerId = new ModelIntegerField({ default: 0 });
  author = new ForeignKey<AuthorModel>(AuthorModel, {
    onDelete: OnDelete.CASCADE,
    null: true,
  });

  static objects = new Manager(ArticleModel);
  static override meta = { dbTable: "ms_lifecycle_articles", ordering: ["id"] };
}

class DocumentModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new ModelCharField({ maxLength: 200 });
  attachment = new ModelFileField({
    uploadTo: "docs/",
    null: true,
    blank: true,
  });
  cover = new ModelFileField({
    uploadTo: "covers/",
    null: true,
    blank: true,
  });

  static objects = new Manager(DocumentModel);
  static override meta = { dbTable: "ms_lifecycle_docs", ordering: ["id"] };
}

async function setupDB() {
  const backend = new DenoKVBackend({
    name: "ms_lifecycle_test",
    path: ":memory:",
  });
  await backend.connect();
  await setup({ DATABASES: { default: backend } });
  return backend;
}

async function teardownDB(backend: DenoKVBackend) {
  await reset();
  await backend.disconnect();
}

// ============================================================================
// 1. performCreate calls serializer.save(extra) & custom serializer.create()
// ============================================================================

Deno.test("ModelViewSet.performCreate: invokes serializer.save(extra) and custom serializer.create()", async () => {
  const backend = await setupDB();
  try {
    let customCreateCalled = false;

    class ArticleSerializer extends ModelSerializer {
      static override meta = {
        model: ArticleModel,
        fields: ["id", "title", "slug", "ownerId"],
        readOnlyFields: ["id", "ownerId"],
      };

      override async create(validatedData: Record<string, unknown>) {
        customCreateCalled = true;
        // Derive slug automatically if not provided
        if (!validatedData.slug && typeof validatedData.title === "string") {
          validatedData.slug = validatedData.title
            .toLowerCase()
            .replace(/\s+/g, "-");
        }
        return await super.create(validatedData);
      }
    }

    class FakeAuth extends BaseAuthentication {
      authenticate(context: ViewSetContext): AuthenticatedUser | null {
        const uid = context.request.headers.get("X-User");
        return uid ? { id: Number(uid) } : null;
      }
    }

    class ArticleViewSet extends ModelViewSet {
      override model = ArticleModel as never;
      override serializerClass = ArticleSerializer;
      override authenticationClasses = [FakeAuth];

      override async performCreate(
        serializer: Serializer | ModelSerializer,
        context?: ViewSetContext,
      ) {
        // DRF-style: pass extra server-derived fields into serializer.save(extra)
        return await serializer.save({
          ownerId: context?.user?.id ?? 0,
        }) as Model;
      }
    }

    const router = new DefaultRouter();
    router.register("articles", ArticleViewSet);
    const listRoute = router.urls.find((u) => u.name === "article-list")!;

    const res = await listRoute.view!(
      new Request("http://localhost/articles/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-User": "99",
        },
        body: JSON.stringify({ title: "Hello Alexi" }),
      }),
      {},
    );

    assertEquals(res.status, 201);
    assertEquals(customCreateCalled, true);

    const body = await res.json();
    assertEquals(body.title, "Hello Alexi");
    assertEquals(body.slug, "hello-alexi");
    assertEquals(body.ownerId, 99);

    // Verify persisted in database
    const saved = await ArticleModel.objects.get({ id: body.id });
    assertEquals(saved.ownerId.get(), 99);
    assertEquals(saved.slug.get(), "hello-alexi");
  } finally {
    await teardownDB(backend);
  }
});

// ============================================================================
// 2. ModelSerializer.update() persists directly to the database
// ============================================================================

Deno.test("ModelSerializer.update: persists changes to the database via serializer.save()", async () => {
  const backend = await setupDB();
  try {
    const article = await ArticleModel.objects.create({
      title: "Original Title",
      slug: "original",
      ownerId: 1,
    });

    class ArticleSerializer extends ModelSerializer {
      static override meta = {
        model: ArticleModel,
        fields: ["id", "title", "slug", "ownerId"],
        readOnlyFields: ["id"],
      };
    }

    // Direct serializer.save(extra) on an existing instance must persist to DB!
    const serializer = new ArticleSerializer({
      instance: article,
      data: { title: "Updated Title" },
      partial: true,
    });

    assertEquals(await serializer.isValidAsync(), true);
    await serializer.save({ slug: "updated-slug" });

    // Re-fetch fresh from DB to verify persistence
    const fromDb = await ArticleModel.objects.get({ id: article.id.get() });
    assertEquals(fromDb.title.get(), "Updated Title");
    assertEquals(fromDb.slug.get(), "updated-slug");
    assertEquals(fromDb.ownerId.get(), 1);
  } finally {
    await teardownDB(backend);
  }
});

// ============================================================================
// 3. FileField / ImageField Async Upload + URL Resolution Lifecycle
// ============================================================================

Deno.test("ModelSerializer + FileField/ImageField: uploads files via @alexi/core/storage and resolves URLs", async () => {
  const backend = await setupDB();
  const storage = new MemoryStorage({
    baseUrl: "https://cdn.example.com/media/",
  });
  setStorage(storage);

  try {
    class DocumentSerializer extends ModelSerializer {
      static override meta = {
        model: DocumentModel,
        fields: ["id", "title", "attachment", "cover"],
        readOnlyFields: ["id"],
      };

      attachment = new FileField({
        uploadTo: "docs/",
        required: false,
        allowNull: true,
      });
      cover = new ImageField({
        uploadTo: "covers/",
        required: false,
        allowNull: true,
      });
    }

    class DocumentViewSet extends ModelViewSet {
      override model = DocumentModel as never;
      override serializerClass = DocumentSerializer;
    }

    const router = new DefaultRouter();
    router.register("documents", DocumentViewSet);
    const listRoute = router.urls.find((u) => u.name === "document-list")!;
    const detailRoute = router.urls.find((u) => u.name === "document-detail")!;

    // 1. Invalid payload (missing required title) must NOT upload orphaned file
    const badForm = new FormData();
    badForm.append(
      "attachment",
      new File(["orphan"], "orphan.txt", { type: "text/plain" }),
    );
    const badRes = await listRoute.view!(
      new Request("http://localhost/documents/", {
        method: "POST",
        body: badForm,
      }),
      {},
    );
    assertEquals(badRes.status, 400);
    assertEquals(await storage.exists("docs/orphan.txt"), false);

    // 2. Valid multipart upload with FileField + ImageField
    const formData = new FormData();
    formData.append("title", "Annual Report");
    formData.append(
      "attachment",
      new File(["pdf content"], "report.pdf", { type: "application/pdf" }),
    );
    formData.append(
      "cover",
      new File(["png bytes"], "cover.png", { type: "image/png" }),
    );

    const createRes = await listRoute.view!(
      new Request("http://localhost/documents/", {
        method: "POST",
        body: formData,
      }),
      {},
    );
    assertEquals(createRes.status, 201);
    const created = await createRes.json();

    // Files were uploaded to storage exactly once (no double-upload by ORM)
    assertEquals(await storage.exists("docs/report.pdf"), true);
    assertEquals(await storage.exists("covers/cover.png"), true);
    assertEquals(storage.count, 2);

    // Response resolves stored paths to public storage URLs
    assertEquals(
      created.attachment,
      "https://cdn.example.com/media/docs/report.pdf",
    );
    assertEquals(
      created.cover,
      "https://cdn.example.com/media/covers/cover.png",
    );

    // Database stores the relative storage paths
    const dbDoc = await DocumentModel.objects.get({ id: created.id });
    assertEquals(dbDoc.attachment.get(), "docs/report.pdf");
    assertEquals(dbDoc.cover.get(), "covers/cover.png");

    // GET detail also returns resolved URLs
    const getRes = await detailRoute.view!(
      new Request(`http://localhost/documents/${created.id}/`),
      { id: String(created.id) },
    );
    assertEquals(getRes.status, 200);
    const fetched = await getRes.json();
    assertEquals(
      fetched.attachment,
      "https://cdn.example.com/media/docs/report.pdf",
    );
  } finally {
    resetStorage();
    await teardownDB(backend);
  }
});

// ============================================================================
// 4. Async Field & Object Validation
// ============================================================================

Deno.test("Serializer: supports async field validators and async object validate()", async () => {
  const backend = await setupDB();
  try {
    await AuthorModel.objects.create({
      name: "Alice",
      email: "alice@example.com",
    });

    class UniqueAuthorSerializer extends ModelSerializer {
      static override meta = {
        model: AuthorModel,
        fields: ["id", "name", "email"],
        readOnlyFields: ["id"],
      };

      async validate_email(value: string): Promise<string> {
        const exists = await AuthorModel.objects.filter({ email: value })
          .exists();
        if (exists) {
          throw new FieldValidationError("Email already taken.");
        }
        return value.toLowerCase();
      }

      protected override async validate(
        data: Record<string, unknown>,
      ): Promise<Record<string, unknown>> {
        await Promise.resolve();
        if (
          typeof data.name === "string" &&
          typeof data.email === "string" &&
          data.name.toLowerCase() === "forbidden"
        ) {
          throw new ValidationError({
            name: ["This author name is reserved."],
          });
        }
        return data;
      }
    }

    // Duplicate email rejected by async validate_email
    const dup = new UniqueAuthorSerializer({
      data: { name: "Bob", email: "alice@example.com" },
    });
    assertEquals(await dup.isValidAsync(), false);
    assertEquals(dup.errors.email, ["Email already taken."]);

    // Reserved name rejected by async validate()
    const reserved = new UniqueAuthorSerializer({
      data: { name: "Forbidden", email: "bob@example.com" },
    });
    assertEquals(await reserved.isValidAsync(), false);
    assertEquals(reserved.errors.name, ["This author name is reserved."]);

    // Valid payload passes async validation & normalizes email
    const ok = new UniqueAuthorSerializer({
      data: { name: "Charlie", email: "CHARLIE@EXAMPLE.COM" },
    });
    assertEquals(await ok.isValidAsync(), true);
    assertEquals(ok.validatedData.email, "charlie@example.com");
  } finally {
    await teardownDB(backend);
  }
});

// ============================================================================
// 5. Nested Serializers (Single & Many, Read & Write, ORM ForeignKey)
// ============================================================================

Deno.test("Serializer: nested serializers validate and serialize single & many objects", async () => {
  class TagSerializer extends Serializer {
    name = new CharField({ maxLength: 50 });
  }

  class AuthorInlineSerializer extends Serializer {
    name = new CharField({ maxLength: 100 });
    age = new IntegerField({ minValue: 0 });
  }

  class BookSerializer extends Serializer {
    title = new CharField({ maxLength: 200 });
    author = new AuthorInlineSerializer();
    tags = new TagSerializer({ many: true, required: false });
  }

  // Valid nested input
  const valid = new BookSerializer({
    data: {
      title: "Deno in Action",
      author: { name: "Ada", age: 36 },
      tags: [{ name: "typescript" }, { name: "deno" }],
    },
  });
  assertEquals(await valid.isValidAsync(), true);
  assertEquals(valid.validatedData, {
    title: "Deno in Action",
    author: { name: "Ada", age: 36 },
    tags: [{ name: "typescript" }, { name: "deno" }],
  });

  // Invalid nested object & nested list produce structured errors
  const invalid = new BookSerializer({
    data: {
      title: "Bad Book",
      author: { name: "", age: -1 },
      tags: [{ name: "ok" }, { name: "" }],
    },
  });
  assertEquals(await invalid.isValidAsync(), false);
  assertExists(invalid.errors.author);
  const authorErrs = invalid.errors.author as Record<string, string[]>;
  assertExists(authorErrs.name);
  assertExists(authorErrs.age);

  const tagErrs = invalid.errors.tags as Array<Record<string, string[]>>;
  assertEquals(tagErrs.length, 2);
  assertEquals(tagErrs[0], {});
  assertExists(tagErrs[1].name);

  // Serialization (sync & async)
  const serialized = await new BookSerializer().toRepresentation({
    title: "Deno in Action",
    author: { name: "Ada", age: 36 },
    tags: [{ name: "typescript" }],
  });
  assertEquals(serialized, {
    title: "Deno in Action",
    author: { name: "Ada", age: 36 },
    tags: [{ name: "typescript" }],
  });
});

Deno.test("ModelSerializer: nested serializer resolves ORM ForeignKey relations", async () => {
  const backend = await setupDB();
  try {
    const author = await AuthorModel.objects.create({
      name: "Grace Hopper",
      email: "grace@example.com",
    });
    const article = await ArticleModel.objects.create({
      title: "Compilers 101",
      slug: "compilers-101",
      ownerId: 1,
      author: author.id.get(),
    });

    class AuthorNestedSerializer extends ModelSerializer {
      static override meta = {
        model: AuthorModel,
        fields: ["id", "name", "email"],
      };
    }

    class ArticleWithAuthorSerializer extends ModelSerializer {
      static override meta = {
        model: ArticleModel,
        fields: ["id", "title", "author"],
      };

      author = new AuthorNestedSerializer({ readOnly: true });
    }

    // Re-fetch article (lazy FK) and serialize asynchronously
    const freshArticle = await ArticleModel.objects.get({
      id: article.id.get(),
    });
    const serializer = new ArticleWithAuthorSerializer({
      instance: freshArticle,
    });
    const repr = await serializer.toRepresentation(freshArticle);

    assertEquals(repr.title, "Compilers 101");
    assertEquals(repr.author, {
      id: author.id.get(),
      name: "Grace Hopper",
      email: "grace@example.com",
    });
  } finally {
    await teardownDB(backend);
  }
});
