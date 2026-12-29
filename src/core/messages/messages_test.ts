/**
 * Unit tests for `@alexi/core/messages` (flash messages, storage backends,
 * MessageMiddleware, helpers, and DTL context processor).
 */

import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { Application } from "../application.ts";
import { configureSettings, resetSettings } from "../conf.ts";
import { redirect } from "../http/mod.ts";
import {
  MemorySessionBackend,
  SessionMiddleware,
  sessionMiddleware,
  SignedCookieSessionBackend,
} from "../sessions/mod.ts";
import { path } from "../urls/mod.ts";
import { clearContextProcessors, render, TemplateView } from "../views/mod.ts";
import { applyContextProcessors } from "../views/context_processors.ts";
import {
  addMessage,
  CookieStorage,
  DEBUG,
  DEFAULT_LEVELS,
  ERROR,
  FallbackStorage,
  getLevel,
  getMessages,
  INFO,
  Message,
  MessageFailure,
  MessageMiddleware,
  messageMiddleware,
  messages,
  MessagesConfig,
  messagesContextProcessor,
  SessionStorage,
  setLevel,
  SUCCESS,
  WARNING,
} from "./mod.ts";

// =============================================================================
// Helpers
// =============================================================================

const TEST_SECRET = "test-super-secret-key-for-messages-492";

/** Simple cookie jar helper to simulate browser redirects (PRG). */
class CookieJar {
  private cookies: Map<string, string> = new Map();

