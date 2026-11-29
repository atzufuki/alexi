/**
 * DefaultRouter Tests
 *
 * Tests for route generation order and custom @action registration.
 *
 * @module @alexi/restframework/routers/default_router_test
 */

import { assertEquals } from "jsr:@std/assert";
import { action, ViewSet } from "../viewsets/viewset.ts";
import type { ViewSetContext } from "../viewsets/viewset.ts";
import { ReadOnlyModelViewSet } from "../viewsets/model_viewset.ts";
import type { SerializerClass } from "../viewsets/model_viewset.ts";
import { Serializer } from "../serializers/serializer.ts";
import { DefaultRouter, SimpleRouter } from "./default_router.ts";

// ============================================================================
// Test ViewSet
// ============================================================================

class FarmViewSet extends ViewSet {
  override async list(_context: ViewSetContext): Promise<Response> {
    return Response.json([]);
  }

  override async retrieve(_context: ViewSetContext): Promise<Response> {
    return Response.json({});
  }

  @action({ detail: false, methods: ["GET"] })
  async count(_context: ViewSetContext): Promise<Response> {
    return Response.json({ count: 0 });
  }

  @action({ detail: true, methods: ["POST"] })
  async archive(_context: ViewSetContext): Promise<Response> {
    return Response.json({ archived: true });
  }
}

// ============================================================================
// Tests
// ============================================================================

Deno.test({
  name:
    "DefaultRouter: detail=False custom action registered before /:id/ route",
  fn() {
    const router = new DefaultRouter();
    router.register("farms", FarmViewSet);

    const urls = router.urls;

    // Find indices of the relevant routes.
    // Basename strips "ViewSet" suffix and lowercases: FarmViewSet → "farm"
    const countIdx = urls.findIndex((u) => u.name === "farm-count");
    const detailIdx = urls.findIndex((u) => u.name === "farm-detail");

    // count (detail=False) must come BEFORE /:id/ so it is not shadowed
    assertEquals(
      countIdx < detailIdx,
      true,
      `Expected 'count' route (index ${countIdx}) to appear before 'detail' route (index ${detailIdx})`,
    );
  },
});

Deno.test({
  name: "DefaultRouter: detail=True custom action registered after /:id/ route",
  fn() {
    const router = new DefaultRouter();
    router.register("farms", FarmViewSet);

    const urls = router.urls;

    const archiveIdx = urls.findIndex((u) => u.name === "farm-archive");
    const detailIdx = urls.findIndex((u) => u.name === "farm-detail");

    // archive (detail=True) must come AFTER /:id/
    assertEquals(
      archiveIdx > detailIdx,
      true,
      `Expected 'archive' route (index ${archiveIdx}) to appear after 'detail' route (index ${detailIdx})`,
    );
  },
});

Deno.test({
  name:
    "DefaultRouter: route order is list → list-actions → detail → detail-actions",
  fn() {
    const router = new DefaultRouter();
    router.register("farms", FarmViewSet);

    const urls = router.urls;
    const names = urls.map((u) => u.name);

    // FarmViewSet has list/retrieve, so all four route types are present.
    const listIdx = names.indexOf("farm-list");
    const countIdx = names.indexOf("farm-count");
    const detailIdx = names.indexOf("farm-detail");
    const archiveIdx = names.indexOf("farm-archive");

    assertEquals(listIdx < countIdx, true, "list must come before count");
    assertEquals(countIdx < detailIdx, true, "count must come before detail");
    assertEquals(
      detailIdx < archiveIdx,
      true,
      "detail must come before archive",
    );
  },
});

Deno.test({
  name:
    "DefaultRouter: GET /farms/count/ resolves to count action, not retrieve",
  fn() {
    const router = new DefaultRouter();
    router.register("farms", FarmViewSet);

    const urls = router.urls;

    // The first route that could match /farms/count/ should be the count route.
    // Without the fix, "farms/:id/" would appear first and swallow "count" as id.
    const firstMatchingName = urls.find((u) => {
      return u.name === "farm-count" || u.name === "farm-detail";
    })?.name;

    assertEquals(
      firstMatchingName,
      "farm-count",
      "The first route that could match /farms/count/ should be the count route",
    );
  },
});

