import { assertEquals, assertStringIncludes } from "@std/assert";
import { Application } from "../../application.ts";
import { path } from "../../urls/mod.ts";
import { getRequestContext, setRequestContext } from "../../http/mod.ts";
import type { RequestContext } from "../../http/mod.ts";
import {
  CorsMiddleware,
  CsrfViewMiddleware,
  loggingMiddleware,
  securityMiddleware,
} from "../../middleware/mod.ts";
import { MemorySessionBackend, SessionMiddleware } from "../../sessions/mod.ts";
import { MessageMiddleware } from "../../messages/mod.ts";
import { CacheMiddleware, MemoryCache } from "../../cache/mod.ts";
import { BaseMiddleware } from "../../middleware/types.ts";
import { WebSocketView } from "./websocket_view.ts";
import type {
  WebSocketContext,
  WebSocketUpgradeOptions,
  WebSocketUpgradeResult,
} from "./websocket_view.ts";

// =============================================================================
// Test Helpers
// =============================================================================

/** Minimal EventTarget-backed mock socket for unit testing lifecycle hooks. */
class MockWebSocket extends EventTarget {
  readonly sent: Array<string | ArrayBuffer | Blob> = [];
  readyState = 1;
  send(data: string | ArrayBuffer | Blob): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code: 1000, reason: "ok" }));
  }
}

// =============================================================================
// Unit Tests: HTTP Semantics, Fallbacks, Auth & Permissions
// =============================================================================

Deno.test("WebSocketView: rejects non-GET methods with 405 Method Not Allowed", async () => {
  class EchoWsView extends WebSocketView {}

  const view = EchoWsView.asView();
  const res = await view(
    new Request("http://localhost/ws/", { method: "POST" }),
    {},
  );

  assertEquals(res.status, 405);
  assertEquals(res.headers.get("Allow"), "GET");
});

Deno.test("WebSocketView: returns 426 Upgrade Required for plain GET without Upgrade header", async () => {
  class EchoWsView extends WebSocketView {}

  const view = EchoWsView.asView();
  const res = await view(new Request("http://localhost/ws/"), {});

  assertEquals(res.status, 426);
  assertEquals(res.headers.get("Upgrade"), "websocket");
  assertEquals(res.headers.get("Connection"), "Upgrade");
});

Deno.test("WebSocketView: returns 400 Bad Request for malformed WebSocket upgrade headers", async () => {
  class EchoWsView extends WebSocketView {}

  const view = EchoWsView.asView();
  const res = await view(
    new Request("http://localhost/ws/", {
      headers: { Upgrade: "websocket" },
    }),
    {},
  );

  assertEquals(res.status, 400);
});

Deno.test("WebSocketView: gracefully returns 501 Not Implemented when Deno.upgradeWebSocket is unavailable", async () => {
  class UnsupportedRuntimeWsView extends WebSocketView {
    protected override isWebSocketSupported(): boolean {
      return false;
    }
  }

  const view = UnsupportedRuntimeWsView.asView();
  const res = await view(
    new Request("http://localhost/ws/", {
      headers: { Upgrade: "websocket", Connection: "Upgrade" },
    }),
    {},
  );

  assertEquals(res.status, 501);
  assertStringIncludes(await res.text(), "not supported");
});

Deno.test("WebSocketView: returns 501 when upgradeWebSocket() returns null", async () => {
  class NullUpgradeWsView extends WebSocketView {
    protected override upgradeWebSocket(): WebSocketUpgradeResult | null {
      return null;
    }
  }

  const view = NullUpgradeWsView.asView();
  const res = await view(
    new Request("http://localhost/ws/", {
      headers: { Upgrade: "websocket", Connection: "Upgrade" },
    }),
    {},
  );

  assertEquals(res.status, 501);
});

