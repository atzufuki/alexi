/**
 * Tests for @alexi/mail
 *
 * Covers: EmailMessage, EmailMultiAlternatives, BadHeaderError, all
 * non-SMTP backends (memory, console, file, dummy), sendMail(),
 * sendMassMail(), mailAdmins(), mailManagers(), and getConnection().
 */

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  BadHeaderError,
  EmailMessage,
  EmailMultiAlternatives,
  getConnection,
  mailAdmins,
  mailManagers,
  registerBackend,
  sendMail,
  sendMassMail,
} from "./mod.ts";

// Import backends to trigger registration
import "@alexi/mail/backends/memory";
import "@alexi/mail/backends/console";
import "@alexi/mail/backends/file";
import "@alexi/mail/backends/dummy";

import { outbox } from "./backends/memory.ts";

// =============================================================================
// EmailMessage
// =============================================================================

Deno.test("EmailMessage: basic construction with defaults", () => {
  const msg = new EmailMessage({
    subject: "Hello",
    body: "World",
    fromEmail: "from@example.com",
    to: ["to@example.com"],
  });

  assertEquals(msg.subject, "Hello");
  assertEquals(msg.body, "World");
  assertEquals(msg.fromEmail, "from@example.com");
  assertEquals(msg.to, ["to@example.com"]);
  assertEquals(msg.cc, []);
  assertEquals(msg.bcc, []);
  assertEquals(msg.replyTo, []);
  assertEquals(msg.attachments, []);
});

Deno.test("EmailMessage: recipients() returns to + cc + bcc", () => {
  const msg = new EmailMessage({
    to: ["a@example.com"],
    cc: ["b@example.com"],
    bcc: ["c@example.com"],
  });
  assertEquals(msg.recipients(), [
    "a@example.com",
    "b@example.com",
    "c@example.com",
  ]);
});

Deno.test("EmailMessage: attach() adds attachment", () => {
  const msg = new EmailMessage({ to: ["a@example.com"] });
  msg.attach("hello.txt", "Hello World", "text/plain");
  assertEquals(msg.attachments.length, 1);
  assertEquals(msg.attachments[0].filename, "hello.txt");
  assertEquals(msg.attachments[0].mimetype, "text/plain");
});

Deno.test("EmailMessage: attach() guesses mimetype from extension", () => {
  const msg = new EmailMessage({ to: ["a@example.com"] });
  msg.attach("image.png", new Uint8Array([0, 1, 2]));
  assertEquals(msg.attachments[0].mimetype, "image/png");
});

Deno.test("EmailMessage: BadHeaderError on newline in subject", () => {
  let threw = false;
  try {
    new EmailMessage({ subject: "Hello\nWorld" });
  } catch (e) {
    threw = true;
    assertEquals(e instanceof BadHeaderError, true);
  }
  assertEquals(threw, true);
});

Deno.test("EmailMessage: BadHeaderError on carriage return in fromEmail", () => {
  let threw = false;
  try {
    new EmailMessage({ fromEmail: "from\r@example.com" });
  } catch (e) {
    threw = true;
    assertEquals(e instanceof BadHeaderError, true);
  }
  assertEquals(threw, true);
});

Deno.test("EmailMessage: BadHeaderError on newline in custom header", () => {
  let threw = false;
  try {
    new EmailMessage({ headers: { "X-Evil": "value\ninjected" } });
  } catch (e) {
    threw = true;
    assertEquals(e instanceof BadHeaderError, true);
  }
  assertEquals(threw, true);
});

Deno.test("EmailMessage: message() produces valid MIME headers", () => {
  const msg = new EmailMessage({
    subject: "Test Subject",
    body: "Test body.",
    fromEmail: "sender@example.com",
    to: ["recipient@example.com"],
  });
  const raw = msg.message();
  assertStringIncludes(raw, "Subject: Test Subject");
  assertStringIncludes(raw, "From: sender@example.com");
  assertStringIncludes(raw, "To: recipient@example.com");
  assertStringIncludes(raw, "MIME-Version: 1.0");
  assertStringIncludes(raw, "Test body.");
});

Deno.test("EmailMessage: message() encodes non-ASCII subject with RFC 2047", () => {
  const msg = new EmailMessage({
    subject: "Hei maailma — tämä on testi",
    body: "body",
    fromEmail: "f@example.com",
    to: ["t@example.com"],
  });
  const raw = msg.message();
  // Should contain encoded-word marker
  assertStringIncludes(raw, "=?utf-8?B?");
});

