/**
 * Flash `Message` value object for Alexi.
 *
 * Mirrors `django.contrib.messages.storage.base.Message`.
 *
 * @module @alexi/core/messages/message
 */

import { getLevelTags } from "./constants.ts";

/**
 * Compact JSON-serializable representation of a {@link Message}.
 */
export interface SerializedMessage {
  /** Numeric level constant (e.g. `25` for `SUCCESS`). */
  l: number;
  /** Message text. */
  m: string;
  /** Optional extra CSS tags. */
  t?: string;
}

/**
 * Represents a single flash notification message.
 *
 * In DTL templates:
 * - `{{ message }}` renders `message.message` (via `toString()`).
 * - `{{ message.tags }}` renders `extraTags` + `levelTag` separated by a space.
 * - `{{ message.level }}` and `{{ message.levelTag }}` expose level metadata.
 */
export class Message {
  /** Numeric severity level (e.g. `INFO = 20`, `SUCCESS = 25`, `ERROR = 40`). */
  readonly level: number;

  /** Human-readable message text. */
  readonly message: string;

  /** Space-separated extra tags supplied when the message was created. */
  readonly extraTags: string;

  constructor(level: number, message: string, extraTags = "") {
    this.level = level;
    this.message = String(message);
    this.extraTags = extraTags;
  }

  /**
   * The CSS tag associated with this message's {@link level} (e.g. `"success"`,
   * `"error"`), resolved against `MESSAGE_TAGS` / `DEFAULT_TAGS`.
   */
  get levelTag(): string {
    return getLevelTags()[this.level] ?? "";
  }

  /**
   * Combined space-separated CSS tags (`extraTags` followed by `levelTag`),
   * matching Django's `Message.tags`.
   */
  get tags(): string {
    const parts: string[] = [];
    if (this.extraTags) parts.push(this.extraTags);
    if (this.levelTag) parts.push(this.levelTag);
    return parts.join(" ");
  }

  /**
   * Return the message text so `{{ message }}` renders cleanly in templates.
   */
  toString(): string {
    return this.message;
  }

  /**
   * Serialize to a compact JSON object for cookie/session storage.
   */
  toJSON(): SerializedMessage {
    return this.extraTags
      ? { l: this.level, m: this.message, t: this.extraTags }
      : { l: this.level, m: this.message };
  }

  /**
   * Deserialize from a {@link SerializedMessage} object.
   */
  static fromJSON(raw: unknown): Message | null {
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.l !== "number" || typeof obj.m !== "string") {
      return null;
    }
    const extraTags = typeof obj.t === "string" ? obj.t : "";
    return new Message(obj.l, obj.m, extraTags);
  }
}
