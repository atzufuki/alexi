/**
 * Filter Backends Tests
 *
 * Tests for QueryParamFilterBackend, SearchFilter, and OrderingFilter.
 *
 * @module @alexi/restframework/tests/filters_test
 */

import { assertEquals } from "jsr:@std/assert";
import { setup } from "@alexi/core";
import {
  OrderingFilter,
  QueryParamFilterBackend,
  SearchFilter,
} from "../filters/mod.ts";
import type { FilterableViewSet } from "../filters/mod.ts";
import type { ViewSetContext } from "../viewsets/mod.ts";
import {
  AutoField,
  BooleanField,
  CharField,
  DateTimeField,
  ForeignKey,
  IntegerField,
  Manager,
  Model,
  OnDelete,
  QuerySet,
  reset,
} from "@alexi/core/db";
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";

// ============================================================================
// Test Model
// ============================================================================

class TestTodoModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  completed = new BooleanField({ default: false });
  priority = new IntegerField({ default: 0 });
  createdAt = new DateTimeField({ autoNowAdd: true });

  static override meta = {
    dbTable: "test_todos",
  };
}

// ============================================================================
// Helpers
// ============================================================================

function createMockContext(url: string): ViewSetContext {
  return {
    request: new Request(url),
    params: {},
    action: "list",
  };
}

function createMockViewSet(
  options: Partial<FilterableViewSet> = {},
): FilterableViewSet {
  return {
    filtersetFields: options.filtersetFields,
    filterBackends: options.filterBackends,
  };
}

// ============================================================================
// QueryParamFilterBackend Tests
// ============================================================================

Deno.test("QueryParamFilterBackend - filters by allowed field", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext("http://localhost/api/todos/?id=18");
  const viewset = createMockViewSet({ filtersetFields: ["id", "completed"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  // Check that filter was added to state
  assertEquals(filtered.state.filters.length, 1);
  assertEquals(filtered.state.filters[0].field, "id");
  assertEquals(filtered.state.filters[0].value, 18);
  assertEquals(filtered.state.filters[0].lookup, "exact");
});

Deno.test("QueryParamFilterBackend - ignores fields not in filtersetFields", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?secret=hidden",
  );
  const viewset = createMockViewSet({ filtersetFields: ["id", "completed"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  // No filters should be added
  assertEquals(filtered.state.filters.length, 0);
});

Deno.test("QueryParamFilterBackend - parses boolean values", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?completed=true",
  );
  const viewset = createMockViewSet({ filtersetFields: ["completed"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters.length, 1);
  assertEquals(filtered.state.filters[0].field, "completed");
  assertEquals(filtered.state.filters[0].value, true);
});

Deno.test("QueryParamFilterBackend - parses false boolean", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?completed=false",
  );
  const viewset = createMockViewSet({ filtersetFields: ["completed"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters[0].value, false);
});

Deno.test("QueryParamFilterBackend - parses numeric values", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext("http://localhost/api/todos/?priority=5");
  const viewset = createMockViewSet({ filtersetFields: ["priority"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters[0].field, "priority");
  assertEquals(filtered.state.filters[0].value, 5);
});

Deno.test("QueryParamFilterBackend - handles lookup expressions", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?title__contains=test",
  );
  const viewset = createMockViewSet({ filtersetFields: ["title"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters.length, 1);
  assertEquals(filtered.state.filters[0].field, "title");
  assertEquals(filtered.state.filters[0].lookup, "contains");
  assertEquals(filtered.state.filters[0].value, "test");
});

Deno.test("QueryParamFilterBackend - handles icontains lookup", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?title__icontains=TEST",
  );
  const viewset = createMockViewSet({ filtersetFields: ["title"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters[0].lookup, "icontains");
  assertEquals(filtered.state.filters[0].value, "TEST");
});

Deno.test("QueryParamFilterBackend - handles gte/lte lookups", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?priority__gte=3",
  );
  const viewset = createMockViewSet({ filtersetFields: ["priority"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters[0].field, "priority");
  assertEquals(filtered.state.filters[0].lookup, "gte");
  assertEquals(filtered.state.filters[0].value, 3);
});

Deno.test("QueryParamFilterBackend - handles 'in' lookup with comma-separated values", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext("http://localhost/api/todos/?id__in=1,2,3");
  const viewset = createMockViewSet({ filtersetFields: ["id"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters[0].field, "id");
  assertEquals(filtered.state.filters[0].lookup, "in");
  assertEquals(filtered.state.filters[0].value, [1, 2, 3]);
});

Deno.test("QueryParamFilterBackend - handles isnull lookup", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?title__isnull=true",
  );
  const viewset = createMockViewSet({ filtersetFields: ["title"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters[0].lookup, "isnull");
  assertEquals(filtered.state.filters[0].value, true);
});

Deno.test("QueryParamFilterBackend - skips reserved parameters", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?limit=10&offset=20&ordering=-title&page=1&id=5",
  );
  const viewset = createMockViewSet({ filtersetFields: ["id", "limit"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  // Only id should be filtered, limit is reserved
  assertEquals(filtered.state.filters.length, 1);
  assertEquals(filtered.state.filters[0].field, "id");
});

Deno.test("QueryParamFilterBackend - multiple filters", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?completed=true&priority__gte=3",
  );
  const viewset = createMockViewSet({
    filtersetFields: ["completed", "priority"],
  });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters.length, 2);
});

Deno.test("QueryParamFilterBackend - no filtersetFields returns unfiltered", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext("http://localhost/api/todos/?id=5");
  const viewset = createMockViewSet({ filtersetFields: undefined });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters.length, 0);
});

Deno.test("QueryParamFilterBackend - empty filtersetFields returns unfiltered", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext("http://localhost/api/todos/?id=5");
  const viewset = createMockViewSet({ filtersetFields: [] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters.length, 0);
});

Deno.test("QueryParamFilterBackend - handles null value", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext("http://localhost/api/todos/?title=null");
  const viewset = createMockViewSet({ filtersetFields: ["title"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters[0].value, null);
});

Deno.test("QueryParamFilterBackend - preserves string values", () => {
  const backend = new QueryParamFilterBackend();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?title=hello%20world",
  );
  const viewset = createMockViewSet({ filtersetFields: ["title"] });

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters[0].value, "hello world");
});

