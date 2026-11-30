/**
 * Unit tests for LiveReloadHub (/hmr SSE endpoint) and liveReloadMiddleware
 *
 * @module @alexi/core/management/live_reload_test
 */

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import {
  buildLiveReloadScript,
  injectLiveReloadScript,
  LiveReloadHub,
  liveReloadMiddleware,
} from "./live_reload.ts";
import { Application } from "../application.ts";
import { path } from "../urls/mod.ts";

// =============================================================================
// Helpers
// =============================================================================

async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
  const { value, done } = await reader.read();
  if (done || !value) return "";
  return new TextDecoder().decode(value);
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  substring: string,
): Promise<string> {
  let acc = "";
  const decoder = new TextDecoder();
  while (!acc.includes(substring)) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) acc += decoder.decode(value, { stream: true });
  }
  return acc;
}

// =============================================================================
// LiveReloadHub (/hmr SSE endpoint) Tests
// =============================================================================

Deno.test("LiveReloadHub: emits connected event with bootId and proper SSE headers", async () => {
  const hub = new LiveReloadHub({
    bootId: "boot-test-123",
    keepAliveMs: false,
  });

  const controller = new AbortController();
  const req = new Request("http://localhost:8000/hmr", {
    signal: controller.signal,
  });

  const res = hub.createResponse(req);
  assertEquals(res.status, 200);
  assertStringIncludes(
    res.headers.get("Content-Type") ?? "",
    "text/event-stream",
  );
  assertEquals(res.headers.get("Cache-Control"), "no-cache");
  assertEquals(hub.clientCount, 1);

  const reader = res.body!.getReader();
  const initial = await readUntil(reader, '"bootId":"boot-test-123"');
  assertStringIncludes(initial, "event: connected\n");
  assertStringIncludes(initial, 'data: {"bootId":"boot-test-123"}\n\n');

  await reader.cancel();
  assertEquals(hub.clientCount, 0);
  hub.closeAll();
});

Deno.test("LiveReloadHub: broadcasts data: reload to multiple connected clients", async () => {
  const hub = new LiveReloadHub({ bootId: "boot-multi", keepAliveMs: false });

  const res1 = hub.createResponse(new Request("http://localhost:8000/hmr"));
  const res2 = hub.createResponse(new Request("http://localhost:8000/hmr"));
  assertEquals(hub.clientCount, 2);

  const reader1 = res1.body!.getReader();
  const reader2 = res2.body!.getReader();

  // Drain initial connected events
  await readUntil(reader1, "boot-multi");
  await readUntil(reader2, "boot-multi");

  // Broadcast reload
  const delivered = hub.broadcastReload();
  assertEquals(delivered, 2);

  const [chunk1, chunk2] = await Promise.all([
    readChunk(reader1),
    readChunk(reader2),
  ]);
  assertEquals(chunk1, "data: reload\n\n");
  assertEquals(chunk2, "data: reload\n\n");

  await reader1.cancel();
  assertEquals(hub.clientCount, 1);

  // Remaining client still receives reload
  assertEquals(hub.broadcastReload(), 1);
  const chunk2Again = await readChunk(reader2);
  assertEquals(chunk2Again, "data: reload\n\n");

  await reader2.cancel();
  assertEquals(hub.clientCount, 0);
  hub.closeAll();
});

Deno.test("LiveReloadHub: cleans up client on AbortSignal disconnect", async () => {
  const hub = new LiveReloadHub({ keepAliveMs: false });
  const ac = new AbortController();
  const req = new Request("http://localhost:8000/hmr", { signal: ac.signal });

  const res = hub.createResponse(req);
  assertEquals(hub.clientCount, 1);

  const reader = res.body!.getReader();
  await readUntil(reader, hub.bootId);

  ac.abort();
  assertEquals(hub.clientCount, 0);
  assertEquals(hub.broadcastReload(), 0);

  // Reader finishes cleanly
  const finalRead = await reader.read();
  assertEquals(finalRead.done, true);
  hub.closeAll();
});

