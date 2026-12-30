/**
 * Unit tests for the Migration TypeScript Code Generator (`codegen.ts`)
 *
 * Covers:
 * - `create_model` with all built-in fields, ForeignKey/OneToOneField/ManyToManyField,
 *   `OnDelete.*`, and `static override meta` (`dbTable`, `ordering`, `uniqueTogether`, `indexes`)
 * - `add_field`, `remove_field`, `alter_field`, `delete_model`, `add_index`, `remove_index`
 * - Topological ordering of `create_model` (referenced before referencing) and
 *   reverse topological ordering of `delete_model`
 * - Safe DDL phase ordering (`add_field` before `add_index`, `remove_index` before `remove_field`)
 * - `--empty` skeleton generation
 * - Graceful handling of non-serializable option values (functions, validators) with `// TODO:`
 * - Exact minimal imports (zero unused imports)
 * - Strict TypeScript `deno check` verification on generated migration files
 *
 * @module @alexi/core/db/migrations/codegen_test
 */

import {
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import {
  AutoField,
  BinaryField,
  BooleanField,
  CharField,
  DateField,
  DateTimeField,
  DecimalField,
  FileField,
  FloatField,
  ForeignKey,
  ImageField,
  IntegerField,
  JSONField,
  ManyToManyField,
  Model,
  type ModelMeta,
  OnDelete,
  OneToOneField,
  TextField,
  UUIDField,
} from "../mod.ts";
import {
  type Change,
  generateMigrationFile,
  ModelState,
  orderChangesTopologically,
  ProjectState,
  serializeFieldState,
  StateComparator,
} from "./mod.ts";

// ============================================================================
// Helpers
// ============================================================================

async function assertDenoCheckPasses(
  code: string,
  name: string,
): Promise<void> {
  const tmpDir = await Deno.makeTempDir({ prefix: "alexi_codegen_check_" });
  const filePath = `${tmpDir}/${name}.ts`;
  try {
    await Deno.writeTextFile(filePath, code);
    const checkCmd = new Deno.Command(Deno.execPath(), {
      args: ["check", "--config", `${Deno.cwd()}/deno.json`, filePath],
      stdout: "piped",
      stderr: "piped",
    });
    const checkOut = await checkCmd.output();
    const checkStderr = new TextDecoder().decode(checkOut.stderr);
    assertEquals(
      checkOut.code,
      0,
      `deno check failed for ${name}.ts:\n${checkStderr}\n\nGenerated source:\n${code}`,
    );

    const lintCmd = new Deno.Command(Deno.execPath(), {
      args: ["lint", "--config", `${Deno.cwd()}/deno.json`, filePath],
      stdout: "piped",
      stderr: "piped",
    });
    const lintOut = await lintCmd.output();
    const lintStderr = new TextDecoder().decode(lintOut.stderr);
    assertEquals(
      lintOut.code,
      0,
      `deno lint failed for ${name}.ts:\n${lintStderr}\n\nGenerated source:\n${code}`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
}

// ============================================================================
// Tests: create_model + all built-in fields + static override meta
// ============================================================================

Deno.test("codegen: create_model with ForeignKey, DecimalField, CharField, BooleanField, DateTimeField, and full meta", async () => {
  class Author extends Model {
    static override meta: ModelMeta = {
      dbTable: "authors",
      ordering: ["name"],
    };
    id = new AutoField({ primaryKey: true });
    name = new CharField({ maxLength: 100 });
    bio = new TextField({ null: true, blank: true });
  }

  class Tag extends Model {
    static override meta: ModelMeta = { dbTable: "tags" };
    id = new AutoField({ primaryKey: true });
    label = new CharField({ maxLength: 50, unique: true });
  }

  class Article extends Model {
    static override meta: ModelMeta = {
      dbTable: "articles",
      ordering: ["-createdAt"],
      uniqueTogether: [["author", "slug"]],
      indexes: [
        { fields: ["slug"], name: "idx_articles_slug", unique: true },
        { fields: ["isPublished"] },
      ],
    };
    id = new AutoField({ primaryKey: true });
    externalId = new UUIDField({ unique: true });
    title = new CharField({ maxLength: 200, dbIndex: true });
    slug = new CharField({ maxLength: 200, dbColumn: "article_slug" });
    status = new CharField({
      maxLength: 20,
      default: "draft",
      choices: [["draft", "Draft"], ["published", "Published"]],
    });
    views = new IntegerField({ default: 0 });
    rating = new FloatField({ null: true });
    price = new DecimalField({ maxDigits: 10, decimalPlaces: 2 });
    isPublished = new BooleanField({ default: false });
    publishedDate = new DateField({ null: true });
    createdAt = new DateTimeField({ autoNowAdd: true });
    updatedAt = new DateTimeField({ autoNow: true });
    metadata = new JSONField({ default: {} });
    payload = new BinaryField({ null: true });
    attachment = new FileField({ uploadTo: "attachments/" });
    cover = new ImageField({ uploadTo: "covers/", maxSize: 1024 * 1024 });
    author = new ForeignKey<Author>(Author, {
      onDelete: OnDelete.CASCADE,
      relatedName: "articles",
    });
    tags = new ManyToManyField<Tag>(Tag, { relatedName: "articles" });
  }

  class AuthorProfile extends Model {
    static override meta: ModelMeta = { dbTable: "author_profiles" };
    id = new AutoField({ primaryKey: true });
    author = new OneToOneField<Author>(Author, {
      onDelete: OnDelete.PROTECT,
      relatedName: "profile",
    });
  }

  // Intentionally pass models out of dependency order to verify topological sorting
  const toState = ProjectState.fromModels(
    new Map<string, Array<new () => Model>>([
      ["blog", [Article, AuthorProfile, Tag, Author]],
    ]),
  );
  const comparator = new StateComparator({ detectRenames: false });
  const changes = comparator.compare(ProjectState.empty(), toState);

  const code = generateMigrationFile({
    appLabel: "blog",
    migrationName: "0001_initial",
    changes,
    fromState: ProjectState.empty(),
    toState,
    createdAt: "2026-01-01T00:00:00.000Z",
  });

  // Exact minimal imports present
  assertStringIncludes(
    code,
    'import { Migration } from "@alexi/core/db/migrations";',
  );
  assertStringIncludes(code, "AutoField");
  assertStringIncludes(code, "BinaryField");
  assertStringIncludes(code, "BooleanField");
  assertStringIncludes(code, "CharField");
  assertStringIncludes(code, "DateField");
  assertStringIncludes(code, "DateTimeField");
  assertStringIncludes(code, "DecimalField");
  assertStringIncludes(code, "FileField");
  assertStringIncludes(code, "FloatField");
  assertStringIncludes(code, "ForeignKey");
  assertStringIncludes(code, "ImageField");
  assertStringIncludes(code, "IntegerField");
  assertStringIncludes(code, "JSONField");
  assertStringIncludes(code, "ManyToManyField");
  assertStringIncludes(code, "Model");
  assertStringIncludes(code, "OnDelete");
  assertStringIncludes(code, "OneToOneField");
  assertStringIncludes(code, "TextField");
  assertStringIncludes(code, "UUIDField");

  // Snapshot models and meta
  assertStringIncludes(code, "class Author extends Model {");
  assertStringIncludes(code, 'dbTable: "articles"');
  assertStringIncludes(code, 'ordering: ["-createdAt"]');
  assertStringIncludes(code, 'uniqueTogether: [["author", "slug"]]');
  assertStringIncludes(
    code,
    '{ fields: ["slug"], name: "idx_articles_slug", unique: true }',
  );

  // Field serialization details
  assertStringIncludes(
    code,
    "price = new DecimalField({ maxDigits: 10, decimalPlaces: 2 });",
  );
  assertStringIncludes(
    code,
    "isPublished = new BooleanField({ default: false });",
  );
  assertStringIncludes(
    code,
    "createdAt = new DateTimeField({ autoNowAdd: true });",
  );
  assertStringIncludes(
    code,
    "updatedAt = new DateTimeField({ autoNow: true });",
  );
  assertStringIncludes(
    code,
    'author = new ForeignKey<Author>(Author, { onDelete: OnDelete.CASCADE, relatedName: "articles" });',
  );
  assertStringIncludes(
    code,
    'author = new OneToOneField<Author>(Author, { onDelete: OnDelete.PROTECT, relatedName: "profile" });',
  );
  assertStringIncludes(
    code,
    'tags = new ManyToManyField<Tag>(Tag, { relatedName: "articles" });',
  );

  // Topological ordering: Author and Tag must be created BEFORE Article and AuthorProfile
  const createAuthorIdx = code.indexOf("await schema.createModel(Author);");
  const createTagIdx = code.indexOf("await schema.createModel(Tag);");
  const createArticleIdx = code.indexOf("await schema.createModel(Article);");
  const createProfileIdx = code.indexOf(
    "await schema.createModel(AuthorProfile);",
  );
  assertEquals(createAuthorIdx < createArticleIdx, true);
  assertEquals(createTagIdx < createArticleIdx, true);
  assertEquals(createAuthorIdx < createProfileIdx, true);

  // backwards() omitted for auto-reversal
  assertFalse(code.includes("async backwards("));
  assertFalse(code.includes("Migration not implemented"));

  // Generated TypeScript compiles cleanly under strict deno check
  await assertDenoCheckPasses(code, "0001_initial");
});

// ============================================================================
// Tests: individual field types (BigIntegerField, EmailField, URLField, etc.)
// ============================================================================

Deno.test("codegen: serializeFieldState handles BigIntegerField, EmailField, URLField, and OnDelete variants", () => {
  const email = serializeFieldState({
    type: "EmailField",
    options: { maxLength: 254, unique: true, null: false, blank: false },
    columnName: "email",
  });
  assertEquals(
    email.expression,
    "new EmailField({ maxLength: 254, unique: true })",
  );
  assertEquals(email.imports, ["EmailField"]);
  assertEquals(email.todos, []);

  const url = serializeFieldState({
    type: "URLField",
    options: { maxLength: 500, null: true, blank: true },
    columnName: "website",
  });
  assertEquals(
    url.expression,
    "new URLField({ maxLength: 500, null: true, blank: true })",
  );
  assertEquals(url.imports, ["URLField"]);

  const bigInt = serializeFieldState({
    type: "BigIntegerField",
    options: { default: 0, dbIndex: true },
    columnName: "counter",
  });
  assertEquals(
    bigInt.expression,
    "new BigIntegerField({ default: 0, dbIndex: true })",
  );
  assertEquals(bigInt.imports, ["BigIntegerField"]);

  const fkSetNull = serializeFieldState(
    {
      type: "ForeignKey",
      relatedModel: "User",
      options: { onDelete: OnDelete.SET_NULL, null: true },
      columnName: "owner_id",
    },
    { availableModelNames: new Set(["User"]) },
  );
  assertEquals(
    fkSetNull.expression,
    "new ForeignKey<User>(User, { onDelete: OnDelete.SET_NULL, null: true })",
  );
  assertEquals(fkSetNull.imports.sort(), ["ForeignKey", "OnDelete"]);
});

// ============================================================================
// Tests: add_field, remove_field, alter_field, delete_model, add_index, remove_index
// ============================================================================

Deno.test("codegen: add_field, remove_field, alter_field, add_index, remove_index emit runnable calls and pass deno check", async () => {
  class PostV1 extends Model {
    static override meta: ModelMeta = {
      dbTable: "posts",
      indexes: [{ fields: ["legacyCode"], name: "idx_posts_legacy_code" }],
    };
    id = new AutoField({ primaryKey: true });
    title = new CharField({ maxLength: 100 });
    legacyCode = new CharField({ maxLength: 32, null: true });
  }
  Object.defineProperty(PostV1, "name", { value: "Post" });

  class PostV2 extends Model {
    static override meta: ModelMeta = {
      dbTable: "posts",
      indexes: [{ fields: ["slug"], name: "idx_posts_slug", unique: true }],
    };
    id = new AutoField({ primaryKey: true });
    title = new CharField({ maxLength: 250 });
    slug = new CharField({ maxLength: 200, null: true });
  }
  Object.defineProperty(PostV2, "name", { value: "Post" });

  const fromState = ProjectState.fromModels(new Map([["blog", [PostV1]]]));
  const toState = ProjectState.fromModels(new Map([["blog", [PostV2]]]));
  const comparator = new StateComparator({ detectRenames: false });
  const changes = comparator.compare(fromState, toState);

  const code = generateMigrationFile({
    appLabel: "blog",
    migrationName: "0002_update_post",
    dependencies: ["0001_initial"],
    changes,
    fromState,
    toState,
    createdAt: "2026-01-02T00:00:00.000Z",
  });

  assertStringIncludes(
    code,
    'override dependencies: MigrationDependency[] = ["0001_initial"];',
  );
  assertStringIncludes(
    code,
    'await schema.addField(Post, "slug", new CharField({ maxLength: 200, null: true }));',
  );
  assertStringIncludes(
    code,
    'await schema.alterField(Post, "title", new CharField({ maxLength: 250 }));',
  );
  assertStringIncludes(
    code,
    'await schema.createIndex(Post, ["slug"], { name: "idx_posts_slug", unique: true });',
  );
  assertStringIncludes(
    code,
    'await schema.dropIndex(Post, "idx_posts_legacy_code");',
  );
  assertStringIncludes(
    code,
    'await schema.deprecateField(Post, "legacyCode");',
  );

  // Verify safe DDL ordering: addField before createIndex, dropIndex before deprecateField
  assertEquals(
    code.indexOf("await schema.addField(") <
      code.indexOf("await schema.createIndex("),
    true,
  );
  assertEquals(
    code.indexOf("await schema.dropIndex(") <
      code.indexOf("await schema.deprecateField("),
    true,
  );

  // Verify unused field classes are NOT imported (only AutoField, CharField, Model)
  assertFalse(code.includes("IntegerField"));
  assertFalse(code.includes("OnDelete"));

  await assertDenoCheckPasses(code, "0002_update_post");
});

Deno.test("codegen: delete_model orders referencing models before referenced models", async () => {
  class Organization extends Model {
    static override meta: ModelMeta = { dbTable: "organizations" };
    id = new AutoField({ primaryKey: true });
    name = new CharField({ maxLength: 100 });
  }

  class Team extends Model {
    static override meta: ModelMeta = { dbTable: "teams" };
    id = new AutoField({ primaryKey: true });
    org = new ForeignKey<Organization>(Organization, {
      onDelete: OnDelete.CASCADE,
    });
  }

  class Member extends Model {
    static override meta: ModelMeta = { dbTable: "members" };
    id = new AutoField({ primaryKey: true });
    team = new ForeignKey<Team>(Team, { onDelete: OnDelete.CASCADE });
  }

  const fromState = ProjectState.fromModels(
    new Map<string, Array<new () => Model>>([
      ["org", [Organization, Team, Member]],
    ]),
  );
  const comparator = new StateComparator({ detectRenames: false });
  const changes = comparator.compare(fromState, ProjectState.empty());

  const ordered = orderChangesTopologically(
    changes,
    ProjectState.empty(),
    fromState,
  );
  const deleteOrder = ordered
    .filter((c) => c.type === "delete_model")
    .map((c) => c.modelName);
  assertEquals(deleteOrder, ["Member", "Team", "Organization"]);

  const code = generateMigrationFile({
    appLabel: "org",
    migrationName: "0002_remove_org_models",
    dependencies: ["0001_initial"],
    changes,
    fromState,
    toState: ProjectState.empty(),
  });

  const deprecateMember = code.indexOf("await schema.deprecateModel(Member);");
  const deprecateTeam = code.indexOf("await schema.deprecateModel(Team);");
  const deprecateOrg = code.indexOf(
    "await schema.deprecateModel(Organization);",
  );
  assertEquals(deprecateMember < deprecateTeam, true);
  assertEquals(deprecateTeam < deprecateOrg, true);

  await assertDenoCheckPasses(code, "0002_remove_org_models");
});

// ============================================================================
// Tests: --empty migration & non-serializable values
// ============================================================================

Deno.test("codegen: --empty produces clean skeleton with zero unused imports and passes deno check", async () => {
  const code = generateMigrationFile({
    appLabel: "blog",
    migrationName: "0003_manual_data",
    dependencies: ["0002_update_post"],
    changes: [],
    isEmpty: true,
    createdAt: "2026-01-03T00:00:00.000Z",
  });

  assertStringIncludes(
    code,
    "export default class Migration0003ManualData extends Migration",
  );
  assertStringIncludes(
    code,
    'override dependencies: MigrationDependency[] = ["0002_update_post"];',
  );
  assertStringIncludes(
    code,
    "async forwards(schema: MigrationSchemaEditor): Promise<void>",
  );
  // No unused @alexi/core/db imports in an empty migration
  assertFalse(code.includes('from "@alexi/core/db"'));
  assertFalse(code.includes("throw new Error"));

  await assertDenoCheckPasses(code, "0003_manual_data");
});

Deno.test("codegen: handles non-serializable function defaults gracefully with TODO comments and still passes deno check", async () => {
  class Token extends Model {
    static override meta: ModelMeta = { dbTable: "tokens" };
    id = new AutoField({ primaryKey: true });
    value = new UUIDField({ default: () => crypto.randomUUID(), unique: true });
    upload = new FileField({
      uploadTo: (_inst, filename) => `custom/${filename}`,
    });
  }

  const toState = ProjectState.fromModels(new Map([["auth", [Token]]]));
  const changes: Change[] = [
    {
      type: "create_model",
      appLabel: "auth",
      modelName: "Token",
      model: toState.getModel("auth.Token")!,
    },
  ];

  const code = generateMigrationFile({
    appLabel: "auth",
    migrationName: "0001_initial",
    changes,
    fromState: ProjectState.empty(),
    toState,
  });

  assertStringIncludes(code, "// TODO:");
  assertStringIncludes(code, '"default"');
  assertStringIncludes(code, '"uploadTo"');
  assertStringIncludes(code, "value = new UUIDField({ unique: true });");
  assertStringIncludes(code, "upload = new FileField();");

  await assertDenoCheckPasses(code, "0001_non_serializable");
});

Deno.test("codegen: add_field with ForeignKey automatically includes target snapshot model", async () => {
  class Category extends Model {
    static override meta: ModelMeta = { dbTable: "categories" };
    id = new AutoField({ primaryKey: true });
    name = new CharField({ maxLength: 100 });
  }

  class ProductV1 extends Model {
    static override meta: ModelMeta = { dbTable: "products" };
    id = new AutoField({ primaryKey: true });
    name = new CharField({ maxLength: 100 });
  }
  Object.defineProperty(ProductV1, "name", { value: "Product" });

  class ProductV2 extends Model {
    static override meta: ModelMeta = { dbTable: "products" };
    id = new AutoField({ primaryKey: true });
    name = new CharField({ maxLength: 100 });
    category = new ForeignKey<Category>(Category, {
      onDelete: OnDelete.SET_NULL,
      null: true,
    });
  }
  Object.defineProperty(ProductV2, "name", { value: "Product" });

  const fromState = ProjectState.fromModels(
    new Map<string, Array<new () => Model>>([
      ["shop", [Category, ProductV1]],
    ]),
  );
  const toState = ProjectState.fromModels(
    new Map<string, Array<new () => Model>>([
      ["shop", [Category, ProductV2]],
    ]),
  );
  const comparator = new StateComparator({ detectRenames: false });
  const changes = comparator.compare(fromState, toState);

  const code = generateMigrationFile({
    appLabel: "shop",
    migrationName: "0002_add_category",
    dependencies: ["0001_initial"],
    changes,
    fromState,
    toState,
  });

  // Target model Category must be emitted so ForeignKey<Category>(Category, ...) resolves
  assertStringIncludes(code, "class Category extends Model {");
  assertStringIncludes(code, "class Product extends Model {");
  assertStringIncludes(
    code,
    'await schema.addField(Product, "category", new ForeignKey<Category>(Category, { onDelete: OnDelete.SET_NULL, null: true }));',
  );

  await assertDenoCheckPasses(code, "0002_add_category");
});

// ============================================================================
// Tests: fix #542 — alter_unique_together & fail-loud rename_field/rename_model
// ============================================================================

Deno.test("codegen: alter_unique_together emits schema.alterUniqueTogether() in safe DDL order and passes deno check", async () => {
  class Author extends Model {
    static override meta: ModelMeta = { dbTable: "authors" };
    id = new AutoField({ primaryKey: true });
    name = new CharField({ maxLength: 100 });
  }

  class ArticleV1 extends Model {
    static override meta: ModelMeta = {
      dbTable: "articles",
      uniqueTogether: [["author", "legacyKey"]],
    };
    id = new AutoField({ primaryKey: true });
    author = new ForeignKey<Author>(Author, { onDelete: OnDelete.CASCADE });
    legacyKey = new CharField({ maxLength: 100 });
  }
  Object.defineProperty(ArticleV1, "name", { value: "Article" });

  class ArticleV2 extends Model {
    static override meta: ModelMeta = {
      dbTable: "articles",
      uniqueTogether: [["author", "slug"]],
    };
    id = new AutoField({ primaryKey: true });
    author = new ForeignKey<Author>(Author, { onDelete: OnDelete.CASCADE });
    slug = new CharField({ maxLength: 150 });
  }
  Object.defineProperty(ArticleV2, "name", { value: "Article" });

  const fromState = ProjectState.fromModels(
    new Map<string, Array<new () => Model>>([["blog", [Author, ArticleV1]]]),
  );
  const toState = ProjectState.fromModels(
    new Map<string, Array<new () => Model>>([["blog", [Author, ArticleV2]]]),
  );
  const comparator = new StateComparator({ detectRenames: false });
  const changes = comparator.compare(fromState, toState);

  const code = generateMigrationFile({
    appLabel: "blog",
    migrationName: "0002_update_unique_together",
    dependencies: ["0001_initial"],
    changes,
    fromState,
    toState,
    createdAt: "2026-01-04T00:00:00.000Z",
  });

  // Must emit real executable schema.alterUniqueTogether(), NOT a silent TODO
  assertFalse(code.includes("// TODO: Update uniqueTogether"));
  assertStringIncludes(
    code,
    'await schema.alterUniqueTogether(Article, [["author","slug"]], [["author","legacyKey"]]);',
  );

  // Safe DDL phase ordering: addField(slug) BEFORE alterUniqueTogether BEFORE deprecateField(legacyKey)
  const addIdx = code.indexOf('await schema.addField(Article, "slug"');
  const utIdx = code.indexOf("await schema.alterUniqueTogether(Article,");
  const depIdx = code.indexOf(
    'await schema.deprecateField(Article, "legacyKey"',
  );
  assertEquals(
    addIdx < utIdx,
    true,
    "addField must run before alterUniqueTogether",
  );
  assertEquals(
    utIdx < depIdx,
    true,
    "alterUniqueTogether must run before deprecateField",
  );

  await assertDenoCheckPasses(code, "0002_update_unique_together");
});

Deno.test("codegen: rename_field and rename_model emit explicit throw new Error instead of silent TODO no-ops", async () => {
  class Item extends Model {
    static override meta: ModelMeta = { dbTable: "items" };
    id = new AutoField({ primaryKey: true });
    label = new CharField({ maxLength: 100 });
    code = new CharField({ maxLength: 50 });
  }

  const toState = ProjectState.fromModels(new Map([["inv", [Item]]]));
  const changes: Change[] = [
    {
      type: "rename_field",
      appLabel: "inv",
      modelName: "Item",
      oldFieldName: "name",
      newFieldName: "label",
    },
    {
      type: "rename_model",
      appLabel: "inv",
      oldModelName: "OldThing",
      newModelName: "Item",
    },
  ];

  const code = generateMigrationFile({
    appLabel: "inv",
    migrationName: "0002_renames",
    dependencies: ["0001_initial"],
    changes,
    toState,
    createdAt: "2026-01-05T00:00:00.000Z",
  });

  // Must throw loudly so it can never silently succeed as applied
  assertStringIncludes(code, "throw new Error(");
  assertStringIncludes(code, "rename field Item.name -> label");
  assertStringIncludes(code, "rename model OldThing -> Item");

  // Even with multiple unimplemented operations, must pass strict deno check & deno lint (no unreachable code!)
  await assertDenoCheckPasses(code, "0002_renames");
});

Deno.test("codegen: alter_unique_together emits fieldColumns for removed ForeignKey and dbColumn fields", async () => {
  class Author extends Model {
    static override meta: ModelMeta = { dbTable: "authors" };
    id = new AutoField({ primaryKey: true });
    name = new CharField({ maxLength: 100 });
  }

  class ArticleV1 extends Model {
    static override meta: ModelMeta = {
      dbTable: "articles",
      uniqueTogether: [["oldAuthor", "legacyCode"]],
    };
    id = new AutoField({ primaryKey: true });
    oldAuthor = new ForeignKey<Author>(Author, { onDelete: OnDelete.CASCADE });
    legacyCode = new CharField({ maxLength: 50, dbColumn: "legacy_code_col" });
    slug = new CharField({ maxLength: 150 });
  }
  Object.defineProperty(ArticleV1, "name", { value: "Article" });

  class ArticleV2 extends Model {
    static override meta: ModelMeta = {
      dbTable: "articles",
      uniqueTogether: [["newAuthor", "slug"]],
    };
    id = new AutoField({ primaryKey: true });
    newAuthor = new ForeignKey<Author>(Author, { onDelete: OnDelete.CASCADE });
    slug = new CharField({ maxLength: 150 });
  }
  Object.defineProperty(ArticleV2, "name", { value: "Article" });

  const fromState = ProjectState.fromModels(
    new Map<string, Array<new () => Model>>([["blog", [Author, ArticleV1]]]),
  );
  const toState = ProjectState.fromModels(
    new Map<string, Array<new () => Model>>([["blog", [Author, ArticleV2]]]),
  );
  const comparator = new StateComparator({ detectRenames: false });
  const changes = comparator.compare(fromState, toState);

  const code = generateMigrationFile({
    appLabel: "blog",
    migrationName: "0002_replace_fk_in_unique_together",
    dependencies: ["0001_initial"],
    changes,
    fromState,
    toState,
    createdAt: "2026-01-06T00:00:00.000Z",
  });

  assertStringIncludes(
    code,
    'await schema.alterUniqueTogether(Article, [["newAuthor","slug"]], [["oldAuthor","legacyCode"]], { fieldColumns: {"oldAuthor":"oldAuthor_id","legacyCode":"legacy_code_col"} });',
  );

  await assertDenoCheckPasses(code, "0002_replace_fk_in_unique_together");
});

Deno.test("codegen: descending index direction change detects diff, drops before creating, and passes deno check", async () => {
  class EntryV1 extends Model {
    static override meta: ModelMeta = {
      dbTable: "entries",
      indexes: [
        { fields: ["created_at"] },
        { fields: ["account", "document_date"], name: "idx_entries_acct_date" },
      ],
    };
    id = new AutoField({ primaryKey: true });
    account = new CharField({ maxLength: 64 });
    created_at = new DateTimeField();
    document_date = new DateField();
  }
  Object.defineProperty(EntryV1, "name", { value: "Entry" });

  class EntryV2 extends Model {
    static override meta: ModelMeta = {
      dbTable: "entries",
      indexes: [
        { fields: ["-created_at"] },
        {
          fields: ["account", "-document_date"],
          name: "idx_entries_acct_date",
        },
      ],
    };
    id = new AutoField({ primaryKey: true });
    account = new CharField({ maxLength: 64 });
    created_at = new DateTimeField();
    document_date = new DateField();
  }
  Object.defineProperty(EntryV2, "name", { value: "Entry" });

  const fromState = ProjectState.fromModels(new Map([["ledger", [EntryV1]]]));
  const toState = ProjectState.fromModels(new Map([["ledger", [EntryV2]]]));
  const comparator = new StateComparator({ detectRenames: false });

  // Forward change: ASC -> DESC
  const changes = comparator.compare(fromState, toState);
  assertEquals(changes.length, 4);

  const code = generateMigrationFile({
    appLabel: "ledger",
    migrationName: "0002_desc_indexes",
    dependencies: ["0001_initial"],
    changes,
    fromState,
    toState,
    createdAt: "2026-01-07T00:00:00.000Z",
  });

  // Auto-named index updates from idx_entries_created_at -> idx_entries_created_at_desc
  assertStringIncludes(
    code,
    'await schema.dropIndex(Entry, "idx_entries_created_at");',
  );
  assertStringIncludes(
    code,
    'await schema.createIndex(Entry, ["-created_at"], { name: "idx_entries_created_at_desc" });',
  );
  // Same-name index replacement drops BEFORE re-creating
  const dropAcctPos = code.indexOf(
    'await schema.dropIndex(Entry, "idx_entries_acct_date");',
  );
  const createAcctPos = code.indexOf(
    'await schema.createIndex(Entry, ["account", "-document_date"], { name: "idx_entries_acct_date" });',
  );
  assertEquals(dropAcctPos !== -1 && createAcctPos !== -1, true);
  assertEquals(dropAcctPos < createAcctPos, true);

  // Reverse change: DESC -> ASC is also detected (never a no-op)
  const reverseChanges = comparator.compare(toState, fromState);
  assertEquals(reverseChanges.length, 4);

  // Identical descending state produces no diff
  assertEquals(comparator.compare(toState, toState).length, 0);

  // Column order change on mixed-direction index is detected
  class EntryReordered extends Model {
    static override meta: ModelMeta = {
      dbTable: "entries",
      indexes: [
        { fields: ["-created_at"] },
        {
          fields: ["-document_date", "account"],
          name: "idx_entries_acct_date",
        },
      ],
    };
    id = new AutoField({ primaryKey: true });
    account = new CharField({ maxLength: 64 });
    created_at = new DateTimeField();
    document_date = new DateField();
  }
  Object.defineProperty(EntryReordered, "name", { value: "Entry" });
  const reorderedState = ProjectState.fromModels(
    new Map([["ledger", [EntryReordered]]]),
  );
  assertEquals(comparator.compare(toState, reorderedState).length, 2);

  await assertDenoCheckPasses(code, "0002_desc_indexes");
});

Deno.test("codegen: create_model preserves descending index fields in static override meta", () => {
  class Event extends Model {
    static override meta: ModelMeta = {
      dbTable: "events",
      indexes: [{ fields: ["tenant", "-occurred_at"] }],
    };
    id = new AutoField({ primaryKey: true });
    tenant = new CharField({ maxLength: 64 });
    occurred_at = new DateTimeField();
  }

  const toState = ProjectState.fromModels(new Map([["audit", [Event]]]));
  const comparator = new StateComparator({ detectRenames: false });
  const changes = comparator.compare(ProjectState.empty(), toState);

  const code = generateMigrationFile({
    appLabel: "audit",
    migrationName: "0001_initial",
    dependencies: [],
    changes,
    fromState: ProjectState.empty(),
    toState,
    createdAt: "2026-01-07T00:00:00.000Z",
  });

  assertStringIncludes(code, 'fields: ["tenant", "-occurred_at"]');
});
