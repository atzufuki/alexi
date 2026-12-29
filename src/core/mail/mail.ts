/**
 * Core email sending API for Alexi.
 *
 * Provides high-level helpers ({@link sendMail}, {@link sendMassMail},
 * {@link mailAdmins}, {@link mailManagers}) and the low-level
 * {@link getConnection} factory — mirroring `django.core.mail`.
 *
 * @module @alexi/core/mail
 */

import { BaseEmailBackend } from "./backends/base.ts";
import { ConsoleEmailBackend } from "./backends/console.ts";
import { DummyEmailBackend } from "./backends/dummy.ts";
import { FileEmailBackend } from "./backends/file.ts";
import { MemoryEmailBackend } from "./backends/memory.ts";
import { SmtpEmailBackend } from "./backends/smtp.ts";
import { EmailMessage, EmailMultiAlternatives } from "./message.ts";
import {
  _backendCache,
  type EmailBackendConstructor,
  registerBackend,
} from "./registry.ts";
import { configureMailSettings, getMailSetting } from "./settings.ts";

export { configureMailSettings, getMailSetting, registerBackend };
export type { EmailBackendConstructor };

// Ensure all built-in backends are available without bare side-effect imports.
registerBackend("smtp", SmtpEmailBackend);
registerBackend("console", ConsoleEmailBackend);
registerBackend("file", FileEmailBackend);
registerBackend("memory", MemoryEmailBackend);
registerBackend("dummy", DummyEmailBackend);

/**
 * Valid values for `EMAIL_BACKEND` or the `backend` parameter of
 * {@link getConnection}:
 * - A built-in or registered backend key (`"smtp"`, `"console"`, `"file"`,
 *   `"memory"`, `"dummy"`, or custom key)
 * - A pre-constructed {@link BaseEmailBackend} instance
 * - A {@link BaseEmailBackend} subclass constructor
 */
export type EmailBackendSpec =
  | string
  | BaseEmailBackend
  | EmailBackendConstructor;

// =============================================================================
// getConnection
// =============================================================================

/**
 * Returns an instance of an email backend.
 *
 * When `backend` is omitted, the value of the `EMAIL_BACKEND` setting is
 * used (defaulting to `"smtp"`). Built-in keys (`"smtp"`, `"console"`,
 * `"file"`, `"memory"`, `"dummy"`) work out of the box without any bare
 * side-effect imports. You may also pass a {@link BaseEmailBackend} instance
 * or constructor class directly.
 *
 * Extra keyword arguments are forwarded to the backend constructor.
 *
 * @param backend - Backend key, instance, or constructor class.
 * @param failSilently - Whether the backend should suppress send errors.
 * @param options - Additional options forwarded to the backend constructor.
 * @returns An instantiated {@link BaseEmailBackend}.
 *
 * @example Get the default connection
 * ```ts
 * import { getConnection } from "@alexi/core/mail";
 *
 * const conn = getConnection();
 * await conn.sendMessages([msg1, msg2]);
 * await conn.close();
 * ```
 *
 * @category Connection
 */
export function getConnection(
  backend?: EmailBackendSpec,
  failSilently = false,
  options: Record<string, unknown> = {},
): BaseEmailBackend {
  const spec = backend ??
    _getSetting<EmailBackendSpec>("EMAIL_BACKEND", "smtp");
  return _instantiateBackend(spec, failSilently, options);
}

function _instantiateBackend(
  spec: EmailBackendSpec,
  failSilently: boolean,
  options: Record<string, unknown>,
): BaseEmailBackend {
  // Pre-constructed backend instance
  if (spec instanceof BaseEmailBackend) {
    return spec;
  }

  // Backend class constructor
  if (typeof spec === "function") {
    return new spec({ failSilently, ...options });
  }

  // Registered backend key (all built-in backends are pre-registered)
  if (_backendCache.has(spec)) {
    const Cls = _backendCache.get(spec)!;
    return new Cls({ failSilently, ...options });
  }

  throw new Error(
    `Email backend "${spec}" is not registered. ` +
      `Use a built-in key ("smtp", "console", "file", "memory", "dummy"), ` +
      `pass a BaseEmailBackend instance/class, or call ` +
      `registerBackend("${spec}", YourBackendClass).`,
  );
}