Deno.test("LiveReloadHub: generates unique bootId per instance", () => {
  const a = new LiveReloadHub({ keepAliveMs: false });
  const b = new LiveReloadHub({ keepAliveMs: false });
  assert(a.bootId.length > 0);
  assertNotEquals(a.bootId, b.bootId);
});

// =============================================================================
// Script Builder & HTML Injector Tests
// =============================================================================

Deno.test("injectLiveReloadScript: injects before closing </body> (case-insensitive, last match)", () => {
  const html =
    "<!DOCTYPE html><html><body><p>Hello</p><script>var s='</body>';</script></BODY></html>";
  const result = injectLiveReloadScript(html);

  const scriptIdx = result.indexOf("data-alexi-live-reload");
  const lastBodyIdx = result.lastIndexOf("</BODY>");
  assert(scriptIdx !== -1, "Script should be injected");
  assert(scriptIdx < lastBodyIdx, "Script should appear before final </BODY>");
  assert(
    result.indexOf("var s='</body>';") < scriptIdx,
    "Earlier literal </body> inside inline code should not be split",
  );

  // Idempotent — calling twice does not double-inject
  const twice = injectLiveReloadScript(result);
  assertEquals(twice, result);
});

Deno.test("injectLiveReloadScript: leaves HTML snippets without </body> unchanged", () => {
  const fragment = "<div class='card'><p>Partial</p></div>";
  assertEquals(injectLiveReloadScript(fragment), fragment);
});

Deno.test("buildLiveReloadScript: connects to EventSource, tracks bootId, and updates controlling Service Worker", () => {
  const script = buildLiveReloadScript("/hmr");
  assertStringIncludes(script, 'new EventSource("/hmr")');
  assertStringIncludes(script, "bootId");
  assertStringIncludes(script, "serviceWorker");
  assertStringIncludes(script, "reg.update()");
  assertStringIncludes(script, "window.location.reload()");
});

// =============================================================================
// liveReloadMiddleware Tests
// =============================================================================

Deno.test("liveReloadMiddleware: injects script on 200 text/html responses and removes stale Content-Length", async () => {
  const html = "<!DOCTYPE html><html><body><h1>Hi</h1></body></html>";
  const app = new Application({
    urls: [
      path(
        "",
        () =>
          new Response(html, {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Content-Length": String(new TextEncoder().encode(html).length),
            },
          }),
      ),
    ],
    middleware: [liveReloadMiddleware()],
  });

  const res = await app.handler(new Request("http://localhost:8000/"));
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Content-Length"), null);
  const body = await res.text();
  assertStringIncludes(body, "data-alexi-live-reload");
  assert(body.indexOf("data-alexi-live-reload") < body.indexOf("</body>"));
});

Deno.test("liveReloadMiddleware: injects script on 404 and 500 text/html error pages", async () => {
  const app = new Application({
    urls: [
      path(
        "not-found/",
        () =>
          new Response("<html><body><h1>404</h1></body></html>", {
            status: 404,
            headers: { "Content-Type": "text/html" },
          }),
      ),
      path(
        "server-error/",
        () =>
          new Response("<html><body><h1>500</h1></body></html>", {
            status: 500,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          }),
      ),
    ],
    middleware: [liveReloadMiddleware()],
  });

  const res404 = await app.handler(
    new Request("http://localhost:8000/not-found/"),
  );
  assertEquals(res404.status, 404);
  assertStringIncludes(await res404.text(), "data-alexi-live-reload");

  const res500 = await app.handler(
    new Request("http://localhost:8000/server-error/"),
  );
  assertEquals(res500.status, 500);
  assertStringIncludes(await res500.text(), "data-alexi-live-reload");
});