Deno.test("EmailMessage: message() with attachment produces multipart/mixed", () => {
  const msg = new EmailMessage({
    subject: "With attachment",
    body: "See attached.",
    fromEmail: "f@example.com",
    to: ["t@example.com"],
  });
  msg.attach("doc.txt", "Document content", "text/plain");
  const raw = msg.message();
  assertStringIncludes(raw, "multipart/mixed");
  assertStringIncludes(raw, "doc.txt");
});

// =============================================================================
// EmailMultiAlternatives
// =============================================================================

Deno.test("EmailMultiAlternatives: attachAlternative() stores alternative", () => {
  const msg = new EmailMultiAlternatives({
    subject: "Multi",
    body: "Plain text.",
    fromEmail: "f@example.com",
    to: ["t@example.com"],
  });
  msg.attachAlternative("<p>HTML</p>", "text/html");
  assertEquals(msg.alternatives.length, 1);
  assertEquals(msg.alternatives[0].mimetype, "text/html");
  assertEquals(msg.alternatives[0].content, "<p>HTML</p>");
});

Deno.test("EmailMultiAlternatives: bodyContains() returns true when text found in all parts", () => {
  const msg = new EmailMultiAlternatives({
    body: "Hello world",
    to: [],
  });
  msg.attachAlternative("<p>Hello world</p>", "text/html");
  assertEquals(msg.bodyContains("Hello world"), true);
});

Deno.test("EmailMultiAlternatives: bodyContains() returns false when text missing from alternative", () => {
  const msg = new EmailMultiAlternatives({
    body: "Hello world",
    to: [],
  });
  msg.attachAlternative("<p>Different content</p>", "text/html");
  assertEquals(msg.bodyContains("Hello world"), false);
});

Deno.test("EmailMultiAlternatives: message() produces multipart/alternative", () => {
  const msg = new EmailMultiAlternatives({
    subject: "Multi",
    body: "Plain.",
    fromEmail: "f@example.com",
    to: ["t@example.com"],
  });
  msg.attachAlternative("<p>HTML</p>", "text/html");
  const raw = msg.message();
  assertStringIncludes(raw, "multipart/alternative");
  assertStringIncludes(raw, "Plain.");
  assertStringIncludes(raw, "<p>HTML</p>");
});

// =============================================================================
// MemoryEmailBackend
// =============================================================================

Deno.test("MemoryEmailBackend: sendMessages() stores in outbox", async () => {
  outbox.length = 0;
  const backend = getConnection("memory");
  const msg = new EmailMessage({
    subject: "Memory test",
    body: "body",
    fromEmail: "f@example.com",
    to: ["t@example.com"],
  });
  const sent = await backend.sendMessages([msg]);
  assertEquals(sent, 1);
  assertEquals(outbox.length, 1);
  assertEquals(outbox[0].subject, "Memory test");
});

Deno.test("MemoryEmailBackend: multiple messages accumulate in outbox", async () => {
  outbox.length = 0;
  const backend = getConnection("memory");
  const m1 = new EmailMessage({ subject: "A", to: ["a@x.com"] });
  const m2 = new EmailMessage({ subject: "B", to: ["b@x.com"] });
  await backend.sendMessages([m1, m2]);
  assertEquals(outbox.length, 2);
});

// =============================================================================
// ConsoleEmailBackend
// =============================================================================

Deno.test("ConsoleEmailBackend: sendMessages() returns count without throwing", async () => {
  const backend = getConnection("console");
  const msg = new EmailMessage({
    subject: "Console test",
    body: "body",
    fromEmail: "f@example.com",
    to: ["t@example.com"],
  });
  const sent = await backend.sendMessages([msg]);
  assertEquals(sent, 1);
});

Deno.test("ConsoleEmailBackend: handles multipart message", async () => {
  const backend = getConnection("console");
  const msg = new EmailMultiAlternatives({
    subject: "Console multipart",
    body: "Plain",
    fromEmail: "f@example.com",
    to: ["t@example.com"],
  });
  msg.attachAlternative("<p>HTML</p>", "text/html");
  const sent = await backend.sendMessages([msg]);
  assertEquals(sent, 1);
});

// =============================================================================
// DummyEmailBackend
// =============================================================================