  updateFromResponse(response: Response): void {
    for (const setCookie of response.headers.getSetCookie()) {
      const parts = setCookie.split(";").map((p) => p.trim());
      const eqIdx = parts[0].indexOf("=");
      if (eqIdx === -1) continue;
      const name = parts[0].slice(0, eqIdx);
      const value = parts[0].slice(eqIdx + 1);
      const isDelete = parts.some(
        (p) => p.toLowerCase() === "max-age=0",
      );
      if (isDelete || value === "") {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  get header(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }

  set(name: string, value: string): void {
    this.cookies.set(name, value);
  }
}

// =============================================================================
// 1. Message Value Object & Levels
// =============================================================================

Deno.test("Message: levels, tags, extraTags, MESSAGE_TAGS override, toString & JSON roundtrip", () => {
  resetSettings();
  const msg = new Message(SUCCESS, "Profile saved!", "toast dismissible");
  assertEquals(msg.level, SUCCESS);
  assertEquals(msg.message, "Profile saved!");
  assertEquals(msg.levelTag, "success");
  assertEquals(msg.tags, "toast dismissible success");
  assertEquals(String(msg), "Profile saved!");

  const restored = Message.fromJSON(msg.toJSON())!;
  assertEquals(restored.level, SUCCESS);
  assertEquals(restored.message, "Profile saved!");
  assertEquals(restored.extraTags, "toast dismissible");

  // Custom MESSAGE_TAGS override from settings
  configureSettings({
    MESSAGE_TAGS: { [ERROR]: "danger" },
  });
  try {
    const errMsg = new Message(ERROR, "Oops");
    assertEquals(errMsg.levelTag, "danger");
    assertEquals(errMsg.tags, "danger");
  } finally {
    resetSettings();
  }
});

// =============================================================================
// 2. CookieStorage (HMAC-SHA256 signed, tamper resistance, maxCookieSize)
// =============================================================================

Deno.test("CookieStorage: PRG flow, HMAC tamper rejection, domain separation from session cookies", async () => {
  configureSettings({ SECRET_KEY: TEST_SECRET });
  try {
    const app = new Application({
      middleware: [
        messageMiddleware({ storage: "cookie" }),
      ],
      urls: [
        path("submit/", async (req) => {
          messages.info(req, "Draft saved");
          messages.success(req, "Published!", { extraTags: "banner" });
          return redirect("/done/");
        }),
        path("done/", async (req) => {
          const items = Array.from(getMessages(req)).map((m) => ({
            level: m.level,
            message: m.message,
            tags: m.tags,
          }));
          return Response.json({ items });
        }),
      ],
    });

    const jar = new CookieJar();

    // POST adds messages and redirects (302) without consuming them
    const rPost = await app.handler(
      new Request("http://localhost/submit/", { method: "POST" }),
    );
    assertEquals(rPost.status, 302);
    jar.updateFromResponse(rPost);
    const cookieVal = jar.get("messages");
    assert(cookieVal && cookieVal.includes("."));

    // Tampered cookie is rejected safely (0 messages)
    const rTampered = await app.handler(
      new Request("http://localhost/done/", {
        headers: { Cookie: `messages=${cookieVal}X` },
      }),
    );
    assertEquals(await rTampered.json(), { items: [] });

    // Domain separation: a valid SignedCookieSessionBackend cookie is NOT accepted as a messages cookie
    const sessionBackend = new SignedCookieSessionBackend({
      secretKey: TEST_SECRET,
    });
    const sessionCookie = await sessionBackend.save("k1", {
      m: [{ l: 25, m: "forged" }],
    }, 60);
    const rForged = await app.handler(
      new Request("http://localhost/done/", {
        headers: { Cookie: `messages=${sessionCookie}` },
      }),
    );
    assertEquals(await rForged.json(), { items: [] });

    // Valid GET reads & consumes messages, deleting the cookie
    const rGet1 = await app.handler(
      new Request("http://localhost/done/", {
        headers: { Cookie: jar.header },
      }),
    );
    assertEquals(await rGet1.json(), {
      items: [
        { level: INFO, message: "Draft saved", tags: "info" },
        { level: SUCCESS, message: "Published!", tags: "banner success" },
      ],
    });
    jar.updateFromResponse(rGet1);
    assertEquals(jar.get("messages"), undefined);

    // Second GET sees zero messages
    const rGet2 = await app.handler(
      new Request("http://localhost/done/", {
        headers: { Cookie: jar.header },
      }),
    );
    assertEquals(await rGet2.json(), { items: [] });
  } finally {
    resetSettings();
  }
});

Deno.test("CookieStorage: enforces maxCookieSize by dropping oldest messages standalone", async () => {
  const req = new Request("http://localhost/");
  const storage = new CookieStorage(req, {
    secretKey: TEST_SECRET,
    maxCookieSize: 220,
  });
  await storage.load();
  storage.add(INFO, "first-message-1111111111111111111111111111");
  storage.add(INFO, "second-message-2222222222222222222222222222");
  storage.add(INFO, "newest-ok");

  const res = await storage.update(new Response("ok"));
  const jar = new CookieJar();
  jar.updateFromResponse(res);
  const raw = jar.get("messages")!;
  assert(raw.length <= 220);

  const req2 = new Request("http://localhost/", {
    headers: { Cookie: jar.header },
  });
  const storage2 = new CookieStorage(req2, {
    secretKey: TEST_SECRET,
    maxCookieSize: 220,
  });
  const loaded = await storage2.load();
  // Newest message must be retained
  assert(loaded.some((m) => m.message === "newest-ok"));
  assert(loaded.length < 3);
});

// =============================================================================
// 3. SessionStorage
// =============================================================================

Deno.test("SessionStorage: stores & consumes messages inside request session", async () => {
  const store = new MemorySessionBackend();
  const app = new Application({
    middleware: [
      sessionMiddleware({ store }),
      messageMiddleware({ storage: "session" }),
    ],
    urls: [
      path("add/", async (req) => {
        messages.warning(req, "Low disk space");
        messages.error(req, "Backup failed");
        return redirect("/list/");
      }),
      path("list/", async (req) => {
        const list = Array.from(getMessages(req)).map((m) => m.message);
        return Response.json({ list });
      }),
    ],
  });

  const jar = new CookieJar();

  const r1 = await app.handler(
    new Request("http://localhost/add/", { method: "POST" }),
  );
  assertEquals(r1.status, 302);
  jar.updateFromResponse(r1);
  assert(jar.get("sessionid") !== undefined);
  assertEquals(jar.get("messages"), undefined);

  const r2 = await app.handler(
    new Request("http://localhost/list/", {
      headers: { Cookie: jar.header },
    }),
  );
  assertEquals(await r2.json(), {
    list: ["Low disk space", "Backup failed"],
  });
  jar.updateFromResponse(r2);

  // Consumed on previous request
  const r3 = await app.handler(
    new Request("http://localhost/list/", {
      headers: { Cookie: jar.header },
    }),
  );
  assertEquals(await r3.json(), { list: [] });
});

Deno.test("SessionStorage: throws when SessionMiddleware is not installed", async () => {
  const req = new Request("http://localhost/");
  const storage = new SessionStorage(req);
  let threw = false;
  try {
    await storage.load();
  } catch (err) {
    threw = true;
    assertStringIncludes(String(err), "SessionMiddleware");
  }
  assert(threw);
});

// =============================================================================
// 4. FallbackStorage (Cookie + Session Spillover)
// =============================================================================

Deno.test("FallbackStorage: small messages stay in cookie; overflow spills to session in FIFO order", async () => {
  configureSettings({ SECRET_KEY: TEST_SECRET });
  try {
    const sessionStore = new MemorySessionBackend();
    const app = new Application({
      middleware: [
        sessionMiddleware({ store: sessionStore }),
        messageMiddleware({
          storage: "fallback",
          maxCookieSize: 220, // Small limit to force spillover cleanly
        }),
      ],
      urls: [
        path("small/", async (req) => {
          messages.success(req, "Quick note");
          return redirect("/read/");
        }),
        path("overflow/", async (req) => {
          messages.info(req, "msg-1-alpha");
          messages.info(req, "msg-2-bravo-" + "x".repeat(60));
          messages.info(req, "msg-3-charlie-" + "y".repeat(60));
          messages.info(req, "msg-4-delta-" + "z".repeat(60));
          return redirect("/read/");
        }),
        path("single-huge/", async (req) => {
          messages.error(req, "HUGE-" + "A".repeat(400));
          return redirect("/read/");
        }),
        path("read/", async (req) => {
          const all = Array.from(getMessages(req)).map((m) => m.message);
          return Response.json({ all });
        }),
      ],
    });

    // Case A: Small message fits in cookie -> zero session writes!
    const jarSmall = new CookieJar();
    const rSmall = await app.handler(
      new Request("http://localhost/small/", { method: "POST" }),
    );
    jarSmall.updateFromResponse(rSmall);
    assert(jarSmall.get("messages") !== undefined);
    assertEquals(jarSmall.get("sessionid"), undefined);
    assertEquals(sessionStore.size, 0);

    const rSmallRead = await app.handler(
      new Request("http://localhost/read/", {
        headers: { Cookie: jarSmall.header },
      }),
    );
    assertEquals(await rSmallRead.json(), { all: ["Quick note"] });

    // Case B: Multiple messages exceed cookie size -> spillover to session preserves exact FIFO order
    const jarOver = new CookieJar();
    const rOver = await app.handler(
      new Request("http://localhost/overflow/", { method: "POST" }),
    );
    jarOver.updateFromResponse(rOver);
    assert(jarOver.get("messages") !== undefined);
    assert(jarOver.get("sessionid") !== undefined);

    const rOverRead = await app.handler(
      new Request("http://localhost/read/", {
        headers: { Cookie: jarOver.header },
      }),
    );
    const overBody = await rOverRead.json();
    assertEquals(overBody.all, [
      "msg-1-alpha",
      "msg-2-bravo-" + "x".repeat(60),
      "msg-3-charlie-" + "y".repeat(60),
      "msg-4-delta-" + "z".repeat(60),
    ]);
    jarOver.updateFromResponse(rOverRead);

    // Cleared from both cookie and session after read
    const rOverRead2 = await app.handler(
      new Request("http://localhost/read/", {
        headers: { Cookie: jarOver.header },
      }),
    );
    assertEquals(await rOverRead2.json(), { all: [] });

    // Case C: Single oversized message (> maxCookieSize) still round-trips via sentinel cookie + session
    const jarHuge = new CookieJar();
    const rHuge = await app.handler(
      new Request("http://localhost/single-huge/", { method: "POST" }),
    );
    jarHuge.updateFromResponse(rHuge);
    const rHugeRead = await app.handler(
      new Request("http://localhost/read/", {
        headers: { Cookie: jarHuge.header },
      }),
    );
    assertEquals(await rHugeRead.json(), {
      all: ["HUGE-" + "A".repeat(400)],
    });
  } finally {
    resetSettings();
  }
});

// =============================================================================
// 5. Helpers, Levels, MessageFailure & Late-Added Messages
// =============================================================================

Deno.test("Messages API: debug/info/success/warning/error, level filtering, MessageFailure, failSilently", async () => {
  // Without MessageMiddleware -> throws MessageFailure unless failSilently: true
  const bareReq = new Request("http://localhost/");
  assertThrows(() => messages.info(bareReq, "boom"), MessageFailure);
  messages.info(bareReq, "ignored", { failSilently: true });
  assertEquals(Array.from(getMessages(bareReq)), []);
  assertEquals(setLevel(bareReq, DEBUG), false);

  const sessionStore = new MemorySessionBackend();
  const app = new Application({
    middleware: [
      sessionMiddleware({ store: sessionStore }),
      MessageMiddleware.configure({ storage: "session" }),
    ],
    urls: [
      path("levels/", async (req) => {
        assertEquals(getLevel(req), INFO);
        messages.debug(req, "dropped debug"); // below INFO
        messages.info(req, "kept info");
        assertEquals(setLevel(req, DEBUG), true);
        messages.debug(req, "kept debug");
        addMessage(req, WARNING, "kept warning");
        return Response.json({
          firstPass: Array.from(getMessages(req)).map((m) => m.message),
          // Repeated iteration in the same request yields the same messages
          secondPass: Array.from(getMessages(req)).map((m) => m.message),
        });
      }),
      path("late-add/", async (req) => {
        // Consume existing messages, then add one after iteration
        const consumed = Array.from(getMessages(req)).map((m) => m.message);
        messages.success(req, "survives to next request");
        return Response.json({ consumed });
      }),
      path("peek/", async (req) => {
        return Response.json({
          remaining: Array.from(getMessages(req)).map((m) => m.message),
        });
      }),
    ],
  });

  const jar = new CookieJar();
  const rLevels = await app.handler(new Request("http://localhost/levels/"));
  const levelsBody = await rLevels.json();
  assertEquals(levelsBody.firstPass, [
    "kept info",
    "kept debug",
    "kept warning",
  ]);
  assertEquals(levelsBody.secondPass, [
    "kept info",
    "kept debug",
    "kept warning",
  ]);

  // Late message added after iteration survives to next request
  const rLate = await app.handler(new Request("http://localhost/late-add/"));
  jar.updateFromResponse(rLate);
  assertEquals(await rLate.json(), { consumed: [] });

  const rPeek = await app.handler(
    new Request("http://localhost/peek/", {
      headers: { Cookie: jar.header },
    }),
  );
  assertEquals(await rPeek.json(), {
    remaining: ["survives to next request"],
  });
});

// =============================================================================
// 6. Built-in `messagesContextProcessor` + DTL Template Rendering
// =============================================================================

Deno.test("messagesContextProcessor: DTL {% if messages %}, {{ messages | length }}, {% for %}, auto-escaping, DEFAULT_MESSAGE_LEVELS", async () => {
  clearContextProcessors();
  configureSettings({
    SECRET_KEY: TEST_SECRET,
    TEMPLATES: [
      {
        APP_DIRS: false,
        OPTIONS: {
          contextProcessors: [messagesContextProcessor],
        },
      },
    ],
  });

  try {
    const templates: Record<string, string> = {
      "flash.html": [
        "{% if messages %}",
        '<ul data-count="{{ messages | length }}">',
        "{% for message in messages %}",
        '<li class="{{ message.tags }}" data-err="{% if message.level == DEFAULT_MESSAGE_LEVELS.ERROR %}yes{% else %}no{% endif %}">{{ message }}</li>',
        "{% endfor %}",
        "</ul>",
        "{% else %}",
        "<p>no-messages</p>",
        "{% endif %}",
      ].join(""),
    };
    const loader = {
      async load(name: string): Promise<string> {
        return templates[name] ?? "";
      },
    };

    const store = new MemorySessionBackend();
    const app = new Application({
      middleware: [
        SessionMiddleware.configure({ store }),
        MessageMiddleware,
      ],
      urls: [
        path("trigger/", async (req) => {
          messages.success(req, "Saved <script>alert(1)</script>");
          messages.error(req, "Quota exceeded", { extraTags: "urgent" });
          return redirect("/page/");
        }),
        path("page/", async (req) => {
          const ctx = await applyContextProcessors(req, {});
          const html = await render("flash.html", ctx, loader);
          return new Response(html, {
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }),
      ],
    });

    const jar = new CookieJar();

    // 1. Initial GET with zero messages -> {% if messages %} is false!
    const rEmpty = await app.handler(new Request("http://localhost/page/"));
    assertEquals(await rEmpty.text(), "<p>no-messages</p>");

    // 2. POST adds messages and redirects to /page/
    const rPost = await app.handler(
      new Request("http://localhost/trigger/", { method: "POST" }),
    );
    assertEquals(rPost.status, 302);
    jar.updateFromResponse(rPost);

    // 3. GET renders messages, auto-escapes HTML, checks DEFAULT_MESSAGE_LEVELS, and consumes them
    const rRendered = await app.handler(
      new Request("http://localhost/page/", {
        headers: { Cookie: jar.header },
      }),
    );
    const html = await rRendered.text();
    assertStringIncludes(html, 'data-count="2"');
    assertStringIncludes(
      html,
      '<li class="success" data-err="no">Saved &lt;script&gt;alert(1)&lt;/script&gt;</li>',
    );
    assertStringIncludes(
      html,
      '<li class="urgent error" data-err="yes">Quota exceeded</li>',
    );
    jar.updateFromResponse(rRendered);

    // 4. Refreshing /page/ shows no-messages (flash messages were consumed)
    const rRefresh = await app.handler(
      new Request("http://localhost/page/", {
        headers: { Cookie: jar.header },
      }),
    );
    assertEquals(await rRefresh.text(), "<p>no-messages</p>");

    // Also verify DEFAULT_MESSAGE_LEVELS directly
    const directCtx = messagesContextProcessor(
      new Request("http://localhost/"),
    );
    assertEquals(directCtx.DEFAULT_MESSAGE_LEVELS, DEFAULT_LEVELS);

    // Keep TemplateView & FallbackStorage referenced as valid exports
    assert(typeof TemplateView === "function");
    assert(typeof FallbackStorage === "function");
    assertEquals(MessagesConfig.name, "alexi_messages");
  } finally {
    clearContextProcessors();
    resetSettings();
  }
});

Deno.test("FallbackStorage: works without SessionMiddleware when messages fit in cookie", async () => {
  configureSettings({ SECRET_KEY: TEST_SECRET });
  try {
    const app = new Application({
      middleware: [MessageMiddleware], // default FallbackStorage, no SessionMiddleware
      urls: [
        path("flash/", async (req) => {
          messages.info(req, "Small cookie-only flash");
          return redirect("/show/");
        }),
        path("show/", async (req) => {
          return Response.json({
            items: Array.from(getMessages(req)).map((m) => m.message),
          });
        }),
      ],
    });

    const jar = new CookieJar();
    const r1 = await app.handler(
      new Request("http://localhost/flash/", { method: "POST" }),
    );
    jar.updateFromResponse(r1);

    const r2 = await app.handler(
      new Request("http://localhost/show/", {
        headers: { Cookie: jar.header },
      }),
    );
    assertEquals(await r2.json(), { items: ["Small cookie-only flash"] });
  } finally {
    resetSettings();
  }
});
