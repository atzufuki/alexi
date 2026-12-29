/**
 * Phase 4c unit tests for `@alexi/core/forms`:
 * Widgets, FormFields, BoundField, Form validation & HTML rendering,
 * ModelForm create/update/validation/save, modelFormFactory, and DTL rendering.
 */

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";

import {
  BooleanField,
  CharField,
  ChoiceField,
  DateField,
  DecimalField,
  EmailField,
  FloatField,
  Form,
  HiddenInput,
  IntegerField,
  JSONField,
  ModelForm,
  modelFormFactory,
  MultipleChoiceField,
  PasswordInput,
  RadioSelect,
  SlugField,
  Textarea,
  URLField,
  UUIDField,
} from "./mod.ts";
import { ValidationError } from "../exceptions/mod.ts";
import {
  AutoField,
  BooleanField as ModelBooleanField,
  CharField as ModelCharField,
  IntegerField as ModelIntegerField,
  Manager,
  Model,
  registerBackend,
  reset,
  TextField as ModelTextField,
} from "../db/mod.ts";
import { DenoKVBackend } from "../db/backends/denokv/mod.ts";
import { MemoryTemplateLoader, render } from "../views/mod.ts";

// =============================================================================
// 1. Standalone Form: validation, coercion, custom clean, prefix, FormData
// =============================================================================

class ContactForm extends Form {
  name = new CharField({ maxLength: 50, minLength: 2, helpText: "Full name" });
  email = new EmailField();
  age = new IntegerField({ minValue: 13, maxValue: 120, required: false });
  website = new URLField({ required: false });
  slug = new SlugField({ required: false });
  subscribe = new BooleanField({ required: false });
  role = new ChoiceField({
    choices: [
      ["dev", "Developer"],
      ["ops", "Operations"],
    ],
    initial: "dev",
  });
  bio = new CharField({ widget: new Textarea(), required: false });
  secret = new CharField({ widget: new PasswordInput(), required: false });
  token = new CharField({ widget: new HiddenInput(), required: false });
}

Deno.test("Form: unbound form isValid() returns false and renders initial values", async () => {
  const form = new ContactForm({ initial: { name: "Ada" } });
  assertEquals(form.isBound, false);
  assertEquals(await form.isValid(), false);
  assertEquals(form.errors, {});

  const html = form.asP().toString();
  assertStringIncludes(html, 'name="name"');
  assertStringIncludes(html, 'value="Ada"');
  assertStringIncludes(html, 'type="email"');
  assertStringIncludes(html, "<textarea");
  assertStringIncludes(html, '<option value="dev" selected>Developer</option>');
});

Deno.test("Form: validates valid submission, coerces types, and populates cleanedData", async () => {
  const params = new URLSearchParams({
    name: "  Ada Lovelace  ",
    email: "ada@example.com",
    age: "36",
    website: "https://alexi.dev",
    slug: "ada-lovelace",
    subscribe: "on",
    role: "dev",
    bio: "First programmer",
  });

  const form = new ContactForm({ data: params });
  assertEquals(form.isBound, true);
  assertEquals(await form.isValid(), true);
  assertEquals(form.errors, {});
  assertEquals(form.cleanedData.name, "Ada Lovelace");
  assertEquals(form.cleanedData.email, "ada@example.com");
  assertEquals(form.cleanedData.age, 36);
  assertEquals(form.cleanedData.website, "https://alexi.dev");
  assertEquals(form.cleanedData.slug, "ada-lovelace");
  assertEquals(form.cleanedData.subscribe, true);
  assertEquals(form.cleanedData.role, "dev");
});

Deno.test("Form: reports field-level validation errors on invalid input", async () => {
  const form = new ContactForm({
    data: {
      name: "A", // too short (minLength 2)
      email: "not-an-email",
      age: "5", // below minValue 13
      website: "ftp://bad.example.com",
      slug: "bad slug!",
      role: "invalid-choice",
    },
  });

  assertEquals(await form.isValid(), false);
  assertEquals(form.errors.name.length > 0, true);
  assertEquals(form.errors.email.length > 0, true);
  assertEquals(form.errors.age.length > 0, true);
  assertEquals(form.errors.website.length > 0, true);
  assertEquals(form.errors.slug.length > 0, true);
  assertEquals(form.errors.role.length > 0, true);
});