Deno.test("DummyEmailBackend: sendMessages() always returns 0", async () => {
  const backend = getConnection("dummy");
  const msg = new EmailMessage({
    subject: "Dummy test",
    body: "body",
    to: ["t@example.com"],
  });
  const sent = await backend.sendMessages([msg]);
  assertEquals(sent, 0);
});

// =============================================================================
// FileEmailBackend
// =============================================================================

Deno.test("FileEmailBackend: sendMessages() writes .eml file", async () => {
  const tmpDir = await Deno.makeTempDir();
  const { FileEmailBackend } = await import("./backends/file.ts");
  const backend = new FileEmailBackend({ filePath: tmpDir });

  const msg = new EmailMessage({
    subject: "File test",
    body: "body",
    fromEmail: "f@example.com",
    to: ["t@example.com"],
  });

  const sent = await backend.sendMessages([msg]);
  assertEquals(sent, 1);

  // Check file was created
  const entries: string[] = [];
  for await (const entry of Deno.readDir(tmpDir)) {
    entries.push(entry.name);
  }
  assertEquals(entries.length, 1);
  assertStringIncludes(entries[0], ".eml");

  // Verify file content contains subject
  const content = await Deno.readTextFile(`${tmpDir}/${entries[0]}`);
  assertStringIncludes(content, "File test");

  // Cleanup
  await Deno.remove(tmpDir, { recursive: true });
});

Deno.test("FileEmailBackend: sendMessages() returns 0 for empty list", async () => {
  const { FileEmailBackend } = await import("./backends/file.ts");
  const backend = new FileEmailBackend({ filePath: "/tmp/alexi-test" });
  const sent = await backend.sendMessages([]);
  assertEquals(sent, 0);
});

// =============================================================================
// sendMail()
// =============================================================================

Deno.test("sendMail(): sends via memory backend", async () => {
  outbox.length = 0;
  const { MemoryEmailBackend } = await import("./backends/memory.ts");
  const conn = new MemoryEmailBackend();
  const sent = await sendMail(
    "sendMail test",
    "body",
    "from@example.com",
    ["to@example.com"],
    { connection: conn },
  );
  assertEquals(sent, 1);
  assertEquals(outbox.length, 1);
  assertEquals(outbox[0].subject, "sendMail test");
});

Deno.test("sendMail(): sends multipart when htmlMessage provided", async () => {
  outbox.length = 0;
  const { MemoryEmailBackend } = await import("./backends/memory.ts");
  const conn = new MemoryEmailBackend();
  await sendMail(
    "HTML test",
    "Plain text",
    "from@example.com",
    ["to@example.com"],
    { connection: conn, htmlMessage: "<p>HTML</p>" },
  );
  assertEquals(outbox.length, 1);
  const msg = outbox[0];
  assertEquals(msg instanceof EmailMultiAlternatives, true);
  assertEquals((msg as EmailMultiAlternatives).alternatives.length, 1);
});

Deno.test("sendMail(): null fromEmail uses default", async () => {
  outbox.length = 0;
  const { MemoryEmailBackend } = await import("./backends/memory.ts");
  const conn = new MemoryEmailBackend();
  await sendMail("Subject", "body", null, ["to@example.com"], {
    connection: conn,
  });
  // Should use default "webmaster@localhost" when no settings loaded
  assertEquals(outbox[0].fromEmail, "webmaster@localhost");
});

Deno.test("sendMail(): failSilently suppresses errors", async () => {
  const { DummyEmailBackend } = await import("./backends/dummy.ts");
  // DummyBackend always returns 0, no error to suppress, just verifies the path
  const conn = new DummyEmailBackend({ failSilently: true });
  const sent = await sendMail("S", "b", null, ["t@example.com"], {
    connection: conn,
    failSilently: true,
  });
  assertEquals(sent, 0);
});

// =============================================================================
// sendMassMail()
// =============================================================================

Deno.test("sendMassMail(): sends all tuples via single connection", async () => {
  outbox.length = 0;
  const { MemoryEmailBackend } = await import("./backends/memory.ts");
  const conn = new MemoryEmailBackend();
  const sent = await sendMassMail(
    [
      ["Subject 1", "Body 1", "from@example.com", ["a@example.com"]],
      ["Subject 2", "Body 2", "from@example.com", ["b@example.com"]],
    ],
    { connection: conn },
  );
  assertEquals(sent, 2);
  assertEquals(outbox.length, 2);
  assertEquals(outbox[0].subject, "Subject 1");
  assertEquals(outbox[1].subject, "Subject 2");
});

