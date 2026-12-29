import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { Application } from "../application.ts";
import { path } from "../urls/mod.ts";
import {
  CorsMiddleware,
  CsrfViewMiddleware,
  loggingMiddleware,
  securityMiddleware,
} from "../middleware/mod.ts";
import { CacheMiddleware, MemoryCache } from "../cache/mod.ts";
import {
  EventStreamResponse,
  formatServerSentEvent,
  formatSseComment,
  sseResponse,
} from "./mod.ts";
import type { EventStreamController } from "./mod.ts";

// =============================================================================
// Wire-Format Helpers
// =============================================================================

Deno.test("SSE: formatServerSentEvent handles plain string and multiline data", () => {
  assertEquals(formatServerSentEvent("hello"), "data: hello\n\n");
  assertEquals(
    formatServerSentEvent("line1\nline2\r\nline3\rline4"),
    "data: line1\ndata: line2\ndata: line3\ndata: line4\n\n",
  );
  assertEquals(formatServerSentEvent({ data: "" }), "data: \n\n");
});

Deno.test("SSE: formatServerSentEvent formats id, event, retry, comment, and JSON data", () => {
  const frame = formatServerSentEvent({
    comment: "meta note",
    id: 42,
    event: "metric",
    retry: 3000,
    data: { cpu: 0.75, ok: true },
  });

  assertEquals(
    frame,
    ': meta note\nid: 42\nevent: metric\nretry: 3000\ndata: {"cpu":0.75,"ok":true}\n\n',
  );

  assertEquals(formatServerSentEvent({ data: 0 }), "data: 0\n\n");
  assertEquals(formatServerSentEvent({ data: false }), "data: false\n\n");
  assertEquals(formatServerSentEvent({ data: null }), "data: null\n\n");
  assertEquals(formatServerSentEvent({ data: undefined }), "data: \n\n");
  assertEquals(formatServerSentEvent({ data: Symbol("s") }), "data: \n\n");
});

Deno.test("SSE: formatServerSentEvent strips newlines and nulls from event/id fields", () => {
  const frame = formatServerSentEvent({
    id: "1\n2\r\n3\0",
    event: "alert\ndata: forged",
    data: "safe",
  });

  assertEquals(frame, "id: 123\nevent: alertdata: forged\ndata: safe\n\n");
});

Deno.test("SSE: formatSseComment handles empty, single-line, and multiline comments", () => {
  assertEquals(formatSseComment(), ":\n\n");
  assertEquals(formatSseComment("keep-alive"), ": keep-alive\n\n");
  assertEquals(formatSseComment("a\nb"), ": a\n: b\n\n");
});

// =============================================================================
// Headers, Status & Zero-Leak Idle Construction
// =============================================================================

Deno.test("SSE: EventStreamResponse sets standard SSE headers and preserves custom headers", () => {
  // Intentionally do not read res.body to verify no timer leaks on idle creation.
  const res = new EventStreamResponse(
    async function* () {
      yield "hi";
    }(),
    {
      status: 200,
      headers: { "X-Custom": "yes" },
      keepAliveMs: 25,
    },
  );

  assertEquals(res.status, 200);
  assertEquals(
    res.headers.get("Content-Type"),
    "text/event-stream; charset=utf-8",
  );
  assertEquals(res.headers.get("Cache-Control"), "no-cache");
  assertEquals(res.headers.get("X-Accel-Buffering"), "no");
  assertEquals(res.headers.get("X-Custom"), "yes");
});

// =============================================================================
// Iterable & Push-Based Sources
// =============================================================================

Deno.test("SSE: sseResponse streams AsyncIterable events and closes cleanly", async () => {
  async function* events() {
    yield { id: "1", event: "start", data: { step: 1 } };
    yield "plain text";
    yield { id: "2", event: "end", data: "done", retry: 5000 };
  }

  const res = sseResponse(events(), { keepAliveMs: false });
  const body = await res.text();

  assertEquals(
    body,
    'id: 1\nevent: start\ndata: {"step":1}\n\n' +
      "data: plain text\n\n" +
      "id: 2\nevent: end\nretry: 5000\ndata: done\n\n",
  );
});

Deno.test("SSE: sseResponse streams synchronous Iterable events", async () => {
  const res = sseResponse(
    [{ event: "a", data: "one" }, { event: "b", data: "two" }],
    { keepAliveMs: false, retry: 2500 },
  );

  const body = await res.text();
  assertEquals(
    body,
    "retry: 2500\n\nevent: a\ndata: one\n\nevent: b\ndata: two\n\n",
  );
});

Deno.test("SSE: sseResponse supports push-based setupFn with send, comment, close, and cleanup", async () => {
  let cleanedUp = false;
  let closedCallbackCalled = false;
  let sendAfterCloseResult = true;

  const res = sseResponse(
    (stream: EventStreamController) => {
      stream.comment("hello");
      stream.send({ id: 1, event: "ping", data: { n: 1 } });
      stream.close();
      sendAfterCloseResult = stream.send("ignored");
      return () => {
        cleanedUp = true;
      };
    },
    {
      keepAliveMs: false,
      onClose: () => {
        closedCallbackCalled = true;
      },
    },
  );

  const body = await res.text();
  assertEquals(body, ': hello\n\nid: 1\nevent: ping\ndata: {"n":1}\n\n');
  assertEquals(sendAfterCloseResult, false);
  assertEquals(cleanedUp, true);
  assertEquals(closedCallbackCalled, true);
});

// =============================================================================
// Keep-Alive Heartbeats
// =============================================================================

