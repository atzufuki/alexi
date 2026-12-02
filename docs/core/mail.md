# Email (`@alexi/core/mail`)

Alexi provides a Django-aligned email framework (`django.core.mail` equivalent)
with high-level sending helpers (`sendMail()`, `sendMassMail()`, `mailAdmins()`,
`mailManagers()`), MIME message builders (`EmailMessage`,
`EmailMultiAlternatives`), header injection protection (`BadHeaderError`),
automatic `Bcc` header stripping, and five built-in pluggable backends.

It is 100% pure TypeScript with zero external dependencies — the SMTP backend
uses Deno's native `Deno.connect()` and `Deno.connectTls()` APIs directly.

## Quick Start

Configure `EMAIL_BACKEND` (and SMTP settings for production) in
`project/settings.ts`:

```ts
// project/settings.ts (development)
export const EMAIL_BACKEND = "console";
export const DEFAULT_FROM_EMAIL = "noreply@example.com";
```

Send an email with `sendMail()`:

```ts
import { sendMail } from "@alexi/core/mail";

await sendMail(
  "Welcome to Alexi",
  "Thanks for signing up!",
  "noreply@example.com", // pass null to use DEFAULT_FROM_EMAIL
  ["ada@example.com"],
);
```

To include an HTML alternative alongside the plain-text body, pass
`htmlMessage`:

```ts
await sendMail(
  "Welcome to Alexi",
  "Thanks for signing up!",
  null,
  ["ada@example.com"],
  {
    htmlMessage: "<h1>Welcome!</h1><p>Thanks for signing up.</p>",
  },
);
```

## High-Level Sending Functions

### `sendMail()`

```ts
sendMail(
  subject: string,
  message: string,
  fromEmail: string | null,
  recipientList: string[],
  options?: {
    failSilently?: boolean;
    authUser?: string;
    authPassword?: string;
    connection?: BaseEmailBackend;
    htmlMessage?: string;
  },
): Promise<number>
```

- Opens a fresh backend connection unless `options.connection` is provided.
- Falls back to `DEFAULT_FROM_EMAIL` when `fromEmail` is `null`.
- Returns `1` on success, or `0` on failure when `failSilently: true`.

### `sendMassMail()`

Sends multiple messages over a **single** backend connection (much faster than
calling `sendMail()` in a loop over SMTP). Each item is a `MailTuple`:
`[subject, message, fromEmail, recipientList]`.

```ts
import { sendMassMail } from "@alexi/core/mail";
import type { MailTuple } from "@alexi/core/mail";

const messages: MailTuple[] = [
  ["Invoice #101", "Your invoice is ready.", "billing@example.com", [
    "alice@example.com",
  ]],
  ["Invoice #102", "Your invoice is ready.", "billing@example.com", [
    "bob@example.com",
  ]],
];

const sentCount = await sendMassMail(messages);
```

`sendMassMail()` accepts the same
`{ failSilently, authUser, authPassword, connection }` options as `sendMail()`
and returns the total number of delivered messages.

### `mailAdmins()` & `mailManagers()`

Notify recipients listed in `ADMINS` or `MANAGERS` (`Array<[name, email]>`),
automatically prepending `EMAIL_SUBJECT_PREFIX` (default `"[Alexi] "`) and
sending from `SERVER_EMAIL` (default `"root@localhost"`):

```ts
import { mailAdmins, mailManagers } from "@alexi/core/mail";

await mailAdmins(
  "Unhandled exception",
  "500 Internal Server Error on /checkout/",
);
await mailManagers("New enterprise signup", "acme.com upgraded to Pro.", {
  htmlMessage: "<p><strong>acme.com</strong> upgraded to Pro.</p>",
});
```

If `ADMINS` / `MANAGERS` is empty, both functions return immediately without
opening a connection.

## `EmailMessage` & `EmailMultiAlternatives`

For full control over `cc`, `bcc`, `replyTo`, custom RFC 2822 headers,
attachments, and alternative content types, instantiate `EmailMessage` or
`EmailMultiAlternatives` directly.

### `EmailMessage`