// =============================================================================
// mailAdmins() / mailManagers()
// =============================================================================

Deno.test("mailAdmins(): sends nothing when ADMINS is empty", async () => {
  outbox.length = 0;
  const { MemoryEmailBackend } = await import("./backends/memory.ts");
  const conn = new MemoryEmailBackend();
  // No ADMINS set → should do nothing
  await mailAdmins("Error", "Something broke", { connection: conn });
  assertEquals(outbox.length, 0);
});

Deno.test("mailManagers(): sends nothing when MANAGERS is empty", async () => {
  outbox.length = 0;
  const { MemoryEmailBackend } = await import("./backends/memory.ts");
  const conn = new MemoryEmailBackend();
  await mailManagers("Alert", "Check this", { connection: conn });
  assertEquals(outbox.length, 0);
});

// =============================================================================
// getConnection() / registerBackend()
// =============================================================================

Deno.test("getConnection(): throws for unknown backend", () => {
  let threw = false;
  try {
    getConnection("nonexistent_backend_xyz");
  } catch (e) {
    threw = true;
    assertStringIncludes((e as Error).message, "nonexistent_backend_xyz");
  }
  assertEquals(threw, true);
});

Deno.test("registerBackend(): custom backend is usable via getConnection()", async () => {
  const { BaseEmailBackend } = await import("./backends/base.ts");
  const collected: EmailMessage[] = [];

  class CustomBackend extends BaseEmailBackend {
    override async sendMessages(msgs: EmailMessage[]): Promise<number> {
      collected.push(...msgs);
      return msgs.length;
    }
  }

  registerBackend("custom_test", CustomBackend);
  const conn = getConnection("custom_test");
  const msg = new EmailMessage({ subject: "Custom", to: ["x@y.com"] });
  await conn.sendMessages([msg]);
  assertEquals(collected.length, 1);
  assertEquals(collected[0].subject, "Custom");
});

// =============================================================================
// Symbol.asyncDispose
// =============================================================================

Deno.test("BaseEmailBackend: Symbol.asyncDispose calls close()", async () => {
  let closeCalled = false;
  const { BaseEmailBackend } = await import("./backends/base.ts");

  class TestBackend extends BaseEmailBackend {
    override async close(): Promise<void> {
      closeCalled = true;
    }
    override async sendMessages(_msgs: EmailMessage[]): Promise<number> {
      return 0;
    }
  }

  const backend = new TestBackend();
  await backend[Symbol.asyncDispose]();
  assertEquals(closeCalled, true);
});

// =============================================================================
// Phase 1b Regression Tests (Issue #463)
// =============================================================================

Deno.test("EmailMessage: message() strips Bcc header from MIME output while keeping recipients()", () => {
  const msg = new EmailMessage({
    subject: "Confidential",
    body: "Hello",
    fromEmail: "sender@example.com",
    to: ["to@example.com"],
    cc: ["cc@example.com"],
    bcc: ["secret@example.com"],
    headers: {
      Bcc: "leaked-extra@example.com",
      bcc: "leaked-lower@example.com",
      "X-Custom": "kept",
    },
  });

  // Envelope recipients MUST still contain bcc
  assertEquals(msg.recipients(), [
    "to@example.com",
    "cc@example.com",
    "secret@example.com",
  ]);

  const raw = msg.message();
  assertStringIncludes(raw, "To: to@example.com");
  assertStringIncludes(raw, "Cc: cc@example.com");
  assertStringIncludes(raw, "X-Custom: kept");
  assertEquals(
    raw.toLowerCase().includes("bcc:"),
    false,
    `Bcc header must NOT appear in emitted MIME headers:\n${raw}`,
  );
  assertEquals(raw.includes("secret@example.com"), false);
  assertEquals(raw.includes("leaked-extra@example.com"), false);
  assertEquals(raw.includes("leaked-lower@example.com"), false);
});