Deno.test("SSE: emits automatic keep-alive heartbeats and clears interval on close", async () => {
  const res = sseResponse(
    (stream) => {
      const timer = setTimeout(() => {
        stream.send({ event: "done", data: "ok" });
        stream.close();
      }, 95);
      return () => clearTimeout(timer);
    },
    { keepAliveMs: 30, keepAliveComment: "hb" },
  );

  const body = await res.text();
  assertStringIncludes(body, ": hb\n\n");
  assertStringIncludes(body, "event: done\ndata: ok\n\n");
});

// =============================================================================
// Abort & Disconnect Cleanup
// =============================================================================

Deno.test("SSE: pre-aborted signal closes stream immediately without invoking setupFn", async () => {
  const ac = new AbortController();
  ac.abort("already disconnected");

  let setupCalled = false;
  const res = sseResponse(
    () => {
      setupCalled = true;
    },
    { signal: ac.signal, keepAliveMs: 20 },
  );

  const body = await res.text();
  assertEquals(body, "");
  assertEquals(setupCalled, false);
});

Deno.test("SSE: mid-stream request.signal abort fires cleanup, controller.signal, and onClose", async () => {
  const ac = new AbortController();
  let signalAborted = false;
  let cleanupCalled = false;
  let onCloseCalled = false;

  const res = sseResponse(
    (stream) => {
      stream.signal.addEventListener("abort", () => {
        signalAborted = true;
      });
      stream.send({ data: "first" });
      return () => {
        cleanupCalled = true;
      };
    },
    {
      signal: ac.signal,
      keepAliveMs: 50,
      onClose: () => {
        onCloseCalled = true;
      },
    },
  );

  const reader = res.body!.getReader();
  const decoder = new TextDecoder();

  const first = await reader.read();
  assertEquals(first.done, false);
  assertEquals(decoder.decode(first.value), "data: first\n\n");

  ac.abort();

  const end = await reader.read();
  assertEquals(end.done, true);
  assertEquals(signalAborted, true);
  assertEquals(cleanupCalled, true);
  assertEquals(onCloseCalled, true);
});

Deno.test("SSE: AsyncIterable generator runs finally block when aborted or cancelled", async () => {
  let finallyRan = false;

  async function* infiniteStream() {
    try {
      yield { id: 1, data: "one" };
      // Block until cancelled
      await new Promise<void>(() => {});
    } finally {
      finallyRan = true;
    }
  }

  const res = sseResponse(infiniteStream(), { keepAliveMs: 50 });
  const reader = res.body!.getReader();
  const first = await reader.read();
  assertEquals(new TextDecoder().decode(first.value), "id: 1\ndata: one\n\n");

  await reader.cancel();
  // Allow microtasks for iterator.return() to run finally
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(finallyRan, true);
});

Deno.test("SSE: async setupFn returning cleanup after close still invokes cleanup", async () => {
  let cleanupCalled = false;
  const ac = new AbortController();

  const res = sseResponse(
    async (stream) => {
      stream.send("init");
      await new Promise((r) => setTimeout(r, 25));
      return () => {
        cleanupCalled = true;
      };
    },
    { signal: ac.signal, keepAliveMs: false },
  );

  const reader = res.body!.getReader();
  await reader.read();
  ac.abort();
  await reader.read();
  await new Promise((r) => setTimeout(r, 40));

  assertEquals(cleanupCalled, true);
});

Deno.test("SSE: errors thrown in AsyncIterable surface on stream read", async () => {
  async function* failing() {
    yield "ok";
    throw new Error("stream boom");
  }

  const res = sseResponse(failing(), { keepAliveMs: false });
  await assertRejects(() => res.text(), Error, "stream boom");
});

// =============================================================================
// Full HTTP Integration with Application & Middleware Stack
// =============================================================================

Deno.test("SSE: integration with Deno.serve, Application, and standard middleware stack", async () => {
  const logs: string[] = [];
  const cache = new MemoryCache();

  const app = new Application({
    urls: [
      path("events/:channel/", (request, params) => {
        return sseResponse(
          async function* () {
            yield {
              id: 1,
              event: "joined",
              data: { channel: params.channel },
            };
            await new Promise((r) => setTimeout(r, 15));
            yield {
              id: 2,
              event: "message",
              data: "hello from alexi",
            };
          }(),
          { request, keepAliveMs: false },
        );
      }),
    ],
    middleware: [
      securityMiddleware({ allowedHosts: ["127.0.0.1", "localhost"] }),
      CorsMiddleware,
      loggingMiddleware({ colors: false, logger: (m) => logs.push(m) }),
      CsrfViewMiddleware,
      CacheMiddleware.configure({ cache, timeout: 60 }),
    ],
  });

  const serverAc = new AbortController();
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", signal: serverAc.signal, onListen() {} },
    app.handler,
  );

  try {
    const port = (server.addr as Deno.NetAddr).port;
    const res = await fetch(`http://127.0.0.1:${port}/events/news/`, {
      headers: { Origin: "http://example.com" },
    });

    assertEquals(res.status, 200);
    assertEquals(
      res.headers.get("Content-Type"),
      "text/event-stream; charset=utf-8",
    );
    assertEquals(res.headers.get("Cache-Control"), "no-cache");
    assertEquals(res.headers.get("Access-Control-Allow-Origin"), "*");
    assertEquals(res.headers.get("X-Content-Type-Options"), "nosniff");

    const text = await res.text();
    assertEquals(
      text,
      'id: 1\nevent: joined\ndata: {"channel":"news"}\n\n' +
        "id: 2\nevent: message\ndata: hello from alexi\n\n",
    );

    // Ensure CacheMiddleware did NOT cache the SSE stream
    assertEquals(await cache.get("events/news/"), null);
    assertEquals(logs.some((l) => l.includes("← 200 OK")), true);
  } finally {
    serverAc.abort();
    await server.finished;
  }
});