Deno.test("Form: custom per-field clean<Field>() and cross-field clean()", async () => {
  class SignupForm extends Form {
    username = new CharField({ maxLength: 30 });
    password = new CharField({ widget: new PasswordInput() });
    confirmPassword = new CharField({ widget: new PasswordInput() });

    cleanUsername(): string {
      const val = String(this.cleanedData.username ?? "");
      if (val.toLowerCase() === "admin") {
        throw new ValidationError("Username 'admin' is reserved.");
      }
      return val.toLowerCase();
    }

    override clean(): Record<string, unknown> {
      if (this.cleanedData.password !== this.cleanedData.confirmPassword) {
        throw new ValidationError("Passwords do not match.");
      }
      return this.cleanedData;
    }
  }

  const bad = new SignupForm({
    data: { username: "Admin", password: "abc", confirmPassword: "xyz" },
  });
  assertEquals(await bad.isValid(), false);
  assertEquals(bad.errors.username, ["Username 'admin' is reserved."]);
  assertEquals(bad.nonFieldErrors(), ["Passwords do not match."]);

  // PasswordInput does NOT echo submitted password back on re-render
  const rendered = bad.asDiv().toString();
  assertEquals(rendered.includes('value="abc"'), false);
  assertStringIncludes(rendered, "Passwords do not match.");

  const ok = new SignupForm({
    data: { username: "Alice", password: "secret", confirmPassword: "secret" },
  });
  assertEquals(await ok.isValid(), true);
  assertEquals(ok.cleanedData.username, "alice");
});

Deno.test("Form: FormData, prefix, changedData, specialized fields & widgets", async () => {
  class RichForm extends Form {
    price = new DecimalField({ maxDigits: 6, decimalPlaces: 2 });
    ratio = new FloatField({ minValue: 0, maxValue: 1 });
    tags = new MultipleChoiceField({
      choices: [
        ["ts", "TypeScript"],
        ["deno", "Deno"],
        ["web", "Web"],
      ],
    });
    color = new ChoiceField({
      choices: [
        ["r", "Red"],
        ["b", "Blue"],
      ],
      widget: new RadioSelect(),
    });
    publishedOn = new DateField();
    meta = new JSONField();
    refId = new UUIDField();
  }

  const fd = new FormData();
  fd.append("p-price", "19.95");
  fd.append("p-ratio", "0.75");
  fd.append("p-tags", "ts");
  fd.append("p-tags", "deno");
  fd.append("p-color", "b");
  fd.append("p-publishedOn", "2026-05-09");
  fd.append("p-meta", '{"featured":true}');
  fd.append("p-refId", "550e8400-e29b-41d4-a716-446655440000");

  const form = new RichForm({
    data: fd,
    prefix: "p",
    initial: { price: "10.00" },
  });

  assertEquals(await form.isValid(), true);
  assertEquals(form.cleanedData.price, "19.95");
  assertEquals(form.cleanedData.ratio, 0.75);
  assertEquals(form.cleanedData.tags, ["ts", "deno"]);
  assertEquals(form.cleanedData.color, "b");
  assertEquals(
    (form.cleanedData.publishedOn as Date).toISOString().slice(0, 10),
    "2026-05-09",
  );
  assertEquals(form.cleanedData.meta, { featured: true });
  assertEquals(form.hasChanged(), true);
  assertEquals(form.changedData.includes("price"), true);

  // Prefix appears in rendered HTML names & IDs
  const html = form.asTable().toString();
  assertStringIncludes(html, 'name="p-price"');
  assertStringIncludes(html, 'id="id_p-price"');
  assertStringIncludes(html, 'type="radio"');
});

Deno.test("Form: HTML rendering (asDiv, asP, asTable, asUl), XSS escaping, and DTL integration", async () => {
  class MiniForm extends Form {
    title = new CharField({ maxLength: 100 });
  }

  const form = new MiniForm({
    data: { title: `"><script>alert(1)</script>` },
  });
  assertEquals(await form.isValid(), true);

  // Escapes malicious value in HTML attributes
  const asDiv = form.asDiv().toString();
  assertEquals(asDiv.includes("<script>"), false);
  assertStringIncludes(asDiv, "&lt;script&gt;");

  assertStringIncludes(form.asP().toString(), "<p><label");
  assertStringIncludes(form.asTable().toString(), "<tr><th>");
  assertStringIncludes(form.asUl().toString(), "<li><label");

  // Renders directly in DTL templates (`{{ form }}`, `{{ form.asP }}`, `{% for field in form %}`)
  const loader = new MemoryTemplateLoader();
  loader.register(
    "form.html",
    "<form>{{ form.asP }}</form>|<section>{% for field in form %}{{ field.labelTag }}{{ field }}{% endfor %}</section>",
  );
  const rendered = await render("form.html", { form }, loader);
  assertStringIncludes(
    rendered,
    '<form><p><label for="id_title">Title:</label>',
  );
  assertEquals(rendered.includes("<script>"), false);
  assertStringIncludes(rendered, "<section><label");
});