Deno.test("EmailMessage: message() base64-encodes UTF-8 string attachments without throwing", () => {
  const utf8Content = "Hei maailma — tämä on testi 🎉 日本語";
  const msg = new EmailMessage({
    subject: "UTF-8 attachment",
    body: "See attached.",
    fromEmail: "f@example.com",
    to: ["t@example.com"],
  });
  msg.attach("notes.txt", utf8Content, "text/plain");

  const raw = msg.message();
  assertStringIncludes(raw, "Content-Transfer-Encoding: base64");

  // Extract base64 payload from the attachment part and verify round-trip decode
  const match = raw.match(
    /Content-Disposition: attachment; filename="notes\.txt"\r\n\r\n([\s\S]+?)\r\n--/,
  );
  assertEquals(Boolean(match), true);
  const b64 = match![1].replace(/\r?\n/g, "");
  const decodedBytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const decodedText = new TextDecoder().decode(decodedBytes);
  assertEquals(decodedText, utf8Content);
});

Deno.test("EmailMessage: message() base64-encodes large binary Uint8Array attachments (>100KB) without stack overflow", () => {
  const size = 100 * 1024; // 100 KiB — exceeds JS argument stack limit for spread
  const binary = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    binary[i] = i & 0xff;
  }

  const msg = new EmailMessage({
    subject: "Large binary",
    body: "Attached binary.",
    fromEmail: "f@example.com",
    to: ["t@example.com"],
  });
  msg.attach("blob.bin", binary, "application/octet-stream");

  const raw = msg.message();
  const match = raw.match(
    /Content-Disposition: attachment; filename="blob\.bin"\r\n\r\n([\s\S]+?)\r\n--/,
  );
  assertEquals(Boolean(match), true);
  const b64 = match![1].replace(/\r?\n/g, "");
  const decoded = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  assertEquals(decoded.length, binary.length);
  assertEquals(decoded[0], binary[0]);
  assertEquals(decoded[size - 1], binary[size - 1]);
});

Deno.test("SmtpEmailBackend: sendMessages() auto-closes socket (no leak) and delivers Bcc via RCPT TO only", async () => {
  const { SmtpEmailBackend } = await import("./backends/smtp.ts");

  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;

  const receivedCommands: string[] = [];
  let receivedData = "";
  let quitReceived = false;

  const serverDone = (async () => {
    const conn = await listener.accept();
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const reader = conn.readable.getReader();
    const writer = conn.writable.getWriter();

    const write = async (s: string) => {
      await writer.write(enc.encode(s));
    };

    try {
      await write("220 mock.smtp ESMTP\r\n");
      let buf = "";
      let inData = false;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value);

        while (true) {
          if (inData) {
            const endIdx = buf.indexOf("\r\n.\r\n");
            if (endIdx === -1) break;
            receivedData = buf.slice(0, endIdx);
            buf = buf.slice(endIdx + 5);
            inData = false;
            await write("250 OK\r\n");
            continue;
          }

          const nl = buf.indexOf("\r\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          receivedCommands.push(line);

          if (line.startsWith("EHLO")) {
            await write("250 mock.smtp\r\n");
          } else if (
            line.startsWith("MAIL FROM") || line.startsWith("RCPT TO")
          ) {
            await write("250 OK\r\n");
          } else if (line === "DATA") {
            inData = true;
            await write("354 End data with <CR><LF>.<CR><LF>\r\n");
          } else if (line === "QUIT") {
            quitReceived = true;
            await write("221 Bye\r\n");
            return;
          } else {
            await write("250 OK\r\n");
          }
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
      try {
        writer.releaseLock();
      } catch {
        // ignore
      }
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
  })();

  try {
    const backend = new SmtpEmailBackend({
      host: "127.0.0.1",
      port,
      useTls: false,
      useSsl: false,
    });

    const msg = new EmailMessage({
      subject: "SMTP Test",
      body: "Hello SMTP",
      fromEmail: "from@example.com",
      to: ["to@example.com"],
      bcc: ["bcc-secret@example.com"],
    });

    // Do NOT call open() manually — sendMessages() must open and close socket
    const sent = await backend.sendMessages([msg]);
    assertEquals(sent, 1);

    await serverDone;

    // Socket was cleanly closed with QUIT (proves _openedByUs bug is fixed)
    assertEquals(quitReceived, true);

    // BCC was delivered in SMTP envelope (RCPT TO)
    assertEquals(
      receivedCommands.includes("RCPT TO:<bcc-secret@example.com>"),
      true,
    );
    // BCC was NOT leaked in DATA MIME headers
    assertEquals(receivedData.toLowerCase().includes("bcc:"), false);
    assertEquals(receivedData.includes("bcc-secret@example.com"), false);
  } finally {
    listener.close();
  }
});
