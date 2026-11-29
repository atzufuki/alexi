/**
 * ModelViewSet Tests
 *
 * Tests for `ModelViewSet.getQueryset(context)` — verifying that the context
 * is correctly passed to overrides so that user-scoped filtering works.
 * Also tests `parseRequestData()` for JSON and multipart/form-data requests.
 *
 * @module @alexi/restframework/viewsets/model_viewset_test
 */

import { assertEquals, assertInstanceOf } from "jsr:@std/assert@1";
import { setup } from "@alexi/core";
import {
  AutoField,
  CharField,
  IntegerField,
  Manager,
  Model,
  reset,
} from "@alexi/core/db";
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";
import { DefaultRouter } from "../routers/default_router.ts";
import { Serializer } from "../serializers/serializer.ts";
import type { SerializerClass } from "./model_viewset.ts";
import type { ViewSetContext } from "./viewset.ts";
import {
  GenericViewSet,
  ModelViewSet,
  parseRequestData,
  ReadOnlyModelViewSet,
} from "./model_viewset.ts";

// =============================================================================
// Test model
// =============================================================================

class NoteModel extends Model {
  id = new AutoField({ primaryKey: true });
  body = new CharField({ maxLength: 500 });
  authorId = new IntegerField({ default: 0 });

  static objects = new Manager(NoteModel);
  static override meta = {
    dbTable: "mvs_notes",
    ordering: ["id"],
  };
}

// Minimal stub serializer — satisfies the abstract `serializer_class` requirement
// without needing a full ModelSerializer configuration.
class NoteSerializer extends Serializer {}

// =============================================================================
// Helpers
// =============================================================================

async function makeBackend() {
  const backend = new DenoKVBackend({ name: "mvs_test", path: ":memory:" });
  await backend.connect();
  await setup({ DATABASES: { default: backend } });
  return backend;
}

async function teardown(backend: DenoKVBackend) {
  await reset();
  await backend.disconnect();
}

function makeContext(userId?: number): ViewSetContext {
  return {
    request: new Request("http://localhost/api/notes/"),
    params: {},
    action: "list",
    user: userId !== undefined
      ? { id: userId, email: `user${userId}@example.com`, isAdmin: false }
      : undefined,
  };
}

// =============================================================================
// Tests
// =============================================================================

Deno.test({
  name: "ModelViewSet.getQueryset: returns all records by default",
  async fn() {
    const backend = await makeBackend();
    try {
      await NoteModel.objects.create({ body: "Hello", authorId: 1 });
      await NoteModel.objects.create({ body: "World", authorId: 2 });

      class NoteViewSet extends ModelViewSet {
        override model = NoteModel as never;
        override serializer_class: SerializerClass = NoteSerializer;
      }

      const viewset = new NoteViewSet();
      const qs = await viewset.getQueryset(makeContext());
      const records = (await qs.fetch()).array();

      assertEquals(records.length, 2);
    } finally {
      await teardown(backend);
    }
  },
});

Deno.test({
  name:
    "ModelViewSet.getQueryset: override with context enables user-scoped filtering",
  async fn() {
    const backend = await makeBackend();
    try {
      await NoteModel.objects.create({ body: "User 1 note", authorId: 1 });
      await NoteModel.objects.create({ body: "User 2 note", authorId: 2 });
      await NoteModel.objects.create({
        body: "Another user 1 note",
        authorId: 1,
      });

      class UserScopedNoteViewSet extends ModelViewSet {
        override model = NoteModel as never;
        override serializer_class: SerializerClass = NoteSerializer;

        /** Filter notes to those belonging to the authenticated user. */
        override async getQueryset(context: ViewSetContext) {
          if (!context.user) {
            // Return empty queryset for unauthenticated requests
            return NoteModel.objects.filter({ authorId: -1 });
          }
          return NoteModel.objects.filter({
            authorId: context.user.id as number,
          });
        }
      }

      const viewset = new UserScopedNoteViewSet();

      // User 1 sees only their own notes
      const user1Qs = await viewset.getQueryset(makeContext(1));
      const user1Notes = (await user1Qs.fetch()).array();
      assertEquals(user1Notes.length, 2);
      for (const note of user1Notes) {
        assertEquals(note.authorId.get(), 1);
      }

      // User 2 sees only their own note
      const user2Qs = await viewset.getQueryset(makeContext(2));
      const user2Notes = (await user2Qs.fetch()).array();
      assertEquals(user2Notes.length, 1);
      assertEquals(user2Notes[0].body.get(), "User 2 note");

      // Unauthenticated returns empty queryset
      const anonQs = await viewset.getQueryset(makeContext());
      const anonNotes = (await anonQs.fetch()).array();
      assertEquals(anonNotes.length, 0);
    } finally {
      await teardown(backend);
    }
  },
});