```ts
import { EmailMessage } from "@alexi/core/mail";

const email = new EmailMessage({
  subject: "Monthly Report",
  body: "Please find the monthly report attached.",
  fromEmail: "Reports <reports@example.com>",
  to: ["lead@example.com"],
  cc: ["team@example.com"],
  bcc: ["audit@example.com"],
  replyTo: ["support@example.com"],
  headers: { "X-Report-Id": "2026-12" },
});

await email.send();
```

Key properties and methods on `EmailMessage`:

- `subject`, `body`, `fromEmail`, `to`, `cc`, `bcc`, `replyTo`, `extraHeaders`,
  `attachments`, `connection`, `contentSubtype` (default `"plain"`; set to
  `"html"` for HTML-only emails).
- `recipients(): string[]` — returns `[...this.to, ...this.cc, ...this.bcc]`.
- `attach(filename, content, mimetype?)` — attaches a `string` or `Uint8Array`
  (guesses common MIME types by file extension when `mimetype` is omitted).
- `await attachFile(path, mimetype?)` — reads a file from disk with
  `Deno.readFile()` and attaches it (server-only).
- `message(): string` — serializes the RFC 2822 / MIME string via
  `buildMimeMessage(this)`.
- `await send(failSilently = false): Promise<number>` — sends using
  `this.connection` or `getConnection()`.

### Attachments

```ts
import { EmailMessage } from "@alexi/core/mail";

const email = new EmailMessage({
  subject: "Q4 Statement",
  body: "Attached are your Q4 files.",
  to: ["customer@example.com"],
});

// In-memory string or Uint8Array attachment
email.attach("summary.csv", "month,total\nOct,1200\n", "text/csv");

// Read directly from disk (Deno server only)
await email.attachFile("./reports/q4-statement.pdf");

await email.send();
```

Binary attachments are Base64-encoded in 32 KiB chunks with 76-character RFC
2045 line wrapping, and non-ASCII subjects are RFC 2047 UTF-8 encoded.

### `EmailMultiAlternatives`

Use `EmailMultiAlternatives` to send both a plain-text fallback and one or more
alternative MIME representations (such as `text/html`), optionally combined with
file attachments (`multipart/mixed` wrapping `multipart/alternative`):

```ts
import { EmailMultiAlternatives } from "@alexi/core/mail";

const msg = new EmailMultiAlternatives({
  subject: "Order Confirmation",
  body: "Thank you for your order #42.",
  fromEmail: "orders@example.com",
  to: ["buyer@example.com"],
});

msg.attachAlternative(
  "<h1>Order #42</h1><p>Thank you for your order.</p>",
  "text/html",
);
msg.attach("receipt.txt", "Order #42 - Paid");

await msg.send();
```

`EmailMultiAlternatives` also provides `bodyContains(text: string): boolean`,
which returns `true` when `text` appears in the plain-text body **and** in every
`text/*` alternative (handy in assertions).

### Security: Header Injection & `Bcc` Stripping

- **Header injection (`BadHeaderError`):** `EmailMessage` eagerly validates
  `subject`, `fromEmail`, and all keys/values in `headers`. Any `\r` or `\n`
  character immediately throws `BadHeaderError` (exported from
  `@alexi/core/mail`).
- **`Bcc` header stripping:** Per RFC 5322 and Django's behavior, `bcc`
  addresses are included in `msg.recipients()` (the SMTP `RCPT TO` envelope) but
  **never** emitted in the serialized MIME headers — even if a caller passes a
  `"Bcc"` / `"bcc"` key inside `headers`, `buildMimeMessage()` strips it so
  blind-copy recipients are never leaked to other recipients.

## Connections & `getConnection()`

Use `getConnection()` when you want to send multiple custom messages over a
single persistent transport session or override the backend for one operation:

```ts
import { EmailMessage, getConnection } from "@alexi/core/mail";

// Explicit resource management (`await using` calls conn.close() automatically)
await using conn = getConnection();
await conn.open();

const msg1 = new EmailMessage({
  subject: "First",
  body: "Hello 1",
  to: ["a@example.com"],
});
const msg2 = new EmailMessage({
  subject: "Second",
  body: "Hello 2",
  to: ["b@example.com"],
});

await conn.sendMessages([msg1, msg2]);
```

Signature:

```ts
getConnection(
  backend?: EmailBackendSpec, // backend key, BaseEmailBackend instance, or class
  failSilently = false,
  options: Record<string, unknown> = {},
): BaseEmailBackend
```