Deno.test({
  name:
    "DefaultRouter: ReadOnlyModelViewSet only registers GET/HEAD/OPTIONS routes",
  async fn() {
    class StubSerializer extends Serializer {}

    class PublicItemViewSet extends ReadOnlyModelViewSet {
      override model = {} as never;
      override serializer_class: SerializerClass = StubSerializer;

      override async list(_context: ViewSetContext): Promise<Response> {
        return Response.json([{ id: 1 }]);
      }

      override async retrieve(_context: ViewSetContext): Promise<Response> {
        return Response.json({ id: 1 });
      }
    }

    const router = new DefaultRouter();
    router.register("items", PublicItemViewSet);

    const listPattern = router.urls.find((u) => u.name === "publicitem-list")!;
    const detailPattern = router.urls.find(
      (u) => u.name === "publicitem-detail",
    )!;

    // Allowed safe methods on list route
    assertEquals(
      (await listPattern.view!(new Request("http://localhost/items/"), {}))
        .status,
      200,
    );
    const listHead = await listPattern.view!(
      new Request("http://localhost/items/", { method: "HEAD" }),
      {},
    );
    assertEquals(listHead.status, 200);
    assertEquals(await listHead.text(), "");
    const listOpt = await listPattern.view!(
      new Request("http://localhost/items/", { method: "OPTIONS" }),
      {},
    );
    assertEquals(listOpt.status, 200);
    assertEquals(listOpt.headers.get("Allow"), "GET, HEAD, OPTIONS");

    // Unsafe methods rejected on list route
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await listPattern.view!(
        new Request("http://localhost/items/", { method }),
        {},
      );
      assertEquals(res.status, 405);
      assertEquals(res.headers.get("Allow"), "GET, HEAD, OPTIONS");
    }

    // Allowed safe methods on detail route
    assertEquals(
      (await detailPattern.view!(
        new Request("http://localhost/items/1/"),
        { id: "1" },
      )).status,
      200,
    );
    const detailHead = await detailPattern.view!(
      new Request("http://localhost/items/1/", { method: "HEAD" }),
      { id: "1" },
    );
    assertEquals(detailHead.status, 200);
    assertEquals(await detailHead.text(), "");
    const detailOpt = await detailPattern.view!(
      new Request("http://localhost/items/1/", { method: "OPTIONS" }),
      { id: "1" },
    );
    assertEquals(detailOpt.status, 200);
    assertEquals(detailOpt.headers.get("Allow"), "GET, HEAD, OPTIONS");

    // Unsafe methods rejected on detail route
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await detailPattern.view!(
        new Request("http://localhost/items/1/", { method }),
        { id: "1" },
      );
      assertEquals(res.status, 405);
      assertEquals(res.headers.get("Allow"), "GET, HEAD, OPTIONS");
    }
  },
});

// ============================================================================
// SimpleRouter vs DefaultRouter Hierarchy, API Root & lookupUrlKwarg Tests
// ============================================================================

Deno.test({
  name: "SimpleRouter vs DefaultRouter: DefaultRouter extends SimpleRouter",
  fn() {
    const simple = new SimpleRouter();
    const def = new DefaultRouter();

    assertEquals(def instanceof SimpleRouter, true);
    assertEquals(def instanceof DefaultRouter, true);
    assertEquals(simple instanceof SimpleRouter, true);
    assertEquals(simple instanceof DefaultRouter, false);
  },
});

Deno.test({
  name: "SimpleRouter: does not include an API root view",
  fn() {
    const router = new SimpleRouter();
    router.register("farms", FarmViewSet);

    const rootRoute = router.urls.find((u) => u.name === "api-root");
    assertEquals(rootRoute, undefined);
  },
});

Deno.test({
  name: "DefaultRouter: exposes API root view listing registered endpoints",
  async fn() {
    const router = new DefaultRouter();
    router.register("farms", FarmViewSet);

    const rootRoute = router.urls.find((u) => u.name === "api-root");
    assertEquals(rootRoute !== undefined, true);
    assertEquals(rootRoute!.pattern, "");

    // GET /api/ returns endpoint map
    const res = await rootRoute!.view!(
      new Request("http://localhost:8000/api/"),
      {},
    );
    assertEquals(res.status, 200);
    assertEquals(await res.json(), {
      farms: "http://localhost:8000/api/farms/",
    });

    // HEAD returns 200 with empty body
    const headRes = await rootRoute!.view!(
      new Request("http://localhost:8000/api/", { method: "HEAD" }),
      {},
    );
    assertEquals(headRes.status, 200);
    assertEquals(await headRes.text(), "");

    // OPTIONS returns Allow header
    const optRes = await rootRoute!.view!(
      new Request("http://localhost:8000/api/", { method: "OPTIONS" }),
      {},
    );
    assertEquals(optRes.status, 200);
    assertEquals(optRes.headers.get("Allow"), "GET, HEAD, OPTIONS");

    // POST rejected with 405
    const postRes = await rootRoute!.view!(
      new Request("http://localhost:8000/api/", { method: "POST" }),
      {},
    );
    assertEquals(postRes.status, 405);

    // includeRootView: false suppresses API root
    const noRoot = new DefaultRouter({ includeRootView: false });
    noRoot.register("farms", FarmViewSet);
    assertEquals(noRoot.urls.find((u) => u.name === "api-root"), undefined);
  },
});

Deno.test({
  name:
    "SimpleRouter / DefaultRouter: respects lookupUrlKwarg and lookupField on detail & custom routes",
  fn() {
    class SlugArticleViewSet extends ReadOnlyModelViewSet {
      override model = {} as never;
      override serializer_class: SerializerClass = Serializer;
      override lookupField = "slug";

      @action({ detail: true, methods: ["POST"] })
      async publish(_context: ViewSetContext): Promise<Response> {
        return Response.json({ published: true });
      }
    }

    class CustomKwargViewSet extends ReadOnlyModelViewSet {
      override model = {} as never;
      override serializer_class: SerializerClass = Serializer;
      override lookupField = "id";
      override lookupUrlKwarg = "user_id";
    }

    const router = new SimpleRouter();
    router.register("articles", SlugArticleViewSet);
    router.register("users", CustomKwargViewSet);

    const articleDetail = router.urls.find(
      (u) => u.name === "slugarticle-detail",
    );
    const articlePublish = router.urls.find(
      (u) => u.name === "slugarticle-publish",
    );
    const userDetail = router.urls.find(
      (u) => u.name === "customkwarg-detail",
    );

    assertEquals(articleDetail?.pattern, "articles/:slug/");
    assertEquals(articlePublish?.pattern, "articles/:slug/publish/");
    assertEquals(userDetail?.pattern, "users/:user_id/");
  },
});
