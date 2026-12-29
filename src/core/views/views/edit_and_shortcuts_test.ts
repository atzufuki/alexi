/**
 * Phase 4c unit tests:
 * - Shortcuts: Http404, getObjectOr404(), getListOr404(), Application handler404
 * - ListView DB-level pagination (proving full table is NOT loaded into memory)
 * - Editing CBVs: FormView, CreateView, UpdateView, DeleteView
 */

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";

import { Application } from "../../application.ts";
import { path } from "../../urls/mod.ts";
import { Http404 } from "../../exceptions/mod.ts";
import { getListOr404, getObjectOr404 } from "../../http/mod.ts";
import { MultipleObjectsReturned } from "../../db/models/manager.ts";
import {
  AutoField,
  CharField as ModelCharField,
  IntegerField as ModelIntegerField,
  Manager,
  Model,
  type QuerySet,
  registerBackend,
  reset,
} from "../../db/mod.ts";
import { DenoKVBackend } from "../../db/backends/denokv/mod.ts";
import { CharField, EmailField, Form } from "../../forms/mod.ts";
import { MemoryTemplateLoader } from "../engine/mod.ts";
import {
  CreateView,
  DeleteView,
  DetailView,
  FormView,
  ListView,
  UpdateView,
} from "./mod.ts";

// =============================================================================
// Test Model
// =============================================================================

class TaskModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new ModelCharField({ maxLength: 100 });
  category = new ModelCharField({ maxLength: 50, default: "general" });
  priority = new ModelIntegerField({ default: 1 });

  static objects = new Manager(TaskModel);
  static override meta = { dbTable: "phase4c_tasks" };
}

function makeFormPost(url: string, fields: Record<string, string>): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

// =============================================================================
// 1. getObjectOr404 / getListOr404 / Http404 + Application integration
// =============================================================================

Deno.test("getObjectOr404 & getListOr404: work with Model, Manager, and QuerySet", async () => {
  const backend = new DenoKVBackend({
    name: "p4c_shortcuts",
    path: ":memory:",
  });
  await backend.connect();
  registerBackend("default", backend);

  try {
    const t1 = await TaskModel.objects.create({
      title: "Alpha",
      category: "work",
      priority: 1,
    });
    await TaskModel.objects.create({
      title: "Beta",
      category: "work",
      priority: 2,
    });

    // Model class
    const foundByModel = await getObjectOr404(TaskModel, {
      id: t1.id.get()!,
    });
    assertEquals(foundByModel.title.get(), "Alpha");

    // QuerySet
    const foundByQs = await getObjectOr404(
      TaskModel.objects.filter({ category: "work" }),
      { priority: 2 },
    );
    assertEquals(foundByQs.title.get(), "Beta");

    // 0 matches -> Http404
    await assertRejects(
      () => getObjectOr404(TaskModel, { id: 99999 }),
      Http404,
    );

    // >1 matches -> MultipleObjectsReturned
    await assertRejects(
      () => getObjectOr404(TaskModel, { category: "work" }),
      MultipleObjectsReturned,
    );

    // getListOr404 returns non-empty array or throws Http404
    const workTasks = await getListOr404(TaskModel, { category: "work" });
    assertEquals(workTasks.length, 2);

    const qsTasks = await getListOr404(
      TaskModel.objects.filter({ priority__gte: 2 }),
    );
    assertEquals(qsTasks.length, 1);

    await assertRejects(
      () => getListOr404(TaskModel, { category: "nonexistent" }),
      Http404,
    );
  } finally {
    await reset();
    await backend.disconnect();
  }
});

Deno.test("DetailView + Http404: integrates with Application handler404", async () => {
  const backend = new DenoKVBackend({
    name: "p4c_detail_app",
    path: ":memory:",
  });
  await backend.connect();
  registerBackend("default", backend);

  try {
    const loader = new MemoryTemplateLoader();
    loader.register("tasks/detail.html", "<h1>{{ object.title }}</h1>");

    class TaskDetailView extends DetailView<TaskModel> {
      override model = TaskModel;
      override templateName = "tasks/detail.html";
      override templateLoader = loader;
    }

    let custom404Called = false;
    const app = new Application({
      urls: [path("tasks/<int:id>/", TaskDetailView.asView())],
      handler404: (_req, exc) => {
        custom404Called = true;
        return new Response(
          `Custom 404: ${exc instanceof Error ? exc.message : ""}`,
          { status: 404 },
        );
      },
    });

    const res = await app.handler(new Request("http://localhost/tasks/404/"));
    assertEquals(res.status, 404);
    assertEquals(custom404Called, true);
    assertStringIncludes(await res.text(), "Custom 404:");
  } finally {
    await reset();
    await backend.disconnect();
  }
});

// =============================================================================
// 2. ListView DB-level pagination (no full-table memory scan)
// =============================================================================