You can also pass a backend key, class, or pre-constructed backend instance
directly:

```ts
import { getConnection } from "@alexi/core/mail";
import { SmtpEmailBackend } from "@alexi/core/mail/backends/smtp";

// By built-in key
const consoleConn = getConnection("console");

// By class + constructor options
const customSmtp = getConnection(SmtpEmailBackend, false, {
  host: "smtp.postmarkapp.com",
  port: 587,
  useTls: true,
});
```

## Built-in Email Backends

All five built-in backends are pre-registered automatically when importing
`@alexi/core/mail` — no bare side-effect imports are required. You can select a
backend via its string key in `EMAIL_BACKEND`, or import the backend class
directly from its subpath.

| Key         | Class                 | Subpath Export                      | Description                                            |
| ----------- | --------------------- | ----------------------------------- | ------------------------------------------------------ |
| `"smtp"`    | `SmtpEmailBackend`    | `@alexi/core/mail/backends/smtp`    | Default production SMTP client (plain, STARTTLS, TLS)  |
| `"console"` | `ConsoleEmailBackend` | `@alexi/core/mail/backends/console` | Prints formatted emails to stdout (local development)  |
| `"file"`    | `FileEmailBackend`    | `@alexi/core/mail/backends/file`    | Writes `.eml` files to `EMAIL_FILE_PATH` (development) |
| `"memory"`  | `MemoryEmailBackend`  | `@alexi/core/mail/backends/memory`  | Appends sent `EmailMessage`s to `outbox` (testing)     |
| `"dummy"`   | `DummyEmailBackend`   | `@alexi/core/mail/backends/dummy`   | Silently discards all mail and returns `0`             |

### 1. `SmtpEmailBackend` (`"smtp"`)

Uses Deno's native `Deno.connect()` and `Deno.connectTls()` with support for
plain SMTP, STARTTLS (`EMAIL_USE_TLS = true`, typically port 587), implicit TLS
(`EMAIL_USE_SSL = true`, typically port 465), and `AUTH PLAIN` / `AUTH LOGIN`.

```ts
// project/production.ts
export const EMAIL_BACKEND = "smtp";
export const EMAIL_HOST = "smtp.example.com";
export const EMAIL_PORT = 587;
export const EMAIL_HOST_USER = Deno.env.get("EMAIL_HOST_USER") ?? "";
export const EMAIL_HOST_PASSWORD = Deno.env.get("EMAIL_HOST_PASSWORD") ?? "";
export const EMAIL_USE_TLS = true;
export const DEFAULT_FROM_EMAIL = "noreply@example.com";
```

Constructor options (`SmtpEmailBackendOptions`): `host`, `port`, `username`,
`password`, `useTls`, `useSsl`, `timeout`, `failSilently`.

### 2. `ConsoleEmailBackend` (`"console"`)

Logs each message as a readable text block (headers, body, alternatives, and
attachment summaries) to `stdout`:

```ts
export const EMAIL_BACKEND = "console";
```

### 3. `FileEmailBackend` (`"file"`)

Writes each `sendMessages()` call to a timestamped `.eml` file inside
`EMAIL_FILE_PATH` (default `"/tmp/alexi-messages"`). Server-only (`Deno.mkdir` /
`Deno.writeTextFile`).

```ts
export const EMAIL_BACKEND = "file";
export const EMAIL_FILE_PATH = "./tmp/sent-mail";
```

Constructor options (`FileEmailBackendOptions`): `filePath`, `failSilently`.

### 4. `MemoryEmailBackend` (`"memory"`) & Testing with `outbox`

Stores every delivered `EmailMessage` in the exported `outbox` array from
`@alexi/core/mail/backends/memory`:

```ts
import { assertEquals } from "@std/assert";
import { configureMailSettings, sendMail } from "@alexi/core/mail";
import { outbox } from "@alexi/core/mail/backends/memory";

Deno.test("sends welcome email", async () => {
  configureMailSettings({
    EMAIL_BACKEND: "memory",
    DEFAULT_FROM_EMAIL: "noreply@example.com",
  });
  outbox.length = 0;

  try {
    const sent = await sendMail(
      "Welcome",
      "Glad you're here.",
      null,
      ["ada@example.com"],
    );

    assertEquals(sent, 1);
    assertEquals(outbox.length, 1);
    assertEquals(outbox[0].subject, "Welcome");
    assertEquals(outbox[0].fromEmail, "noreply@example.com");
    assertEquals(outbox[0].to, ["ada@example.com"]);
  } finally {
    outbox.length = 0;
    configureMailSettings(null);
  }
});
```