Deno.test("liveReloadMiddleware: skips HTMX partial requests (HX-Request: true)", async () => {
  const html = "<html><body><div>partial</div></body></html>";
  const app = new Application({
    urls: [
      path(
        "fragment/",
        () =>
          new Response(html, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          }),
      ),
    ],
    middleware: [liveReloadMiddleware()],
  });

  const res = await app.handler(
    new Request("http://localhost:8000/fragment/", {
      headers: { "HX-Request": "true" },
    }),
  );
  assertEquals(await res.text(), html);
});

Deno.test("liveReloadMiddleware: skips JSON, text/event-stream, binary, and plain text responses", async () => {
  const hub = new LiveReloadHub({ keepAliveMs: false });
  const app = new Application({
    urls: [
      path("api/", () => Response.json({ html: "<body>hello</body>" })),
      path("hmr", (req) => hub.createResponse(req)),
      path(
        "bin/",
        () =>
          new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            headers: { "Content-Type": "application/octet-stream" },
          }),
      ),
      path(
        "txt/",
        () =>
          new Response("<body>plain</body>", {
            headers: { "Content-Type": "text/plain" },
          }),
      ),
    ],
    middleware: [liveReloadMiddleware()],
  });

  const jsonRes = await app.handler(new Request("http://localhost:8000/api/"));
  const jsonText = await jsonRes.text();
  assertEquals(jsonText.includes("data-alexi-live-reload"), false);

  const sseRes = await app.handler(new Request("http://localhost:8000/hmr"));
  assertStringIncludes(
    sseRes.headers.get("Content-Type") ?? "",
    "text/event-stream",
  );
  const sseReader = sseRes.body!.getReader();
  const sseChunk = await readUntil(sseReader, hub.bootId);
  assertEquals(sseChunk.includes("data-alexi-live-reload"), false);
  await sseReader.cancel();

  const binRes = await app.handler(new Request("http://localhost:8000/bin/"));
  assertEquals(
    new Uint8Array(await binRes.arrayBuffer()),
    new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  );

  const txtRes = await app.handler(new Request("http://localhost:8000/txt/"));
  assertEquals(await txtRes.text(), "<body>plain</body>");

  hub.closeAll();
});

Deno.test("liveReloadMiddleware: skips 101, 204, and 3xx redirect responses", async () => {
  const MwClass = liveReloadMiddleware();

  // Synthetic 101 WebSocket upgrade response
  const fake101 = {
    status: 101,
    statusText: "Switching Protocols",
    headers: new Headers({ "Content-Type": "text/html" }),
    body: null,
  } as unknown as Response;
  const mw101 = new MwClass(() => Promise.resolve(fake101));
  const res101 = await mw101.call(new Request("http://localhost:8000/ws"));
  assertEquals(res101, fake101);

  // 204 No Content
  const res204Orig = new Response(null, { status: 204 });
  const mw204 = new MwClass(() => Promise.resolve(res204Orig));
  const res204 = await mw204.call(new Request("http://localhost:8000/empty"));
  assertEquals(res204, res204Orig);

  // 302 Redirect with HTML body
  const redirectHtml = "<html><body>Redirecting...</body></html>";
  const res302Orig = new Response(redirectHtml, {
    status: 302,
    headers: {
      Location: "/next/",
      "Content-Type": "text/html",
    },
  });
  const mw302 = new MwClass(() => Promise.resolve(res302Orig));
  const res302 = await mw302.call(new Request("http://localhost:8000/old"));
  assertEquals(res302.status, 302);
  assertEquals(await res302.text(), redirectHtml);
});

Deno.test("liveReloadMiddleware: skips injection when disabled (enabled: false)", async () => {
  const html = "<!DOCTYPE html><html><body><h1>Prod</h1></body></html>";
  const app = new Application({
    urls: [
      path(
        "",
        () =>
          new Response(html, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          }),
      ),
    ],
    middleware: [liveReloadMiddleware({ enabled: false })],
  });

  const res = await app.handler(new Request("http://localhost:8000/"));
  assertEquals(await res.text(), html);
});