// ============================================================================
// OrderingFilter Tests
// ============================================================================

Deno.test("OrderingFilter - applies ordering from query param", () => {
  const backend = new OrderingFilter();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?ordering=title",
  );
  const viewset = createMockViewSet() as FilterableViewSet & {
    orderingFields?: string[];
  };
  viewset.orderingFields = ["title", "createdAt"];

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.ordering.length, 1);
  assertEquals(filtered.state.ordering[0].field, "title");
  assertEquals(filtered.state.ordering[0].direction, "ASC");
});

Deno.test("OrderingFilter - handles descending order with minus prefix", () => {
  const backend = new OrderingFilter();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?ordering=-createdAt",
  );
  const viewset = createMockViewSet() as FilterableViewSet & {
    orderingFields?: string[];
  };
  viewset.orderingFields = ["title", "createdAt"];

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.ordering.length, 1);
  assertEquals(filtered.state.ordering[0].field, "createdAt");
  assertEquals(filtered.state.ordering[0].direction, "DESC");
});

Deno.test("OrderingFilter - handles multiple ordering fields", () => {
  const backend = new OrderingFilter();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?ordering=-createdAt,title",
  );
  const viewset = createMockViewSet() as FilterableViewSet & {
    orderingFields?: string[];
  };
  viewset.orderingFields = ["title", "createdAt"];

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.ordering.length, 2);
  assertEquals(filtered.state.ordering[0].field, "createdAt");
  assertEquals(filtered.state.ordering[0].direction, "DESC");
  assertEquals(filtered.state.ordering[1].field, "title");
  assertEquals(filtered.state.ordering[1].direction, "ASC");
});

Deno.test("OrderingFilter - ignores fields not in orderingFields", () => {
  const backend = new OrderingFilter();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?ordering=secret,-title",
  );
  const viewset = createMockViewSet() as FilterableViewSet & {
    orderingFields?: string[];
  };
  viewset.orderingFields = ["title", "createdAt"];

  const filtered = backend.filterQueryset(queryset, context, viewset);

  // Only title should be applied
  assertEquals(filtered.state.ordering.length, 1);
  assertEquals(filtered.state.ordering[0].field, "title");
});

Deno.test("OrderingFilter - uses default ordering when no param", () => {
  const backend = new OrderingFilter();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext("http://localhost/api/todos/");
  const viewset = createMockViewSet() as FilterableViewSet & {
    orderingFields?: string[];
    ordering?: string[];
  };
  viewset.orderingFields = ["title", "createdAt"];
  viewset.ordering = ["-createdAt"];

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.ordering.length, 1);
  assertEquals(filtered.state.ordering[0].field, "createdAt");
  assertEquals(filtered.state.ordering[0].direction, "DESC");
});

