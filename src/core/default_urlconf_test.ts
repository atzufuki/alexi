/**
 * Unit tests for built-in Django-style default URLconf welcome page.
 *
 * @module @alexi/core/default_urlconf_test
 */

import {
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import { Application } from "./application.ts";
import { defaultUrlconf, renderDefaultUrlconfHtml } from "./default_urlconf.ts";
import { getHttpApplication } from "./get_application.ts";
import { resetSettings } from "./conf.ts";
import { path } from "./urls/mod.ts";
import { Http404 } from "./exceptions/mod.ts";

Deno.test("defaultUrlconf: serves 200 OK HTML on GET / when debug is true and no root route exists", async () => {
  const app = new Application({
    urls: [
      path("admin/", () => new Response("admin")),
    ],
    debug: true,
  });

  const res = await app.handler(new Request("http://localhost:8000/"));
  assertEquals(res.status, 200);
  assertStringIncludes(
    res.headers.get("Content-Type") ?? "",
    "text/html",
  );

  const html = await res.text();
  assertStringIncludes(html, "<!DOCTYPE html>");
  assertStringIncludes(html, "Alexi");
  assertStringIncludes(html, "startapp");
  assertStringIncludes(html, "/admin/");
  assertStringIncludes(html, "https://github.com/atzufuki/alexi");

  // Must be self-contained with zero external CDN links for scripts/styles/images
  assertEquals(/<(?:script|link|img)[^>]+https?:\/\//i.test(html), false);
  assertEquals(/@import\s+url\(/i.test(html), false);
});

Deno.test("defaultUrlconf: serves 200 OK with empty body on HEAD / when debug is true and no root route exists", async () => {
  const app = new Application({
    urls: [
      path("admin/", () => new Response("admin")),
    ],
    debug: true,
  });

  const res = await app.handler(
    new Request("http://localhost:8000/", { method: "HEAD" }),
  );
  assertEquals(res.status, 200);
  assertStringIncludes(
    res.headers.get("Content-Type") ?? "",
    "text/html",
  );
  assertEquals(await res.text(), "");
});

Deno.test("defaultUrlconf: yields to custom root '' route when defined", async () => {
  const app = new Application({
    urls: [
      path("", () => new Response("custom home page")),
      path("admin/", () => new Response("admin")),
    ],
    debug: true,
  });

  const res = await app.handler(new Request("http://localhost:8000/"));
  assertEquals(res.status, 200);
  assertEquals(await res.text(), "custom home page");
});

Deno.test("defaultUrlconf: returns 404 when custom root '' route throws Http404", async () => {
  const app = new Application({
    urls: [
      path("", () => {
        throw new Http404("Nothing here");
      }),
    ],
    debug: true,
  });

  const res = await app.handler(new Request("http://localhost:8000/"));
  assertEquals(res.status, 404);
});

Deno.test("defaultUrlconf: returns 404 on GET / when debug is false", async () => {
  const app = new Application({
    urls: [
      path("admin/", () => new Response("admin")),
    ],
    debug: false,
  });

  const res = await app.handler(new Request("http://localhost:8000/"));
  assertEquals(res.status, 404);
});

Deno.test("defaultUrlconf: returns 404 for non-root paths like /missing/ even when debug is true", async () => {
  const app = new Application({
    urls: [
      path("admin/", () => new Response("admin")),
    ],
    debug: true,
  });

  const res = await app.handler(new Request("http://localhost:8000/missing/"));
  assertEquals(res.status, 404);
});

Deno.test("defaultUrlconf: returns 404 for POST / when debug is true and no root route exists", async () => {
  const app = new Application({
    urls: [
      path("admin/", () => new Response("admin")),
    ],
    debug: true,
  });

  const res = await app.handler(
    new Request("http://localhost:8000/", { method: "POST" }),
  );
  assertEquals(res.status, 404);
});

Deno.test("defaultUrlconf: escapes HTML in version option (XSS-safe)", () => {
  const html = renderDefaultUrlconfHtml({
    version: '<script>alert("xss")</script>',
  });
  assertEquals(html.includes("<script>alert"), false);
  assertStringIncludes(
    html,
    "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;",
  );

  const res = defaultUrlconf(new Request("http://localhost:8000/"));
  assertEquals(res.status, 200);
  assertNotEquals(res.body, null);
});

Deno.test("defaultUrlconf: integrates with getHttpApplication DEBUG setting", async () => {
  resetSettings();
  try {
    const debugApp = await getHttpApplication({
      DEBUG: true,
      ROOT_URLCONF: [
        path("health/", () => Response.json({ status: "ok" })),
      ],
    });
    const welcomeRes = await debugApp.handler(
      new Request("http://localhost:8000/"),
    );
    assertEquals(welcomeRes.status, 200);
    assertStringIncludes(await welcomeRes.text(), "Congratulations");

    resetSettings();
    const prodApp = await getHttpApplication({
      DEBUG: false,
      ROOT_URLCONF: [
        path("health/", () => Response.json({ status: "ok" })),
      ],
    });
    const notFoundRes = await prodApp.handler(
      new Request("http://localhost:8000/"),
    );
    assertEquals(notFoundRes.status, 404);
  } finally {
    resetSettings();
  }
});
