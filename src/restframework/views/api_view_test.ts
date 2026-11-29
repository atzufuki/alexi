/**
 * Tests for APIView, GenericAPIView, composable mixins, concrete generic API
 * views, and ViewSet hierarchy.
 *
 * @module @alexi/restframework/views/api_view_test
 */

import { assertEquals } from "jsr:@std/assert@1";
import { setup } from "@alexi/core";
import {
  AutoField,
  CharField as ModelCharField,
  IntegerField as ModelIntegerField,
  Manager,
  Model,
  reset,
} from "@alexi/core/db";
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";
import {
  type AuthenticatedUser,
  BaseAuthentication,
} from "../authentication/mod.ts";
import {
  APIException,
  type ExceptionHandler,
  NotFound,
} from "../exceptions.ts";
import { IsAuthenticated } from "../permissions/mod.ts";
import { DefaultRouter } from "../routers/default_router.ts";
import { ModelSerializer } from "../serializers/model_serializer.ts";
import { HTTP_200_OK, HTTP_201_CREATED } from "../status.ts";
import {
  GenericViewSet,
  ModelViewSet,
  ReadOnlyModelViewSet,
} from "../viewsets/model_viewset.ts";
import { APIView, type APIViewContext } from "./api_view.ts";
import { GenericAPIView } from "./generic_api_view.ts";
import {
  CreateModelMixin,
  DestroyModelMixin,
  ListCreateAPIView,
  ListModelMixin,
  RetrieveModelMixin,
  RetrieveUpdateDestroyAPIView,
  UpdateModelMixin,
} from "./mixins.ts";

// ============================================================================
// Test Model & Serializer
// ============================================================================

class WidgetModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new ModelCharField({ maxLength: 100 });
  quantity = new ModelIntegerField({ default: 1 });

  static objects = new Manager(WidgetModel);
  static override meta = {
    dbTable: "apiview_widgets",
    ordering: ["id"],
  };
}

class WidgetSerializer extends ModelSerializer {
  static override Meta = {
    model: WidgetModel,
    fields: ["id", "name", "quantity"],
    readOnlyFields: ["id"],
  };
}

class HeaderAuth extends BaseAuthentication {
  authenticate(context: APIViewContext): AuthenticatedUser | null {
    const id = context.request.headers.get("X-User-Id");
    if (!id) return null;
    return { id: Number(id), isAdmin: false };
  }
}

async function setupDB() {
  const backend = new DenoKVBackend({ name: "apiview_test", path: ":memory:" });
  await backend.connect();
  await setup({ DATABASES: { default: backend } });
  return backend;
}

async function teardownDB(backend: DenoKVBackend) {
  await reset();
  await backend.disconnect();
}

// ============================================================================
// APIView Tests
// ============================================================================

Deno.test("APIView: dispatches HTTP methods, HEAD, OPTIONS, and returns 405 for unsupported methods", async () => {
  class PingView extends APIView {
    override async get(_context: APIViewContext): Promise<Response> {
      return Response.json({ pong: true }, { status: HTTP_200_OK });
    }

    override async post(context: APIViewContext): Promise<Response> {
      const data = await this.parseRequest(context.request);
      return Response.json({ echo: data }, { status: HTTP_201_CREATED });
    }
  }

  const view = PingView.asView();

  // GET
  const getRes = await view(new Request("http://localhost/ping/"), {});
  assertEquals(getRes.status, 200);
  assertEquals(await getRes.json(), { pong: true });

  // HEAD falls back to GET with empty body
  const headRes = await view(
    new Request("http://localhost/ping/", { method: "HEAD" }),
    {},
  );
  assertEquals(headRes.status, 200);
  assertEquals(await headRes.text(), "");

  // OPTIONS lists implemented methods
  const optRes = await view(
    new Request("http://localhost/ping/", { method: "OPTIONS" }),
    {},
  );
  assertEquals(optRes.status, 200);
  assertEquals(optRes.headers.get("Allow"), "GET, POST, HEAD, OPTIONS");

  // POST with JSON
  const postRes = await view(
    new Request("http://localhost/ping/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msg: "hi" }),
    }),
    {},
  );
  assertEquals(postRes.status, 201);
  assertEquals(await postRes.json(), { echo: { msg: "hi" } });

  // DELETE -> 405 with Allow header
  const delRes = await view(
    new Request("http://localhost/ping/", { method: "DELETE" }),
    {},
  );
  assertEquals(delRes.status, 405);
  assertEquals(delRes.headers.get("Allow"), "GET, POST, HEAD, OPTIONS");
});