Deno.test({
  name: "ModelViewSet.getQueryset: context.user is available in list() handler",
  async fn() {
    const backend = await makeBackend();
    try {
      await NoteModel.objects.create({ body: "Note A", authorId: 42 });
      await NoteModel.objects.create({ body: "Note B", authorId: 99 });

      class FilteredNoteViewSet extends ModelViewSet {
        override model = NoteModel as never;
        override serializer_class: SerializerClass = NoteSerializer;

        override async getQueryset(context: ViewSetContext) {
          const userId = context.user?.id as number | undefined;
          if (userId === undefined) {
            return NoteModel.objects.all();
          }
          return NoteModel.objects.filter({ authorId: userId });
        }
      }

      // Simulate list() calling getQueryset() with context
      const viewset = new FilteredNoteViewSet();
      const context = makeContext(42);
      const qs = await viewset.getQueryset(context);
      const items = (await qs.fetch()).array();

      assertEquals(items.length, 1);
      assertEquals(items[0].body.get(), "Note A");
    } finally {
      await teardown(backend);
    }
  },
});

// =============================================================================
// parseRequestData tests
// =============================================================================

Deno.test({
  name: "parseRequestData: parses application/json body",
  async fn() {
    const request = new Request("http://localhost/api/notes/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Hello", authorId: 1 }),
    });

    const data = await parseRequestData(request);
    assertEquals(data, { body: "Hello", authorId: 1 });
  },
});

Deno.test({
  name: "parseRequestData: parses multipart/form-data body with string fields",
  async fn() {
    const formData = new FormData();
    formData.append("body", "Hello multipart");
    formData.append("authorId", "42");

    const request = new Request("http://localhost/api/notes/", {
      method: "POST",
      body: formData,
    });

    const data = await parseRequestData(request);
    assertEquals(data["body"], "Hello multipart");
    assertEquals(data["authorId"], "42");
  },
});

Deno.test({
  name: "parseRequestData: keeps File objects from multipart/form-data",
  async fn() {
    const formData = new FormData();
    formData.append("title", "My upload");
    const file = new File(["hello world"], "test.txt", {
      type: "text/plain",
    });
    formData.append("attachment", file);

    const request = new Request("http://localhost/api/upload/", {
      method: "POST",
      body: formData,
    });

    const data = await parseRequestData(request);
    assertEquals(data["title"], "My upload");
    assertInstanceOf(data["attachment"], File);
    const attachment = data["attachment"] as File;
    assertEquals(attachment.name, "test.txt");
  },
});

Deno.test({
  name: "parseRequestData: falls back to JSON when no content-type header",
  async fn() {
    const request = new Request("http://localhost/api/notes/", {
      method: "POST",
      body: JSON.stringify({ body: "No content-type" }),
    });

    const data = await parseRequestData(request);
    assertEquals(data["body"], "No content-type");
  },
});

// =============================================================================
// ReadOnlyModelViewSet tests
// =============================================================================

Deno.test({
  name:
    "ReadOnlyModelViewSet: does not inherit write methods from ModelViewSet",
  fn() {
    class ReadOnlyNoteViewSet extends ReadOnlyModelViewSet {
      override model = NoteModel as never;
      override serializer_class: SerializerClass = NoteSerializer;
    }

    const viewset = new ReadOnlyNoteViewSet();

    assertEquals(viewset instanceof ReadOnlyModelViewSet, true);
    assertEquals(viewset instanceof GenericViewSet, true);
    assertEquals(viewset instanceof ModelViewSet, false);

    assertEquals(typeof viewset.list, "function");
    assertEquals(typeof viewset.retrieve, "function");
    assertEquals("create" in viewset, false);
    assertEquals("update" in viewset, false);
    assertEquals("partial_update" in viewset, false);
    assertEquals("destroy" in viewset, false);
  },
});