// =============================================================================
// sendMail
// =============================================================================

/**
 * Convenience wrapper for sending a single email.
 *
 * Opens a new connection each time (use {@link sendMassMail} or
 * {@link getConnection} for batch sends).
 *
 * @param subject - Email subject.
 * @param message - Plain-text message body.
 * @param fromEmail - Sender address. Uses `DEFAULT_FROM_EMAIL` when `null`.
 * @param recipientList - List of recipient addresses.
 * @param options.failSilently - Suppress send errors.
 * @param options.authUser - Override `EMAIL_HOST_USER`.
 * @param options.authPassword - Override `EMAIL_HOST_PASSWORD`.
 * @param options.connection - Reuse an existing backend connection.
 * @param options.htmlMessage - If provided, sends a `multipart/alternative`
 *   email with `message` as the plain-text part and `htmlMessage` as
 *   the `text/html` part.
 * @returns `1` on success, `0` on failure (when `failSilently` is `true`).
 *
 * @example Send a plain-text email
 * ```ts
 * import { sendMail } from "@alexi/mail";
 *
 * await sendMail(
 *   "Hello",
 *   "World",
 *   "from@example.com",
 *   ["to@example.com"],
 * );
 * ```
 *
 * @example Send a plain-text + HTML email
 * ```ts
 * await sendMail(
 *   "Hello",
 *   "Plain text version.",
 *   "from@example.com",
 *   ["to@example.com"],
 *   { htmlMessage: "<p>HTML version.</p>" },
 * );
 * ```
 *
 * @category Sending
 */
export async function sendMail(
  subject: string,
  message: string,
  fromEmail: string | null,
  recipientList: string[],
  options: {
    failSilently?: boolean;
    authUser?: string;
    authPassword?: string;
    connection?: BaseEmailBackend;
    htmlMessage?: string;
  } = {},
): Promise<number> {
  const {
    failSilently = false,
    connection,
    htmlMessage,
    authUser,
    authPassword,
  } = options;

  const connOptions: Record<string, unknown> = {};
  if (authUser !== undefined) connOptions.username = authUser;
  if (authPassword !== undefined) connOptions.password = authPassword;

  const conn = connection ??
    getConnection(undefined, failSilently, connOptions);

  const resolvedFrom = fromEmail ??
    _getSetting("DEFAULT_FROM_EMAIL", "webmaster@localhost");

  let email: EmailMessage;

  if (htmlMessage != null) {
    const multi = new EmailMultiAlternatives({
      subject,
      body: message,
      fromEmail: resolvedFrom,
      to: recipientList,
    });
    multi.attachAlternative(htmlMessage, "text/html");
    email = multi;
  } else {
    email = new EmailMessage({
      subject,
      body: message,
      fromEmail: resolvedFrom,
      to: recipientList,
    });
  }

  email.connection = conn;
  return email.send(failSilently);
}

// =============================================================================
// sendMassMail
// =============================================================================

/**
 * A tuple describing a single email for use with {@link sendMassMail}.
 *
 * @category Sending
 */
export type MailTuple = [
  subject: string,
  message: string,
  fromEmail: string,
  recipientList: string[],
];

/**
 * Sends multiple emails using a **single** backend connection.
 *
 * More efficient than calling {@link sendMail} in a loop because the
 * connection (e.g. SMTP session) is established only once.
 *
 * @param dataTuple - Array of {@link MailTuple} values.
 * @param options.failSilently - Suppress send errors.
 * @param options.authUser - Override `EMAIL_HOST_USER`.
 * @param options.authPassword - Override `EMAIL_HOST_PASSWORD`.
 * @param options.connection - Reuse an existing backend connection.
 * @returns Total number of successfully delivered messages.
 *
 * @example
 * ```ts
 * import { sendMassMail } from "@alexi/mail";
 *
 * await sendMassMail([
 *   ["Subject 1", "Body 1", "from@example.com", ["alice@example.com"]],
 *   ["Subject 2", "Body 2", "from@example.com", ["bob@example.com"]],
 * ]);
 * ```
 *
 * @category Sending
 */