Deno.test("WebSocketView: loginRequired rejects anonymous requests with 401 and allows RequestContext user", async () => {
  let connectedUserEmail: string | undefined;

  class AuthWsView extends WebSocketView {
    override loginRequired = true;

    protected override upgradeWebSocket(): WebSocketUpgradeResult {
      const mockSocket = new MockWebSocket();
      queueMicrotask(() => mockSocket.dispatchEvent(new Event("open")));
      return {
        socket: mockSocket as unknown as WebSocket,
        response: new Response(null, { status: 200 }),
      };
    }

    override onConnect(_socket: WebSocket, context: WebSocketContext): void {
      connectedUserEmail = context.requestContext.user?.email;
    }
  }

  const view = AuthWsView.asView();

  // Anonymous -> 401
  const anonReq = new Request("http://localhost/ws/", {
    headers: { Upgrade: "websocket", Connection: "Upgrade" },
  });
  const anonRes = await view(anonReq, {});
  assertEquals(anonRes.status, 401);

  // Authenticated via RequestContext -> allowed
  const authReq = new Request("http://localhost/ws/", {
    headers: { Upgrade: "websocket", Connection: "Upgrade" },
  });
  setRequestContext(authReq, { user: { id: 7, email: "alice@example.com" } });
  const authRes = await view(authReq, {});
  assertEquals(authRes.status, 200);
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(connectedUserEmail, "alice@example.com");
});

Deno.test("WebSocketView: supports custom authenticate() and hasPermission() hooks via RequestContext", async () => {
  const seenParams: Record<string, string>[] = [];

  class AdminRoomWsView extends WebSocketView {
    override loginRequired = true;

    protected override authenticate(request: Request): boolean {
      const token = new URL(request.url).searchParams.get("token");
      if (token === "admin-token") {
        setRequestContext(request, {
          user: { id: 1, email: "admin@example.com", isAdmin: true },
        });
        return true;
      }
      if (token === "user-token") {
        setRequestContext(request, {
          user: { id: 2, email: "user@example.com", isAdmin: false },
        });
        return true;
      }
      return false;
    }

    protected override hasPermission(
      _request: Request,
      params: Record<string, string>,
      context: RequestContext,
    ): boolean {
      seenParams.push(params);
      return Boolean(context.user?.isAdmin && params.room === "ops");
    }

    protected override upgradeWebSocket(): WebSocketUpgradeResult {
      return {
        socket: new MockWebSocket() as unknown as WebSocket,
        response: new Response(null, { status: 200 }),
      };
    }
  }

  const view = AdminRoomWsView.asView();
  const wsHeaders = { Upgrade: "websocket", Connection: "Upgrade" };

  // Missing/invalid token -> 401
  const r401 = await view(
    new Request("http://localhost/ws/ops/", { headers: wsHeaders }),
    { room: "ops" },
  );
  assertEquals(r401.status, 401);

  // Valid non-admin token -> 403
  const r403 = await view(
    new Request("http://localhost/ws/ops/?token=user-token", {
      headers: wsHeaders,
    }),
    { room: "ops" },
  );
  assertEquals(r403.status, 403);

  // Valid admin token, wrong room -> 403
  const r403Room = await view(
    new Request("http://localhost/ws/general/?token=admin-token", {
      headers: wsHeaders,
    }),
    { room: "general" },
  );
  assertEquals(r403Room.status, 403);

  // Valid admin token, allowed room -> upgraded
  const rOk = await view(
    new Request("http://localhost/ws/ops/?token=admin-token", {
      headers: wsHeaders,
    }),
    { room: "ops" },
  );
  assertEquals(rOk.status, 200);
  assertEquals(seenParams.length, 3);
});

Deno.test("WebSocketView: supports asView() initkwargs and custom Response returns from auth/permission hooks", async () => {
  class CustomResponseWsView extends WebSocketView {
    protected override authenticate(request: Request): boolean | Response {
      if (new URL(request.url).searchParams.get("customAuth") === "1") {
        return Response.json({ detail: "Token expired" }, { status: 401 });
      }
      return true;
    }

    protected override hasPermission(request: Request): boolean | Response {
      if (new URL(request.url).searchParams.get("customPerm") === "1") {
        return Response.json({ detail: "Room locked" }, { status: 403 });
      }
      return true;
    }
  }

  const view = CustomResponseWsView.asView({ loginRequired: true });
  const wsHeaders = { Upgrade: "websocket", Connection: "Upgrade" };

  // Custom Response from authenticate()
  const authRes = await view(
    new Request("http://localhost/ws/?customAuth=1", { headers: wsHeaders }),
    {},
  );
  assertEquals(authRes.status, 401);
  assertEquals(await authRes.json(), { detail: "Token expired" });

  // loginRequired via asView() initkwargs rejects anonymous request
  const anonRes = await view(
    new Request("http://localhost/ws/", { headers: wsHeaders }),
    {},
  );
  assertEquals(anonRes.status, 401);

  // Custom Response from hasPermission() when authenticated
  const permReq = new Request("http://localhost/ws/?customPerm=1", {
    headers: wsHeaders,
  });
  setRequestContext(permReq, { user: { id: 1, email: "a@b.com" } });
  const permRes = await view(permReq, {});
  assertEquals(permRes.status, 403);
  assertEquals(await permRes.json(), { detail: "Room locked" });
});