Deno.test("APIView: runs authentication, permissions, and custom exceptionHandler", async () => {
  const customHandler: ExceptionHandler = (error, _ctx) => {
    if (error instanceof APIException) {
      return Response.json(
        { wrapped: true, code: error.code, message: error.detail },
        { status: error.statusCode, headers: error.headers },
      );
    }
    return null;
  };

  class ProtectedView extends APIView {
    override authenticationClasses = [HeaderAuth];
    override permissionClasses = [IsAuthenticated];
    override exceptionHandler = customHandler;

    override async get(context: APIViewContext): Promise<Response> {
      if (context.params.id === "missing") {
        throw new NotFound("Widget missing");
      }
      return Response.json({ user: context.user?.id });
    }
  }

  const view = ProtectedView.asView();

  // Unauthenticated -> 401 formatted by custom exceptionHandler
  const r401 = await view(new Request("http://localhost/protected/"), {});
  assertEquals(r401.status, 401);
  assertEquals((await r401.json()).wrapped, true);

  // Authenticated -> 200
  const r200 = await view(
    new Request("http://localhost/protected/", {
      headers: { "X-User-Id": "7" },
    }),
    {},
  );
  assertEquals(r200.status, 200);
  assertEquals(await r200.json(), { user: 7 });

  // Thrown NotFound -> 404 formatted by custom exceptionHandler
  const r404 = await view(
    new Request("http://localhost/protected/missing/", {
      headers: { "X-User-Id": "7" },
    }),
    { id: "missing" },
  );
  assertEquals(r404.status, 404);
  assertEquals(await r404.json(), {
    wrapped: true,
    code: "not_found",
    message: "Widget missing",
  });
});

// ============================================================================
// Class Hierarchy Verification
// ============================================================================

Deno.test("Class hierarchy: APIView -> GenericAPIView -> GenericViewSet -> ModelViewSet / ReadOnlyModelViewSet", () => {
  class FullVS extends ModelViewSet {
    override model = WidgetModel as never;
    override serializerClass = WidgetSerializer;
  }

  class ReadOnlyVS extends ReadOnlyModelViewSet {
    override model = WidgetModel as never;
    override serializerClass = WidgetSerializer;
  }

  const full = new FullVS();
  assertEquals(full instanceof ModelViewSet, true);
  assertEquals(full instanceof GenericViewSet, true);
  assertEquals(full instanceof GenericAPIView, true);
  assertEquals(full instanceof APIView, true);

  const ro = new ReadOnlyVS();
  assertEquals(ro instanceof ReadOnlyModelViewSet, true);
  assertEquals(ro instanceof GenericViewSet, true);
  assertEquals(ro instanceof GenericAPIView, true);
  assertEquals(ro instanceof APIView, true);
  assertEquals(ro instanceof ModelViewSet, false);
});

// ============================================================================
// GenericAPIView & Concrete Generic Views (ListCreateAPIView, RetrieveUpdateDestroyAPIView)
// ============================================================================

