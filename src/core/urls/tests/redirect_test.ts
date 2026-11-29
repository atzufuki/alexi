/**
 * Tests for HTTP 301/302 redirect() utility
 *
 * @module @alexi/core/urls/tests/redirect_test
 */

import { assertEquals, assertInstanceOf } from "@std/assert";
import { isRedirectResponse, redirect } from "../redirect.ts";
import { include, path } from "../path.ts";
import { setUrlConf } from "../resolver.ts";

// ============================================================================
// redirect() HTTP Response Tests
// ============================================================================

Deno.test("redirect: returns HTTP 302 Response with Location header by default", () => {
  const response = redirect("/auth/signin/");

  assertInstanceOf(response, Response);
  assertEquals(response.status, 302);
  assertEquals(response.headers.get("Location"), "/auth/signin/");
});

Deno.test("redirect: returns HTTP 301 Response when permanent is true", () => {
  const response = redirect("/new-page/", { permanent: true });

  assertInstanceOf(response, Response);
  assertEquals(response.status, 301);
  assertEquals(response.headers.get("Location"), "/new-page/");
});

Deno.test("redirect: returns HTTP 302 Response when permanent is explicitly false", () => {
  const response = redirect("/page/", { permanent: false });

  assertEquals(response.status, 302);
  assertEquals(response.headers.get("Location"), "/page/");
});

Deno.test("redirect: preserves various path and URL formats", () => {
  assertEquals(
    redirect("/absolute/path/").headers.get("Location"),
    "/absolute/path/",
  );
  assertEquals(
    redirect("/search/?q=test").headers.get("Location"),
    "/search/?q=test",
  );
  assertEquals(
    redirect("/page/#section").headers.get("Location"),
    "/page/#section",
  );
  assertEquals(
    redirect("https://example.com/").headers.get("Location"),
    "https://example.com/",
  );
  assertEquals(
    redirect("./relative/").headers.get("Location"),
    "./relative/",
  );
  assertEquals(redirect("/").headers.get("Location"), "/");
});

Deno.test("redirect: supports custom extra headers", () => {
  const response = redirect("/dashboard/", {
    headers: { "X-Redirect-Reason": "auth" },
  });

  assertEquals(response.status, 302);
  assertEquals(response.headers.get("Location"), "/dashboard/");
  assertEquals(response.headers.get("X-Redirect-Reason"), "auth");
});

Deno.test("redirect: reverses named routes against active ROOT_URLCONF", () => {
  const dummyView = () => new Response("ok");
  const blogUrls = [
    path("<int:id>/", dummyView, { name: "detail" }),
  ];

  setUrlConf([
    path("home/", dummyView, { name: "home" }),
    path("blog/", include(blogUrls, "blog")),
  ]);

  try {
    const r1 = redirect("home");
    assertEquals(r1.status, 302);
    assertEquals(r1.headers.get("Location"), "/home/");

    const r2 = redirect("blog:detail", { id: 42 }, { permanent: true });
    assertEquals(r2.status, 301);
    assertEquals(r2.headers.get("Location"), "/blog/42/");
  } finally {
    setUrlConf(null);
  }
});

// ============================================================================
// isRedirectResponse() Tests
// ============================================================================

Deno.test("isRedirectResponse: returns true for 301 and 302 redirect Responses", () => {
  assertEquals(isRedirectResponse(redirect("/path/")), true);
  assertEquals(
    isRedirectResponse(redirect("/path/", { permanent: true })),
    true,
  );
  assertEquals(
    isRedirectResponse(
      new Response(null, { status: 303, headers: { Location: "/other/" } }),
    ),
    true,
  );
});

Deno.test("isRedirectResponse: returns false for non-redirect Responses and non-Response values", () => {
  assertEquals(isRedirectResponse(new Response("ok", { status: 200 })), false);
  assertEquals(
    isRedirectResponse(new Response(null, { status: 302 })), // no Location header
    false,
  );
  assertEquals(isRedirectResponse(null), false);
  assertEquals(isRedirectResponse(undefined), false);
  assertEquals(isRedirectResponse("string"), false);
  assertEquals(isRedirectResponse(123), false);
  assertEquals(isRedirectResponse({}), false);
  assertEquals(
    isRedirectResponse({ __redirect: true, path: "/old/" }),
    false,
  );
});