Deno.test("WebSocketView: SecurityMiddleware treats wss:// and X-Forwarded-Proto: wss as secure under sslRedirect", async () => {
  const SecMW = securityMiddleware({
    allowedHosts: ["example.com"],
    sslRedirect: true,
  });

  const mw = new SecMW(async () => new Response("ok", { status: 200 }));

  const wssRes = await mw.call(new Request("wss://example.com/ws/"));
  assertEquals(wssRes.status, 200);

  const fwdWssRes = await mw.call(
    new Request("http://example.com/ws/", {
      headers: { "X-Forwarded-Proto": "wss" },
    }),
  );
  assertEquals(fwdWssRes.status, 200);

  const plainRes = await mw.call(new Request("http://example.com/ws/"));
  assertEquals(plainRes.status, 301);
});

Deno.test("WebSocketView: dispatches onConnect, onMessage, onClose, and catches hook errors in onError", async () => {
  const mockSocket = new MockWebSocket();
  const events: string[] = [];
  let capturedUpgradeOptions: WebSocketUpgradeOptions | undefined;

  class LifecycleWsView extends WebSocketView {
    override protocols = ["chat.v2", "chat.v1"];
    override idleTimeout = 30;

    protected override upgradeWebSocket(
      _request: Request,
      options?: WebSocketUpgradeOptions,
    ): WebSocketUpgradeResult {
      capturedUpgradeOptions = options;
      return {
        socket: mockSocket as unknown as WebSocket,
        response: new Response(null, { status: 200 }),
      };
    }

    override onConnect(_socket: WebSocket, context: WebSocketContext): void {
      events.push(`connect:${context.params.room}:${context.protocol}`);
    }

    override async onMessage(
      socket: WebSocket,
      data: string | ArrayBuffer | Blob,
    ): Promise<void> {
      if (data === "boom") {
        throw new Error("handler exploded");
      }
      events.push(`msg:${data}`);
      socket.send(`ack:${data}`);
    }

    override onClose(_socket: WebSocket, event: CloseEvent): void {
      events.push(`close:${event.code}`);
    }

    override onError(_socket: WebSocket, event: Event | ErrorEvent): void {
      const msg = "message" in event ? event.message : "unknown";
      events.push(`error:${msg}`);
    }
  }

  const view = LifecycleWsView.asView();
  const res = await view(
    new Request("http://localhost/ws/lobby/", {
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Protocol": "chat.v1, chat.v2",
      },
    }),
    { room: "lobby" },
  );
  assertEquals(res.status, 200);
  assertEquals(capturedUpgradeOptions, {
    protocol: "chat.v1",
    idleTimeout: 30,
  });

  mockSocket.dispatchEvent(new Event("open"));
  mockSocket.dispatchEvent(new MessageEvent("message", { data: "hello" }));
  mockSocket.dispatchEvent(new MessageEvent("message", { data: "boom" }));
  // Allow async onMessage rejection to route into onError before closing.
  await new Promise((r) => setTimeout(r, 0));
  mockSocket.close();

  await new Promise((r) => setTimeout(r, 15));

  assertEquals(events, [
    "connect:lobby:chat.v1",
    "msg:hello",
    "error:handler exploded",
    "close:1000",
  ]);
  assertEquals(mockSocket.sent, ["ack:hello"]);
});

// =============================================================================
// End-to-End Integration Tests (Deno.serve + Application + Middleware + WebSocket)
// =============================================================================