Deno.test("ListView: performs DB-level pagination via count() + offset().limit().fetch()", async () => {
  const backend = new DenoKVBackend({ name: "p4c_db_page", path: ":memory:" });
  await backend.connect();
  registerBackend("default", backend);

  try {
    for (let i = 1; i <= 10; i++) {
      await TaskModel.objects.create({
        title: `Task ${String(i).padStart(2, "0")}`,
        priority: i,
      });
    }

    // Instrument backend.execute / backend.count to prove DB-level pagination
    let countQueries = 0;
    const executedSlices: Array<
      { limit: number | null; offset: number | null }
    > = [];
    const origCount = backend.count.bind(backend);
    const origExecute = backend.execute.bind(backend);

    backend.count = (state) => {
      countQueries++;
      return origCount(state);
    };
    backend.execute = (state) => {
      executedSlices.push({ limit: state.limit, offset: state.offset });
      return origExecute(state);
    };

    const loader = new MemoryTemplateLoader();
    loader.register(
      "tasks/list.html",
      "count={{ page_obj.count }}|page={{ page_obj.number }}/{{ paginator.numPages }}|items={% for t in object_list %}{{ t.title }},{% endfor %}",
    );

    class TaskListView extends ListView<TaskModel> {
      override model = TaskModel;
      override templateName = "tasks/list.html";
      override templateLoader = loader;
      override paginateBy = 3;

      override getQueryset(): QuerySet<TaskModel> {
        return TaskModel.objects.all().orderBy("priority");
      }
    }

    const handler = TaskListView.asView();

    // Fetch page 2 (items 4, 5, 6) -> offset 3, limit 3
    const res = await handler(
      new Request("http://localhost/tasks/?page=2"),
      {},
    );
    assertEquals(res.status, 200);
    const html = await res.text();
    assertEquals(
      html,
      "count=10|page=2/4|items=Task 04,Task 05,Task 06,",
    );

    // Verified DB-level COUNT + OFFSET/LIMIT (never fetched the full 10-row table!)
    assertEquals(countQueries, 1);
    assertEquals(executedSlices, [{ limit: 3, offset: 3 }]);

    // Fetch ?page=last -> page 4 (only 1 item: Task 10), offset 9, limit 3
    const lastRes = await handler(
      new Request("http://localhost/tasks/?page=last"),
      {},
    );
    assertEquals(
      await lastRes.text(),
      "count=10|page=4/4|items=Task 10,",
    );
    assertEquals(executedSlices[1], { limit: 3, offset: 9 });
  } finally {
    await reset();
    await backend.disconnect();
  }
});

Deno.test("ListView: allowEmpty=false raises Http404 when queryset is empty", async () => {
  const backend = new DenoKVBackend({ name: "p4c_empty", path: ":memory:" });
  await backend.connect();
  registerBackend("default", backend);

  try {
    const loader = new MemoryTemplateLoader();
    loader.register("tasks/list.html", "empty");

    class StrictListView extends ListView<TaskModel> {
      override model = TaskModel;
      override templateName = "tasks/list.html";
      override templateLoader = loader;
      override allowEmpty = false;
      override paginateBy = 5;
    }

    await assertRejects(
      () => StrictListView.asView()(new Request("http://localhost/"), {}),
      Http404,
    );
  } finally {
    await reset();
    await backend.disconnect();
  }
});

// =============================================================================
// 3. Editing CBVs: FormView, CreateView, UpdateView, DeleteView
// =============================================================================

Deno.test("FormView: GET renders form, invalid POST re-renders errors, valid POST calls formValid & redirects", async () => {
  class FeedbackForm extends Form {
    sender = new EmailField();
    message = new CharField({ minLength: 5 });
  }

  const loader = new MemoryTemplateLoader();
  loader.register("feedback.html", "<form method='post'>{{ form.asP }}</form>");

  let submittedData: Record<string, unknown> | null = null;

  class FeedbackView extends FormView<FeedbackForm> {
    override templateName = "feedback.html";
    override templateLoader = loader;
    override formClass = FeedbackForm;
    override successUrl = "/thanks/";

    override formValid(form: FeedbackForm): Promise<Response> | Response {
      submittedData = { ...form.cleanedData };
      return super.formValid(form);
    }
  }

  const handler = FeedbackView.asView();

  // GET renders empty form
  const getRes = await handler(new Request("http://localhost/feedback/"), {});
  assertEquals(getRes.status, 200);
  const getHtml = await getRes.text();
  assertStringIncludes(getHtml, 'name="sender"');
  assertStringIncludes(getHtml, 'name="message"');

  // Invalid POST re-renders form with errorlist
  const badRes = await handler(
    makeFormPost("http://localhost/feedback/", {
      sender: "bad-email",
      message: "hi",
    }),
    {},
  );
  assertEquals(badRes.status, 200);
  const badHtml = await badRes.text();
  assertStringIncludes(badHtml, '<ul class="errorlist">');
  assertEquals(submittedData, null);

  // Valid POST invokes formValid and redirects 302 to /thanks/
  const okRes = await handler(
    makeFormPost("http://localhost/feedback/", {
      sender: "user@example.com",
      message: "Great framework!",
    }),
    {},
  );
  assertEquals(okRes.status, 302);
  assertEquals(okRes.headers.get("Location"), "/thanks/");
  assertEquals(submittedData, {
    sender: "user@example.com",
    message: "Great framework!",
  });
});