Deno.test({
  name:
    "ReadOnlyModelViewSet: serves GET/HEAD/OPTIONS and rejects POST/PUT/PATCH/DELETE with 405",
  async fn() {
    const backend = await makeBackend();
    try {
      const note = await NoteModel.objects.create({
        body: "Read-only note",
        authorId: 1,
      });

      class ReadOnlyNoteViewSet extends ReadOnlyModelViewSet {
        override model = NoteModel as never;
        override serializer_class: SerializerClass = NoteSerializer;
      }

      const router = new DefaultRouter();
      router.register("notes", ReadOnlyNoteViewSet);

      const listRoute = router.urls.find((u) => u.name === "readonlynote-list");
      const detailRoute = router.urls.find(
        (u) => u.name === "readonlynote-detail",
      );
      assertEquals(listRoute !== undefined, true);
      assertEquals(detailRoute !== undefined, true);

      // List route: GET, HEAD, OPTIONS succeed
      const listGet = await listRoute!.view!(
        new Request("http://localhost/notes/", { method: "GET" }),
        {},
      );
      assertEquals(listGet.status, 200);
      assertEquals((await listGet.json()).length, 1);

      const listHead = await listRoute!.view!(
        new Request("http://localhost/notes/", { method: "HEAD" }),
        {},
      );
      assertEquals(listHead.status, 200);
      assertEquals(await listHead.text(), "");

      const listOptions = await listRoute!.view!(
        new Request("http://localhost/notes/", { method: "OPTIONS" }),
        {},
      );
      assertEquals(listOptions.status, 200);
      assertEquals(listOptions.headers.get("Allow"), "GET, HEAD, OPTIONS");

      // List route: write methods rejected with 405
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const res = await listRoute!.view!(
          new Request("http://localhost/notes/", {
            method,
            headers: { "Content-Type": "application/json" },
            body: method === "DELETE"
              ? undefined
              : JSON.stringify({ body: "Should fail", authorId: 1 }),
          }),
          {},
        );
        assertEquals(res.status, 405, `Expected 405 for list ${method}`);
        assertEquals(res.headers.get("Allow"), "GET, HEAD, OPTIONS");
      }

      // Detail route: GET, HEAD, OPTIONS succeed
      const id = String(note.id.get());
      const detailGet = await detailRoute!.view!(
        new Request(`http://localhost/notes/${id}/`, { method: "GET" }),
        { id },
      );
      assertEquals(detailGet.status, 200);

      const detailHead = await detailRoute!.view!(
        new Request(`http://localhost/notes/${id}/`, { method: "HEAD" }),
        { id },
      );
      assertEquals(detailHead.status, 200);
      assertEquals(await detailHead.text(), "");

      const detailOptions = await detailRoute!.view!(
        new Request(`http://localhost/notes/${id}/`, { method: "OPTIONS" }),
        { id },
      );
      assertEquals(detailOptions.status, 200);
      assertEquals(detailOptions.headers.get("Allow"), "GET, HEAD, OPTIONS");

      // Detail route: write methods rejected with 405
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const res = await detailRoute!.view!(
          new Request(`http://localhost/notes/${id}/`, {
            method,
            headers: { "Content-Type": "application/json" },
            body: method === "DELETE"
              ? undefined
              : JSON.stringify({ body: "Should fail", authorId: 1 }),
          }),
          { id },
        );
        assertEquals(res.status, 405, `Expected 405 for detail ${method}`);
        assertEquals(res.headers.get("Allow"), "GET, HEAD, OPTIONS");
      }

      // Verify no records were created or deleted
      const remaining = (await NoteModel.objects.all().fetch()).array();
      assertEquals(remaining.length, 1);
      assertEquals(remaining[0].body.get(), "Read-only note");
    } finally {
      await teardown(backend);
    }
  },
});