// =============================================================================
// 2. ModelForm & modelFormFactory
// =============================================================================

class ArticleModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new ModelCharField({ maxLength: 100, unique: true });
  body = new ModelTextField({ blank: true, default: "" });
  views = new ModelIntegerField({ default: 0 });
  published = new ModelBooleanField({ default: false });

  static objects = new Manager(ArticleModel);
  static override meta = { dbTable: "form_test_articles" };

  override clean(): void {
    if (this.published.get() === true && !this.body.get()) {
      throw new ValidationError({
        body: "Published articles must have a body.",
      });
    }
  }
}

class ArticleForm extends ModelForm<ArticleModel> {
  static override meta = {
    model: ArticleModel,
    fields: ["title", "body", "views", "published"],
  };
}

Deno.test("ModelForm: creates, validates (including model.clean() & unique), updates, and saves", async () => {
  const backend = new DenoKVBackend({ name: "forms_model", path: ":memory:" });
  await backend.connect();
  registerBackend("default", backend);

  try {
    // 1. Model.clean() error propagates to form.errors
    const invalidDraft = new ArticleForm({
      data: { title: "Empty Pub", body: "", views: "0", published: "on" },
    });
    assertEquals(await invalidDraft.isValid(), false);
    assertEquals(invalidDraft.errors.body, [
      "Published articles must have a body.",
    ]);
    await assertRejects(() => invalidDraft.save(), Error);

    // 2. Valid creation persists to DB
    const createForm = new ArticleForm({
      data: {
        title: "Alexi v2 Forms",
        body: "Clean Django parity.",
        views: "42",
        published: "on",
      },
    });
    assertEquals(await createForm.isValid(), true);
    const created = await createForm.save();
    assertEquals(created.title.get(), "Alexi v2 Forms");
    assertEquals(created.views.get(), 42);
    assertEquals(created.published.get(), true);
    assertEquals(created.pk !== null, true);

    // 3. Unique constraint violation surfaces as form error
    const dupForm = new ArticleForm({
      data: {
        title: "Alexi v2 Forms",
        body: "Duplicate title",
        views: "1",
        published: "",
      },
    });
    assertEquals(await dupForm.isValid(), false);
    assertEquals(dupForm.errors.title.length > 0, true);

    // 4. Updating an existing instance pre-populates initial & allows keeping its own unique title
    const unboundEdit = new ArticleForm({ instance: created });
    assertEquals(unboundEdit.initial.title, "Alexi v2 Forms");
    assertStringIncludes(
      unboundEdit.asP().toString(),
      'value="Alexi v2 Forms"',
    );

    const updateForm = new ArticleForm({
      instance: created,
      data: {
        title: "Alexi v2 Forms",
        body: "Updated body!",
        views: "100",
        published: "on",
      },
    });
    assertEquals(await updateForm.isValid(), true);
    const updated = await updateForm.save();
    assertEquals(updated.pk, created.pk);
    assertEquals(updated.body.get(), "Updated body!");
    assertEquals(updated.views.get(), 100);

    const fromDb = await ArticleModel.objects.get({ id: created.id.get()! });
    assertEquals(fromDb.body.get(), "Updated body!");

    // 5. save({ commit: false }) returns unsaved instance
    const uncommittedForm = new ArticleForm({
      data: { title: "Uncommitted", body: "Not saved yet", views: "0" },
    });
    assertEquals(await uncommittedForm.isValid(), true);
    const unsaved = await uncommittedForm.save({ commit: false });
    assertEquals(unsaved.title.get(), "Uncommitted");
    assertEquals(
      await ArticleModel.objects.filter({ title: "Uncommitted" }).count(),
      0,
    );

    // 6. modelFormFactory
    const QuickForm = modelFormFactory(ArticleModel, {
      fields: ["title", "views"],
    });
    const qf = new QuickForm({ data: { title: "Factory Post", views: "7" } });
    assertEquals(Object.keys(qf.fields), ["title", "views"]);
    assertEquals(await qf.isValid(), true);
    const factorySaved = await qf.save();
    assertEquals(factorySaved.title.get(), "Factory Post");
  } finally {
    await reset();
    await backend.disconnect();
  }
});