Deno.test("OrderingFilter - allows all fields when orderingFields not set", () => {
  const backend = new OrderingFilter();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?ordering=anyfield",
  );
  const viewset = createMockViewSet() as FilterableViewSet & {
    orderingFields?: string[];
  };

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.ordering.length, 1);
  assertEquals(filtered.state.ordering[0].field, "anyfield");
});

// ============================================================================
// SearchFilter Tests
// ============================================================================

Deno.test("SearchFilter - builds multi-field Q.or() expression across all searchFields", () => {
  const backend = new SearchFilter();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext("http://localhost/api/todos/?search=hello");
  const viewset = createMockViewSet() as FilterableViewSet & {
    searchFields?: string[];
  };
  viewset.searchFields = ["title", "description"];

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.qFilters.length, 1);
  const qNode = filtered.state.qFilters[0];
  assertEquals(qNode.connector, "OR");
  assertEquals(qNode.children.length, 2);
  assertEquals(qNode.children[0].conditions[0].field, "title");
  assertEquals(qNode.children[0].conditions[0].lookup, "icontains");
  assertEquals(qNode.children[0].conditions[0].value, "hello");
  assertEquals(qNode.children[1].conditions[0].field, "description");
  assertEquals(qNode.children[1].conditions[0].lookup, "icontains");
  assertEquals(qNode.children[1].conditions[0].value, "hello");
});

Deno.test("SearchFilter - supports DRF lookup prefixes (^, =, $) and multi-term AND/OR", () => {
  const backend = new SearchFilter();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?search=alpha+beta",
  );
  const viewset = createMockViewSet() as FilterableViewSet & {
    searchFields?: string[];
  };
  viewset.searchFields = ["^title", "=code"];

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.qFilters.length, 1);
  const root = filtered.state.qFilters[0];
  assertEquals(root.connector, "AND");
  assertEquals(root.children.length, 2);

  // Term 1 ("alpha"): title__istartswith="alpha" OR code__iexact="alpha"
  assertEquals(root.children[0].connector, "OR");
  assertEquals(
    root.children[0].children[0].conditions[0].lookup,
    "istartswith",
  );
  assertEquals(root.children[0].children[0].conditions[0].value, "alpha");
  assertEquals(root.children[0].children[1].conditions[0].lookup, "iexact");
  assertEquals(root.children[0].children[1].conditions[0].value, "alpha");

  // Term 2 ("beta")
  assertEquals(root.children[1].connector, "OR");
  assertEquals(root.children[1].children[0].conditions[0].value, "beta");
  assertEquals(root.children[1].children[1].conditions[0].value, "beta");
});

Deno.test("SearchFilter - executes multi-field Q.or() against DenoKVBackend", async () => {
  class SearchDocModel extends Model {
    id = new AutoField({ primaryKey: true });
    title = new CharField({ maxLength: 200 });
    body = new CharField({ maxLength: 500 });

    static objects = new Manager(SearchDocModel);
    static override meta = { dbTable: "search_filter_docs" };
  }

  const db = new DenoKVBackend({
    name: "search_filter_test",
    path: ":memory:",
  });
  await db.connect();
  await setup({ DATABASES: { default: db } });

  try {
    await SearchDocModel.objects.create({
      title: "Deno Guide",
      body: "Server runtime",
    });
    await SearchDocModel.objects.create({
      title: "Web Standards",
      body: "Built with Deno and TypeScript",
    });
    await SearchDocModel.objects.create({
      title: "Python Notes",
      body: "Django ORM",
    });

    const filter = new SearchFilter();
    const vs = { searchFields: ["title", "body"] };

    // Single term matches either title OR body
    const res1 = await filter
      .filterQueryset(
        SearchDocModel.objects.all(),
        createMockContext("http://localhost/docs/?search=deno"),
        vs,
      )
      .fetch();
    assertEquals(res1.array().length, 2);

    // Multi-term requires both "deno" AND "typescript" (each across title OR body)
    const res2 = await filter
      .filterQueryset(
        SearchDocModel.objects.all(),
        createMockContext("http://localhost/docs/?search=deno%20typescript"),
        vs,
      )
      .fetch();
    assertEquals(res2.array().length, 1);
    assertEquals(res2.array()[0].title.get(), "Web Standards");
  } finally {
    await reset();
    await db.disconnect();
  }
});

Deno.test("SearchFilter - trims search term", () => {
  const backend = new SearchFilter();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?search=%20hello%20",
  );
  const viewset = createMockViewSet() as FilterableViewSet & {
    searchFields?: string[];
  };
  viewset.searchFields = ["title"];

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters[0].value, "hello");
});

