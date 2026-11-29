/**
 * Request body parsers for Alexi REST Framework.
 *
 * Mirrors Django REST Framework's `rest_framework.parsers` module, providing
 * pluggable parsers configured via `parserClasses` on `APIView` and `ViewSet`.
 *
 * @module @alexi/restframework/parsers/parsers
 */

import { ParseError, UnsupportedMediaType } from "../exceptions.ts";

// ============================================================================
// Types
// ============================================================================

/**
 * Parser class constructor type.
 */
export interface ParserClass {
  /** Construct a new parser instance. */
  new (): BaseParser;
}

// ============================================================================
// Base Parser
// ============================================================================

/**
 * Base class for all request body parsers.
 *
 * Subclasses declare `mediaType` (e.g. `"application/json"`) and implement
 * `parse(request)` to convert the HTTP request body into structured data.
 *
 * @example
 * ```ts
 * class PlainTextParser extends BaseParser {
 *   readonly mediaType = "text/plain";
 *
 *   async parse(request: Request): Promise<Record<string, unknown>> {
 *     return { text: await request.text() };
 *   }
 * }
 * ```
 */
export abstract class BaseParser {
  /**
   * The MIME media type handled by this parser (e.g. `"application/json"`).
   */
  abstract readonly mediaType: string;

  /**
   * Check whether this parser handles the given `Content-Type` header value.
   *
   * Parameters such as `; charset=utf-8` or `; boundary=...` are ignored.
   */
  matches(contentType: string): boolean {
    const incoming = extractMediaType(contentType);
    const pattern = this.mediaType.toLowerCase();

    if (pattern === "*/*") {
      return true;
    }

    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1); // e.g. "text/"
      return incoming.startsWith(prefix);
    }

    return incoming === pattern;
  }

  /**
   * Parse the incoming HTTP request body into a JavaScript value.
   *
   * Should throw {@link ParseError} when the body is malformed.
   */
  abstract parse(request: Request): Promise<unknown>;
}

// ============================================================================
// Built-in Parsers
// ============================================================================

/**
 * Parses JSON request bodies (`application/json`).
 */
export class JSONParser extends BaseParser {
  readonly mediaType = "application/json";

  override matches(contentType: string): boolean {
    const incoming = extractMediaType(contentType);
    return incoming === "application/json" || incoming.endsWith("+json");
  }

  override async parse(request: Request): Promise<unknown> {
    let text: string;
    try {
      text = await request.text();
    } catch (err) {
      throw new ParseError(
        `JSON parse error - ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    if (text.trim() === "") {
      return {};
    }

    try {
      return JSON.parse(text);
    } catch (err) {
      throw new ParseError(
        `JSON parse error - ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}

/**
 * Parses HTML form-encoded request bodies (`application/x-www-form-urlencoded`).
 *
 * Repeated keys are collected into an array of strings; single keys are stored
 * as plain strings.
 */
export class FormParser extends BaseParser {
  readonly mediaType = "application/x-www-form-urlencoded";

  override async parse(request: Request): Promise<Record<string, unknown>> {
    let text: string;
    try {
      text = await request.text();
    } catch (err) {
      throw new ParseError(
        `Form parse error - ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    const params = new URLSearchParams(text);
    const data: Record<string, unknown> = {};

    for (const [key, value] of params.entries()) {
      if (key in data) {
        const existing = data[key];
        if (Array.isArray(existing)) {
          existing.push(value);
        } else {
          data[key] = [existing, value];
        }
      } else {
        data[key] = value;
      }
    }

    return data;
  }
}

/**
 * Parses multipart HTML form data (`multipart/form-data`), preserving
 * {@link File} objects for serializer {@link FileField} / {@link ImageField}
 * fields.
 */
export class MultiPartParser extends BaseParser {
  readonly mediaType = "multipart/form-data";

  override async parse(request: Request): Promise<Record<string, unknown>> {
    let formData: FormData;
    try {
      formData = await request.formData();
    } catch (err) {
      throw new ParseError(
        `Multipart form parse error - ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    const data: Record<string, unknown> = {};
    for (const [key, value] of formData.entries()) {
      if (key in data) {
        const existing = data[key];
        if (Array.isArray(existing)) {
          existing.push(value);
        } else {
          data[key] = [existing, value];
        }
      } else {
        data[key] = value;
      }
    }

    return data;
  }
}

// ============================================================================
// Parser Selection & Request Parsing Helpers
// ============================================================================

/**
 * Default parser classes enabled on `APIView` and `ViewSet`.
 */
export const DEFAULT_PARSER_CLASSES: ParserClass[] = [
  JSONParser,
  FormParser,
  MultiPartParser,
];

/**
 * Extract the normalized MIME type (without parameters) from a `Content-Type`
 * header value.
 */
export function extractMediaType(contentType: string): string {
  return contentType.split(";")[0].trim().toLowerCase();
}

/**
 * Select the first parser matching the request's `Content-Type` header.
 *
 * When no `Content-Type` header is present on the request, falls back to
 * {@link JSONParser} if configured, or the first parser in the list.
 *
 * Returns `null` when an explicit `Content-Type` is present and no configured
 * parser matches it (callers should respond with `415 Unsupported Media Type`).
 */
export function selectParser(
  request: Request,
  parsers: BaseParser[],
): BaseParser | null {
  if (parsers.length === 0) {
    return null;
  }

  const contentType = request.headers.get("content-type");
  if (!contentType || contentType.trim() === "") {
    return parsers.find((p) => p instanceof JSONParser) ?? parsers[0];
  }

  // Note: Deno's Request constructor automatically sets "text/plain;charset=UTF-8"
  // when a string body is passed without an explicit Content-Type header.
  // Check exact parser matches first.
  for (const parser of parsers) {
    if (parser.matches(contentType)) {
      return parser;
    }
  }

  return null;
}

/**
 * Parse a request body using the given parser instances (or the default
 * `[JSONParser, FormParser, MultiPartParser]` set).
 *
 * Throws {@link UnsupportedMediaType} (`415`) if the request has a
 * `Content-Type` not supported by any configured parser, or {@link ParseError}
 * (`400`) if the body is malformed.
 */
export async function parseRequestWithParsers(
  request: Request,
  parsers?: BaseParser[],
): Promise<unknown> {
  const activeParsers = parsers ??
    DEFAULT_PARSER_CLASSES.map((Cls) => new Cls());

  const contentType = request.headers.get("content-type");
  const parser = selectParser(request, activeParsers);

  if (!parser) {
    throw new UnsupportedMediaType(
      contentType ? extractMediaType(contentType) : "unknown",
    );
  }

  return await parser.parse(request);
}