export async function sendMassMail(
  dataTuple: MailTuple[],
  options: {
    failSilently?: boolean;
    authUser?: string;
    authPassword?: string;
    connection?: BaseEmailBackend;
  } = {},
): Promise<number> {
  const { failSilently = false, connection, authUser, authPassword } = options;

  const connOptions: Record<string, unknown> = {};
  if (authUser !== undefined) connOptions.username = authUser;
  if (authPassword !== undefined) connOptions.password = authPassword;

  const conn = connection ??
    getConnection(undefined, failSilently, connOptions);

  const messages = dataTuple.map(([subject, message, fromEmail, recipients]) =>
    new EmailMessage({ subject, body: message, fromEmail, to: recipients })
  );

  return conn.sendMessages(messages);
}

// =============================================================================
// mailAdmins / mailManagers
// =============================================================================

/**
 * Sends an email to all addresses listed in the `ADMINS` setting.
 *
 * The subject is prefixed with `EMAIL_SUBJECT_PREFIX` and the From address
 * is taken from `SERVER_EMAIL`.
 *
 * @param subject - Email subject (will be prefixed).
 * @param message - Plain-text message body.
 * @param options.failSilently - Suppress send errors.
 * @param options.connection - Reuse an existing backend connection.
 * @param options.htmlMessage - Optional HTML alternative body.
 *
 * @example
 * ```ts
 * import { mailAdmins } from "@alexi/mail";
 *
 * await mailAdmins("Server error", "500 on /api/users/");
 * ```
 *
 * @category Sending
 */
export async function mailAdmins(
  subject: string,
  message: string,
  options: {
    failSilently?: boolean;
    connection?: BaseEmailBackend;
    htmlMessage?: string;
  } = {},
): Promise<void> {
  const admins: Array<[string, string]> = _getSetting("ADMINS", []);
  if (!admins.length) return;
  const recipients = admins.map(([, email]) => email);
  const prefix: string = _getSetting("EMAIL_SUBJECT_PREFIX", "[Alexi] ");
  const serverEmail: string = _getSetting("SERVER_EMAIL", "root@localhost");
  await sendMail(prefix + subject, message, serverEmail, recipients, options);
}

/**
 * Sends an email to all addresses listed in the `MANAGERS` setting.
 *
 * The subject is prefixed with `EMAIL_SUBJECT_PREFIX` and the From address
 * is taken from `SERVER_EMAIL`.
 *
 * @param subject - Email subject (will be prefixed).
 * @param message - Plain-text message body.
 * @param options.failSilently - Suppress send errors.
 * @param options.connection - Reuse an existing backend connection.
 * @param options.htmlMessage - Optional HTML alternative body.
 *
 * @example
 * ```ts
 * import { mailManagers } from "@alexi/mail";
 *
 * await mailManagers("New signup", "User john@example.com signed up.");
 * ```
 *
 * @category Sending
 */
export async function mailManagers(
  subject: string,
  message: string,
  options: {
    failSilently?: boolean;
    connection?: BaseEmailBackend;
    htmlMessage?: string;
  } = {},
): Promise<void> {
  const managers: Array<[string, string]> = _getSetting("MANAGERS", []);
  if (!managers.length) return;
  const recipients = managers.map(([, email]) => email);
  const prefix: string = _getSetting("EMAIL_SUBJECT_PREFIX", "[Alexi] ");
  const serverEmail: string = _getSetting("SERVER_EMAIL", "root@localhost");
  await sendMail(prefix + subject, message, serverEmail, recipients, options);
}

// =============================================================================
// Settings helper
// =============================================================================

// Internal alias used within this module
const _getSetting = getMailSetting;