Deno.test("CreateView, UpdateView, DeleteView: full CRUD lifecycle with ORM & Http404", async () => {
  const backend = new DenoKVBackend({ name: "p4c_crud_cbv", path: ":memory:" });
  await backend.connect();
  registerBackend("default", backend);

  try {
    const loader = new MemoryTemplateLoader();
    loader.register(
      "tasks/form.html",
      "<h1>{% if object %}Edit {{ object.title }}{% else %}New{% endif %}</h1>{{ form.asDiv }}",
    );
    loader.register(
      "tasks/confirm_delete.html",
      "<p>Delete {{ object.title }}?</p>",
    );

    class TaskCreateView extends CreateView<TaskModel> {
      override model = TaskModel;
      override fields = ["title", "category", "priority"];
      override templateName = "tasks/form.html";
      override templateLoader = loader;
      override successUrl = "/tasks/{id}/";
    }

    class TaskUpdateView extends UpdateView<TaskModel> {
      override model = TaskModel;
      override fields = ["title", "category", "priority"];
      override templateName = "tasks/form.html";
      override templateLoader = loader;
      override successUrl = "/tasks/{id}/";
    }

    class TaskDeleteView extends DeleteView<TaskModel> {
      override model = TaskModel;
      override templateName = "tasks/confirm_delete.html";
      override templateLoader = loader;
      override successUrl = "/tasks/";
    }

    // --- CreateView ---
    const createHandler = TaskCreateView.asView();

    const createGet = await createHandler(
      new Request("http://localhost/tasks/new/"),
      {},
    );
    assertEquals(createGet.status, 200);
    assertStringIncludes(await createGet.text(), "<h1>New</h1>");

    // Invalid CreateView POST (missing required title)
    const createBad = await createHandler(
      makeFormPost("http://localhost/tasks/new/", {
        title: "",
        category: "ops",
        priority: "not-a-number",
      }),
      {},
    );
    assertEquals(createBad.status, 200);
    assertStringIncludes(await createBad.text(), "errorlist");
    assertEquals(await TaskModel.objects.count(), 0);

    // Valid CreateView POST creates record and interpolates {id} in redirect
    const createOk = await createHandler(
      makeFormPost("http://localhost/tasks/new/", {
        title: "Ship Phase 4c",
        category: "core",
        priority: "5",
      }),
      {},
    );
    assertEquals(createOk.status, 302);
    const created = (await TaskModel.objects.all().first())!;
    assertEquals(created.title.get(), "Ship Phase 4c");
    assertEquals(created.priority.get(), 5);
    assertEquals(
      createOk.headers.get("Location"),
      `/tasks/${created.id.get()}/`,
    );

    // --- UpdateView ---
    const updateHandler = TaskUpdateView.asView();
    const idStr = String(created.id.get());

    const updateGet = await updateHandler(
      new Request(`http://localhost/tasks/${idStr}/edit/`),
      { id: idStr },
    );
    assertEquals(updateGet.status, 200);
    const updateGetHtml = await updateGet.text();
    assertStringIncludes(updateGetHtml, "<h1>Edit Ship Phase 4c</h1>");
    assertStringIncludes(updateGetHtml, 'value="Ship Phase 4c"');

    const updatePost = await updateHandler(
      makeFormPost(`http://localhost/tasks/${idStr}/edit/`, {
        title: "Shipped Phase 4c",
        category: "core",
        priority: "10",
      }),
      { id: idStr },
    );
    assertEquals(updatePost.status, 302);
    assertEquals(updatePost.headers.get("Location"), `/tasks/${idStr}/`);

    const reloaded = await TaskModel.objects.get({ id: created.id.get()! });
    assertEquals(reloaded.title.get(), "Shipped Phase 4c");
    assertEquals(reloaded.priority.get(), 10);

    // Missing object throws Http404
    await assertRejects(
      () =>
        updateHandler(new Request("http://localhost/tasks/999/edit/"), {
          id: "999",
        }),
      Http404,
    );

    // --- DeleteView ---
    const deleteHandler = TaskDeleteView.asView();

    const delGet = await deleteHandler(
      new Request(`http://localhost/tasks/${idStr}/delete/`),
      { id: idStr },
    );
    assertEquals(delGet.status, 200);
    assertEquals(await delGet.text(), "<p>Delete Shipped Phase 4c?</p>");

    const delPost = await deleteHandler(
      new Request(`http://localhost/tasks/${idStr}/delete/`, {
        method: "POST",
      }),
      { id: idStr },
    );
    assertEquals(delPost.status, 302);
    assertEquals(delPost.headers.get("Location"), "/tasks/");
    assertEquals(await TaskModel.objects.count(), 0);

    // Deleting missing object throws Http404
    await assertRejects(
      () =>
        deleteHandler(
          new Request(`http://localhost/tasks/${idStr}/delete/`, {
            method: "DELETE",
          }),
          { id: idStr },
        ),
      Http404,
    );
  } finally {
    await reset();
    await backend.disconnect();
  }
});