Deno.test("WebSocketView: end-to-end Deno.serve + Application + full middleware stack preserves 101 Switching Protocols", async () => {
  const logs: string[] = [];
  const serverEvents: string[] = [];
  const sessionStore = new MemorySessionBackend();
  const cache = new MemoryCache();

  // Simple auth middleware attaching RequestContext.user from query param or header
  class TestAuthMiddleware extends BaseMiddleware {
    override async call(request: Request): Promise<Response> {
      const user = new URL(request.url).searchParams.get("user");
      if (user) {
        setRequestContext(request, {
          user: { id: 99, email: `${user}@example.com` },
        });
      }
      return await this.getResponse(request);
    }
  }

  class RoomWsView extends WebSocketView {
    override loginRequired = true;
    override protocols = ["alexi.v1", "alexi.v2"];

    override onConnect(socket: WebSocket, context: WebSocketContext): void {
      const email = getRequestContext(context.request).user?.email;
      serverEvents.push(`open:${context.params.room}:${email}`);
      socket.send(
        JSON.stringify({
          type: "welcome",
          room: context.params.room,
          user: email,
          protocol: context.protocol,
        }),
      );
    }

    override onMessage(
      socket: WebSocket,
      data: string | ArrayBuffer | Blob,
      context: WebSocketContext,
    ): void {
      if (typeof data === "string") {
        serverEvents.push(`text:${data}`);
        socket.send(`${context.params.room}:${data}`);
      } else if (data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(data);
        serverEvents.push(`bin:${bytes.length}`);
        // Echo reversed bytes
        socket.send(new Uint8Array([...bytes].reverse()));
      }
    }

    override onClose(_socket: WebSocket, event: CloseEvent): void {
      serverEvents.push(`close:${event.code}`);
    }
  }

  const app = new Application({
    urls: [
      path("ws/rooms/:room/", RoomWsView.asView(), { name: "ws-room" }),
    ],
    middleware: [
      securityMiddleware({ allowedHosts: ["127.0.0.1", "localhost"] }),
      CorsMiddleware,
      loggingMiddleware({ colors: false, logger: (m) => logs.push(m) }),
      CsrfViewMiddleware,
      SessionMiddleware.configure({ store: sessionStore }),
      MessageMiddleware,
      CacheMiddleware.configure({ cache, timeout: 60 }),
      TestAuthMiddleware,
    ],
  });

  const serverAc = new AbortController();
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", signal: serverAc.signal, onListen() {} },
    app.handler,
  );

  try {
    const port = (server.addr as Deno.NetAddr).port;

    // 1. Unauthenticated HTTP request to WS route -> 401
    const unauthRes = await fetch(`http://127.0.0.1:${port}/ws/rooms/general/`);
    assertEquals(unauthRes.status, 401);
    await unauthRes.body?.cancel();

    // 2. Authenticated real WebSocket connection through ALL middleware!
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/rooms/general/?user=ada`,
      ["alexi.v2", "alexi.v1"],
    );
    ws.binaryType = "arraybuffer";

    const received: Array<string | number[]> = [];

    await new Promise<void>((resolve, reject) => {
      ws.onerror = (e) => reject(new Error(`WebSocket client error: ${e}`));
      ws.onmessage = (event) => {
        if (typeof event.data === "string") {
          received.push(event.data);
          if (received.length === 1) {
            ws.send("ping");
          } else if (received.length === 2) {
            ws.send(new Uint8Array([1, 2, 3, 4]));
          }
        } else if (event.data instanceof ArrayBuffer) {
          received.push([...new Uint8Array(event.data)]);
          ws.close(1000, "done");
        }
      };
      ws.onclose = () => resolve();
    });

    // Wait briefly for server close handler
    await new Promise((r) => setTimeout(r, 20));

    assertEquals(ws.protocol, "alexi.v2");
    assertEquals(JSON.parse(received[0] as string), {
      type: "welcome",
      room: "general",
      user: "ada@example.com",
      protocol: "alexi.v2",
    });
    assertEquals(received[1], "general:ping");
    assertEquals(received[2], [4, 3, 2, 1]);

    assertEquals(serverEvents, [
      "open:general:ada@example.com",
      "text:ping",
      "bin:4",
      "close:1000",
    ]);

    // LoggingMiddleware logged 101 Switching Protocols cleanly
    assertEquals(
      logs.some((line) => line.includes("101 Switching Protocols")),
      true,
    );
  } finally {
    serverAc.abort();
    await server.finished;
  }
});