Deno.test("SearchFilter - returns unfiltered when no searchFields", () => {
  const backend = new SearchFilter();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext("http://localhost/api/todos/?search=hello");
  const viewset = createMockViewSet() as FilterableViewSet & {
    searchFields?: string[];
  };

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters.length, 0);
});

Deno.test("SearchFilter - returns unfiltered when search param empty", () => {
  const backend = new SearchFilter();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext("http://localhost/api/todos/?search=");
  const viewset = createMockViewSet() as FilterableViewSet & {
    searchFields?: string[];
  };
  viewset.searchFields = ["title"];

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters.length, 0);
});

Deno.test("SearchFilter - returns unfiltered when search param is whitespace only", () => {
  const backend = new SearchFilter();
  const queryset = new QuerySet(TestTodoModel);
  const context = createMockContext(
    "http://localhost/api/todos/?search=%20%20%20",
  );
  const viewset = createMockViewSet() as FilterableViewSet & {
    searchFields?: string[];
  };
  viewset.searchFields = ["title"];

  const filtered = backend.filterQueryset(queryset, context, viewset);

  assertEquals(filtered.state.filters.length, 0);
});

// ============================================================================
// ForeignKey Filter Tests (Issue #453)
// ============================================================================

class TestAuthorModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(TestAuthorModel);
  static override meta = { dbTable: "test_authors" };
}

class TestArticleModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  author = new ForeignKey<TestAuthorModel>(TestAuthorModel, {
    onDelete: OnDelete.CASCADE,
  });

  static objects = new Manager(TestArticleModel);
  static override meta = { dbTable: "test_articles" };
}

Deno.test(
  "QueryParamFilterBackend - FK field name accepted when filtersetFields uses field name",
  () => {
    // ?author=5 with filtersetFields = ["author"] → should filter
    const backend = new QueryParamFilterBackend();
    const queryset = new QuerySet(TestArticleModel);
    const context = createMockContext(
      "http://localhost/api/articles/?author=5",
    );
    const viewset = createMockViewSet({ filtersetFields: ["author"] });

    const filtered = backend.filterQueryset(queryset, context, viewset);

    // Filter should be accepted and translated to the FK field name
    assertEquals(filtered.state.filters.length, 1);
    assertEquals(filtered.state.filters[0].field, "author_id");
    assertEquals(filtered.state.filters[0].value, 5);
  },
);

Deno.test(
  "QueryParamFilterBackend - FK column name accepted when filtersetFields uses field name (Issue #453)",
  () => {
    // ?author_id=5 with filtersetFields = ["author"]
    // Before the fix this was silently dropped, causing a data leak.
    const backend = new QueryParamFilterBackend();
    const queryset = new QuerySet(TestArticleModel);
    const context = createMockContext(
      "http://localhost/api/articles/?author_id=5",
    );
    const viewset = createMockViewSet({ filtersetFields: ["author"] });

    const filtered = backend.filterQueryset(queryset, context, viewset);

    // author_id must resolve to "author" in the allow-list check and then
    // be passed to the queryset as "author" so the ORM translates it to
    // "author_id" internally.
    assertEquals(filtered.state.filters.length, 1);
    assertEquals(filtered.state.filters[0].field, "author_id");
    assertEquals(filtered.state.filters[0].value, 5);
  },
);

Deno.test(
  "QueryParamFilterBackend - FK column name with lookup accepted (Issue #453)",
  () => {
    // ?author_id__in=1,2,3 with filtersetFields = ["author"]
    const backend = new QueryParamFilterBackend();
    const queryset = new QuerySet(TestArticleModel);
    const context = createMockContext(
      "http://localhost/api/articles/?author_id__in=1,2,3",
    );
    const viewset = createMockViewSet({ filtersetFields: ["author"] });

    const filtered = backend.filterQueryset(queryset, context, viewset);

    assertEquals(filtered.state.filters.length, 1);
    assertEquals(filtered.state.filters[0].field, "author_id");
    assertEquals(filtered.state.filters[0].lookup, "in");
  },
);

Deno.test(
  "QueryParamFilterBackend - non-FK fields still rejected if not in filtersetFields",
  () => {
    const backend = new QueryParamFilterBackend();
    const queryset = new QuerySet(TestArticleModel);
    const context = createMockContext(
      "http://localhost/api/articles/?secret=hidden",
    );
    const viewset = createMockViewSet({ filtersetFields: ["author"] });

    const filtered = backend.filterQueryset(queryset, context, viewset);

    assertEquals(filtered.state.filters.length, 0);
  },
);