Deno.test("GenericAPIView + concrete views: full CRUD via ListCreateAPIView and RetrieveUpdateDestroyAPIView", async () => {
  const backend = await setupDB();
  try {
    class WidgetListCreateView extends ListCreateAPIView {
      override model = WidgetModel as never;
      override serializerClass = WidgetSerializer;
    }

    class WidgetDetailView extends RetrieveUpdateDestroyAPIView {
      override model = WidgetModel as never;
      override serializerClass = WidgetSerializer;
    }

    const listCreate = WidgetListCreateView.asView();
    const detail = WidgetDetailView.asView();

    // POST -> 201 Created
    const createRes = await listCreate(
      new Request("http://localhost/widgets/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Sprocket", quantity: 5 }),
      }),
      {},
    );
    assertEquals(createRes.status, 201);
    const created = await createRes.json();
    assertEquals(created.name, "Sprocket");
    assertEquals(created.quantity, 5);
    const id = String(created.id);

    // GET list -> 200
    const listRes = await listCreate(
      new Request("http://localhost/widgets/"),
      {},
    );
    assertEquals(listRes.status, 200);
    assertEquals((await listRes.json()).length, 1);

    // GET detail -> 200
    const getRes = await detail(
      new Request(`http://localhost/widgets/${id}/`),
      { id },
    );
    assertEquals(getRes.status, 200);
    assertEquals((await getRes.json()).name, "Sprocket");

    // PATCH detail -> 200 (persisted to DB)
    const patchRes = await detail(
      new Request(`http://localhost/widgets/${id}/`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quantity: 10 }),
      }),
      { id },
    );
    assertEquals(patchRes.status, 200);
    assertEquals((await patchRes.json()).quantity, 10);

    // Verify persisted in DB
    const refreshed = await WidgetModel.objects.get({ id: Number(id) });
    assertEquals(refreshed.quantity.get(), 10);

    // DELETE detail -> 204
    const delRes = await detail(
      new Request(`http://localhost/widgets/${id}/`, { method: "DELETE" }),
      { id },
    );
    assertEquals(delRes.status, 204);

    // GET deleted -> 404
    const missingRes = await detail(
      new Request(`http://localhost/widgets/${id}/`),
      { id },
    );
    assertEquals(missingRes.status, 404);
  } finally {
    await teardownDB(backend);
  }
});

// ============================================================================
// Composable Mixins on GenericViewSet
// ============================================================================

Deno.test("Composable mixins: custom GenericViewSet exposes only composed actions", async () => {
  const backend = await setupDB();
  try {
    // Only Create + List + Destroy (no retrieve, no update!)
    class CustomWidgetViewSet extends DestroyModelMixin(
      CreateModelMixin(ListModelMixin(GenericViewSet)),
    ) {
      override model = WidgetModel as never;
      override serializerClass = WidgetSerializer;
    }

    const inst = new CustomWidgetViewSet();
    assertEquals(typeof inst.list, "function");
    assertEquals(typeof inst.create, "function");
    assertEquals(typeof inst.destroy, "function");
    assertEquals("retrieve" in inst, false);
    assertEquals("update" in inst, false);
    assertEquals("partial_update" in inst, false);

    // Standalone UpdateModelMixin + RetrieveModelMixin without ModelViewSet
    class PatchOnlyViewSet
      extends UpdateModelMixin(RetrieveModelMixin(GenericViewSet)) {
      override model = WidgetModel as never;
      override serializerClass = WidgetSerializer;
    }

    const patchInst = new PatchOnlyViewSet();
    assertEquals(patchInst instanceof ModelViewSet, false);
    assertEquals(typeof patchInst.retrieve, "function");
    assertEquals(typeof patchInst.update, "function");
    assertEquals(typeof patchInst.partial_update, "function");
    assertEquals("create" in patchInst, false);
    assertEquals("destroy" in patchInst, false);

    // Register CustomWidgetViewSet on router and exercise POST -> GET -> DELETE
    const router = new DefaultRouter();
    router.register("widgets", CustomWidgetViewSet);

    const listRoute = router.urls.find((u) => u.name === "customwidget-list")!;
    const detailRoute = router.urls.find(
      (u) => u.name === "customwidget-detail",
    )!;

    const createdRes = await listRoute.view!(
      new Request("http://localhost/widgets/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Gear", quantity: 2 }),
      }),
      {},
    );
    assertEquals(createdRes.status, 201);
    const created = await createdRes.json();

    // GET on detail must be 405 since RetrieveModelMixin was not composed
    const getDetailRes = await detailRoute.view!(
      new Request(`http://localhost/widgets/${created.id}/`),
      { id: String(created.id) },
    );
    assertEquals(getDetailRes.status, 405);

    // DELETE on detail succeeds
    const delRes = await detailRoute.view!(
      new Request(`http://localhost/widgets/${created.id}/`, {
        method: "DELETE",
      }),
      { id: String(created.id) },
    );
    assertEquals(delRes.status, 204);
  } finally {
    await teardownDB(backend);
  }
});