When using `@alexi/core/test`, you can also use
`overrideSettings({ EMAIL_BACKEND: "memory" }, async () => { ... })` (ensure
`configureMailSettings(null)` is not overriding `conf` in the same test).

### 5. `DummyEmailBackend` (`"dummy"`)

Discards every message and always returns `0`. Useful when you want email code
paths to run with zero side effects:

```ts
export const EMAIL_BACKEND = "dummy";
```

### Custom Email Backends

Extend `BaseEmailBackend` and implement `sendMessages()`, then pass the
class/instance to `EMAIL_BACKEND` or register a key with `registerBackend()`:

```ts
import { BaseEmailBackend, registerBackend } from "@alexi/core/mail";
import type { EmailMessage } from "@alexi/core/mail";

export class WebhookEmailBackend extends BaseEmailBackend {
  override async sendMessages(messages: EmailMessage[]): Promise<number> {
    let sent = 0;
    for (const msg of messages) {
      const res = await fetch("https://mail-api.example.com/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from: msg.fromEmail,
          to: msg.recipients(),
          subject: msg.subject,
          text: msg.body,
        }),
      });
      if (res.ok) sent++;
      else if (!this.failSilently) {
        throw new Error(`Mail API returned ${res.status}`);
      }
    }
    return sent;
  }
}

registerBackend("webhook", WebhookEmailBackend);
```

## Email Settings Reference

`getHttpApplication()` and `getWorkerApplication()` automatically wire active
project settings into `@alexi/core/mail` via `configureMailSettings(settings)`.

| Setting                | Type                      | Default                 | Description                                                            |
| ---------------------- | ------------------------- | ----------------------- | ---------------------------------------------------------------------- |
| `EMAIL_BACKEND`        | `EmailBackendSpec`        | `"smtp"`                | Backend key, `BaseEmailBackend` instance, or backend class constructor |
| `EMAIL_HOST`           | `string`                  | `"localhost"`           | SMTP server hostname                                                   |
| `EMAIL_PORT`           | `number`                  | `587`                   | SMTP server port                                                       |
| `EMAIL_HOST_USER`      | `string`                  | `""`                    | SMTP authentication username                                           |
| `EMAIL_HOST_PASSWORD`  | `string`                  | `""`                    | SMTP authentication password                                           |
| `EMAIL_USE_TLS`        | `boolean`                 | `false`                 | Upgrade plain connection with STARTTLS (mutually exclusive with SSL)   |
| `EMAIL_USE_SSL`        | `boolean`                 | `false`                 | Connect directly over implicit TLS (mutually exclusive with TLS)       |
| `EMAIL_TIMEOUT`        | `number \| undefined`     | `undefined`             | SMTP connection timeout in milliseconds                                |
| `DEFAULT_FROM_EMAIL`   | `string`                  | `"webmaster@localhost"` | Default `From` address when omitted or `null`                          |
| `SERVER_EMAIL`         | `string`                  | `"root@localhost"`      | `From` address used by `mailAdmins()` and `mailManagers()`             |
| `EMAIL_SUBJECT_PREFIX` | `string`                  | `"[Alexi] "`            | Subject prefix prepended by `mailAdmins()` and `mailManagers()`        |
| `ADMINS`               | `Array<[string, string]>` | `[]`                    | `[name, email]` list notified by `mailAdmins()`                        |
| `MANAGERS`             | `Array<[string, string]>` | `[]`                    | `[name, email]` list notified by `mailManagers()`                      |
| `EMAIL_FILE_PATH`      | `string`                  | `"/tmp/alexi-messages"` | Output directory for `FileEmailBackend`                                |

## Related Guides

- [Settings Reference](./settings.md)
- [Forms](./forms.md)
- [Signals & Exceptions](./signals.md)
- [Testing & `TestClient`](./testing.md)
