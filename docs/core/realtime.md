# Real-Time: Server-Sent Events (SSE) & WebSockets

Alexi provides first-class real-time primitives in `@alexi/core/http` and
`@alexi/core/views`, built directly on Web Standard Streams and
`Deno.upgradeWebSocket()`. They integrate seamlessly with Alexi's URL router,
`RequestContext`, and middleware stack with zero external dependencies.

- **Server-Sent Events (`@alexi/core/http`)** — `EventStreamResponse` and
  `sseResponse()`, 100% isomorphic across Deno, Deno Deploy, and browser Service
  Workers.
- **WebSockets (`@alexi/core/views`)** — `WebSocketView` class-based view
  (`.asView()`) with lifecycle hooks, pre-upgrade auth/permission checks,
  subprotocol negotiation, and graceful `501 Not Implemented` fallback on
  runtimes without `Deno.upgradeWebSocket()`.

## Server-Sent Events (SSE)

Import `EventStreamResponse` or the `sseResponse()` helper from
`@alexi/core/http`:

```ts
import { EventStreamResponse, sseResponse } from "@alexi/core/http";
```

By default, every SSE response sets:

- `Content-Type: text/event-stream; charset=utf-8`
- `Cache-Control: no-cache`
- `X-Accel-Buffering: no` (disables proxy buffering in Nginx/reverse proxies)

Custom headers passed in `options.headers` are preserved and merged.

### Async Generator Source

Pass any `AsyncIterable` (or synchronous `Iterable`) yielding structured
`ServerSentEvent` objects or plain strings:

```ts
// src/myapp/views.ts
import { sseResponse } from "@alexi/core/http";

export function metricsStreamView(
  request: Request,
  params: Record<string, string>,
): Response {
  const lastEventId = request.headers.get("Last-Event-ID");

  return sseResponse(
    async function* () {
      let seq = lastEventId ? Number(lastEventId) : 0;

      while (!request.signal.aborted) {
        seq += 1;
        yield {
          id: seq,
          event: "metric",
          data: { channel: params.channel, seq, ts: Date.now() },
        };
        await new Promise((r) => setTimeout(r, 1000));
      }
    }(),
    { signal: request.signal, retry: 3000 },
  );
}
```

When a client disconnects or cancels the response body, the underlying
generator's `return()` method is called automatically so `try { ... } finally`
cleanup blocks always execute.

### Push-Based Setup Callback

For pub/sub channels, `BroadcastChannel`, or event emitters, pass a setup
callback receiving an `EventStreamController` and return an optional teardown
function:

```ts
import { EventStreamResponse } from "@alexi/core/http";
import type { EventStreamController } from "@alexi/core/http";

export function notificationsView(request: Request): Response {
  return new EventStreamResponse(
    (stream: EventStreamController) => {
      const channel = new BroadcastChannel("notifications");

      stream.send({ event: "connected", data: { ok: true } });

      channel.onmessage = (event) => {
        stream.send({ event: "notification", data: event.data });
      };

      // Invoked automatically on client disconnect, stream.close(), or cancel()
      return () => {
        channel.close();
      };
    },
    {
      request, // shorthand for { signal: request.signal }
      keepAliveMs: 15_000,
    },
  );
}
```

### Event Frame Format (`ServerSentEvent`)

| Property  | Type               | Wire Output     | Notes                                                                             |
| --------- | ------------------ | --------------- | --------------------------------------------------------------------------------- |
| `data`    | `unknown`          | `data: <line>`  | Strings split on `\r\n`/`\r`/`\n`; non-strings serialized via `JSON.stringify()`. |
| `event`   | `string`           | `event: <name>` | Newlines stripped to prevent frame injection.                                     |
| `id`      | `string \| number` | `id: <id>`      | Newlines and NUL bytes stripped; echoed by clients in `Last-Event-ID`.            |
| `retry`   | `number`           | `retry: <ms>`   | Reconnection delay in milliseconds (non-negative integer).                        |
| `comment` | `string`           | `: <text>`      | Emitted before event fields; ignored by `EventSource` clients.                    |

Low-level formatting helpers `formatServerSentEvent(input)` and
`formatSseComment(text?)` are also exported from `@alexi/core/http`.

### `EventStreamOptions`

| Option             | Type                    | Default        | Description                                                               |
| ------------------ | ----------------------- | -------------- | ------------------------------------------------------------------------- |
| `status`           | `number`                | `200`          | HTTP status code.                                                         |
| `statusText`       | `string`                | `undefined`    | Optional HTTP status text.                                                |
| `headers`          | `HeadersInit`           | `undefined`    | Extra HTTP headers merged with SSE defaults.                              |
| `signal`           | `AbortSignal`           | `undefined`    | Abort signal (typically `request.signal`) to close & clean up the stream. |
| `request`          | `Request`               | `undefined`    | Shorthand to link `request.signal` when `signal` is omitted.              |
| `keepAliveMs`      | `number \| false`       | `15000`        | Automatic keep-alive comment interval in ms (`false` or `0` disables).    |
| `keepAliveComment` | `string`                | `"keep-alive"` | Comment text sent on keep-alive heartbeats (`: keep-alive\n\n`).          |
| `retry`            | `number`                | `undefined`    | Initial `retry: <ms>` frame emitted when the stream opens.                |
| `onClose`          | `() => void \| Promise` | `undefined`    | Callback invoked once when the stream closes or disconnects.              |

### Routing SSE Views

Mount SSE views in `urls.ts` just like any other Alexi view:

```ts
import { path } from "@alexi/core/urls";
import { metricsStreamView, notificationsView } from "./views.ts";

export const urlpatterns = [
  path("events/:channel/", metricsStreamView, { name: "events-channel" }),
  path("notifications/stream/", notificationsView, { name: "notifications" }),
];
```

## WebSockets (`WebSocketView`)

`WebSocketView` is a Django-style class-based view in `@alexi/core/views` that
wraps `Deno.upgradeWebSocket()`. Mount it on any URL pattern with `.asView()` —
each connection gets its own fresh view instance.

```ts
// src/chat/views.ts
import { WebSocketView } from "@alexi/core/views";
import type { WebSocketContext } from "@alexi/core/views";
import type { RequestContext } from "@alexi/core/http";

export class ChatRoomView extends WebSocketView {
  override loginRequired = true;
  override protocols = ["chat.v2", "chat.v1"];
  override idleTimeout = 60;

  override hasPermission(
    _request: Request,
    params: Record<string, string>,
    context: RequestContext,
  ): boolean {
    return Boolean(context.user && params.room);
  }

  override onConnect(socket: WebSocket, context: WebSocketContext): void {
    socket.send(
      JSON.stringify({
        type: "joined",
        room: context.params.room,
        user: context.requestContext.user?.email,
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
      socket.send(`[${context.params.room}] ${data}`);
    }
  }

  override onClose(
    _socket: WebSocket,
    event: CloseEvent,
    context: WebSocketContext,
  ): void {
    console.log(`Disconnected from ${context.params.room} (${event.code})`);
  }

  override onError(
    _socket: WebSocket,
    event: Event | ErrorEvent,
    _context: WebSocketContext,
  ): void {
    console.error("WebSocket error:", event);
  }
}
```

Mount in `urls.ts`:

```ts
// src/chat/urls.ts
import { path } from "@alexi/core/urls";
import { ChatRoomView } from "./views.ts";

export const urlpatterns = [
  path("ws/chat/:room/", ChatRoomView.asView(), { name: "ws-chat" }),
];
```

You can also pass class attribute overrides via `asView()`, e.g.
`ChatRoomView.asView({ loginRequired: false, idleTimeout: 120 })`.

### Request & Upgrade Lifecycle

When a request hits a `WebSocketView`:

1. **Method check** — Only `GET` is allowed (other methods receive
   `405 Method Not Allowed`).
2. **`authenticate(request, params)`** — Optional hook to resolve a user (for
   example from a `?token=` query parameter, since browser `new WebSocket()`
   cannot send custom `Authorization` headers) and attach it with
   `setRequestContext(request, { user })`. Return `false` for `401`, or a custom
   `Response` to short-circuit.
3. **`loginRequired`** — If `true` and neither `requestContext.user` nor
   `requestContext.userInstance` is present, returns `401 Unauthorized`.
4. **`hasPermission(request, params, requestContext)`** — Return `false` for
   `403 Forbidden`, or a custom `Response` to short-circuit.
5. **Runtime support check** — If `Deno.upgradeWebSocket` is unavailable (for
   example inside a browser Service Worker), returns `501 Not Implemented`.
6. **Upgrade header check** — Plain `GET` requests without `Upgrade: websocket`
   receive `426 Upgrade Required` (with `Upgrade: websocket` and
   `Connection: Upgrade` headers).
7. **Upgrade & hook binding** — Calls `Deno.upgradeWebSocket(request, options)`
   (returning `400 Bad Request` on malformed handshake headers), binds
   `onConnect`, `onMessage`, `onClose`, and `onError`, and returns the
   `101
   Switching Protocols` `Response`.

Uncaught synchronous or asynchronous errors thrown inside `onConnect()` or
`onMessage()` are routed to `onError()` so they never crash the server.

### Custom Token Authentication Example

Browsers send cookies automatically on same-origin WebSocket handshakes (so
`SessionMiddleware` + `AuthenticationMiddleware` work out of the box), or you
can verify a query-string JWT in `authenticate()`:

```ts
import { verifyToken } from "@alexi/core/auth/jwt";
import { setRequestContext } from "@alexi/core/http";
import { WebSocketView } from "@alexi/core/views";

export class TokenAuthenticatedWsView extends WebSocketView {
  override loginRequired = true;

  protected override async authenticate(request: Request): Promise<boolean> {
    const token = new URL(request.url).searchParams.get("token");
    if (!token) return false;

    const payload = await verifyToken(token);
    if (!payload) return false;

    setRequestContext(request, {
      user: {
        id: payload.userId,
        email: payload.email,
        isAdmin: payload.isAdmin ?? false,
      },
    });
    return true;
  }
}
```

## Middleware & `Application` Compatibility

Alexi's built-in middleware stack works seamlessly with both WebSocket upgrades
and streaming SSE responses:

- **`101 Switching Protocols` preservation** — Fetch's `new Response()`
  constructor rejects status `101`, and Deno requires returning the exact
  `Response` object produced by `Deno.upgradeWebSocket()`. `SecurityMiddleware`,
  `CorsMiddleware`, `CsrfViewMiddleware`, `SessionMiddleware`,
  `MessageMiddleware`, and `CacheMiddleware` all preserve `101` responses
  verbatim without cloning.
- **`LoggingMiddleware`** — Logs `101 Switching Protocols`,
  `426 Upgrade Required`, and `501 Not Implemented` cleanly.
- **`SecurityMiddleware`** — Recognizes `wss://` and `X-Forwarded-Proto: wss` as
  secure connections when `SECURE_SSL_REDIRECT` is enabled.
- **`CacheMiddleware` / `cachePage`** — Automatically skips caching WebSocket
  upgrade requests and streaming `text/event-stream` SSE responses so live
  streams are never buffered.
