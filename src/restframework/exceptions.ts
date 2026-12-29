/**
 * Exception hierarchy and centralized exception handler for Alexi REST Framework.
 *
 * Mirrors Django REST Framework's `rest_framework.exceptions` and
 * `rest_framework.views.exception_handler`.
 *
 * @module @alexi/restframework/exceptions
 */

import {
  BadRequest as CoreBadRequest,
  Http404,
  PermissionDenied as CorePermissionDenied,
  ValidationError as CoreValidationError,
} from "@alexi/core/exceptions";
import { ForbiddenError, UnauthorizedError } from "@alexi/core/middleware";
import {
  HTTP_400_BAD_REQUEST,
  HTTP_401_UNAUTHORIZED,
  HTTP_403_FORBIDDEN,
  HTTP_404_NOT_FOUND,
  HTTP_405_METHOD_NOT_ALLOWED,
  HTTP_406_NOT_ACCEPTABLE,
  HTTP_415_UNSUPPORTED_MEDIA_TYPE,
  HTTP_429_TOO_MANY_REQUESTS,
  HTTP_500_INTERNAL_SERVER_ERROR,
} from "./status.ts";

// ============================================================================
// Types
// ============================================================================

/**
 * Recursive detail payload supported by {@link APIException} and
 * {@link ValidationError}.
 */
export type ErrorDetail =
  | string
  | string[]
  | Record<string, unknown>
  | Array<Record<string, unknown> | string[]>;

/**
 * Validation errors mapped by field name (supporting nested serializer errors).
 */
export type ValidationErrorDetail =
  | string[]
  | ValidationErrors
  | Array<ValidationErrors | string[]>;

/**
 * Validation errors dictionary keyed by field name.
 */
export interface ValidationErrors {
  [field: string]: ValidationErrorDetail;
}

/**
 * Context passed to an {@link ExceptionHandler}.
 */
export interface ExceptionHandlerContext {
  /** The view or viewset instance that handled the request. */
  view?: unknown;
  /** The incoming HTTP request. */
  request?: Request;
  /** Matched URL parameters. */
  params?: Record<string, string>;
  /** Current action name (for ViewSets) or HTTP method. */
  action?: string;
}

/**
 * Function that translates a thrown error into an HTTP {@link Response}, or
 * returns `null` when the error is unhandled.
 */
export type ExceptionHandler = (
  error: unknown,
  context: ExceptionHandlerContext,
) => Response | null | Promise<Response | null>;

// ============================================================================
// Base APIException
// ============================================================================

/**
 * Base class for all REST Framework exceptions.
 *
 * Subclasses should declare `statusCode`, `defaultDetail`, and `defaultCode`.
 *
 * @example
 * ```ts
 * class ServiceUnavailable extends APIException {
 *   override statusCode = 503;
 *   override defaultDetail = "Service temporarily unavailable, try again later.";
 *   override defaultCode = "service_unavailable";
 * }
 * ```
 */
export class APIException extends Error {
  /** HTTP status code returned for this exception. */
  statusCode: number = HTTP_500_INTERNAL_SERVER_ERROR;

  /** Default human-readable detail message. */
  defaultDetail: string = "A server error occurred.";

  /** Default machine-readable error code. */
  defaultCode: string = "error";

  /** Internal override for error detail (falls back to `defaultDetail`). */
  private _detail?: ErrorDetail;

  /** Internal override for error code (falls back to `defaultCode`). */
  private _code?: string;

  /** Optional extra HTTP response headers (e.g., `Allow`, `Retry-After`). */
  headers?: Record<string, string>;

  /**
   * Create a new API exception.
   *
   * @param detail Optional error detail overriding `defaultDetail`.
   * @param code Optional machine-readable error code overriding `defaultCode`.
   */
  constructor(
    detail?: ErrorDetail,
    code?: string,
  ) {
    const message = detail !== undefined
      ? (typeof detail === "string" ? detail : JSON.stringify(detail))
      : "A server error occurred.";
    super(message);
    this.name = new.target.name;
    this._detail = detail;
    this._code = code;
  }

  /** Structured error detail (string, array, or object). */
  get detail(): ErrorDetail {
    return this._detail !== undefined ? this._detail : this.defaultDetail;
  }

  set detail(value: ErrorDetail) {
    this._detail = value;
  }

  /** Machine-readable error code. */
  get code(): string {
    return this._code !== undefined ? this._code : this.defaultCode;
  }

  set code(value: string) {
    this._code = value;
  }

  /**
   * Return the full structured detail including machine-readable error code.
   */
  getFullDetails(): { message: ErrorDetail; code: string } {
    return {
      message: this.detail,
      code: this.code,
    };
  }
}

// ============================================================================
// 4xx Client Error Exceptions
// ============================================================================

/**
 * Raised when input validation fails (`400 Bad Request`).
 *
 * Supports both DRF-style construction (`new ValidationError({ field: ["..."] })`,
 * `new ValidationError(["..."])`, `new ValidationError("...")`) and legacy
 * Alexi construction (`new ValidationError("message", fieldErrors)` and
 * `ValidationError.fromFieldErrors(errors)`).
 */
export class ValidationError extends APIException {
  override statusCode: number = HTTP_400_BAD_REQUEST;
  override defaultDetail: string = "Invalid input.";
  override defaultCode: string = "invalid";

  /** Optional field-level validation errors (when constructed with field errors). */
  readonly fieldErrors?: ValidationErrors;

  /**
   * Create a validation error.
   *
   * @param detail Error message, array of messages, or field error map.
   * @param fieldErrorsOrCode Optional field error map (legacy signature) or error code string.
   */
  constructor(
    detail?: ErrorDetail,
    fieldErrorsOrCode?: ValidationErrors | string,
  ) {
    const isLegacyFieldErrors = fieldErrorsOrCode !== undefined &&
      typeof fieldErrorsOrCode === "object" &&
      !Array.isArray(fieldErrorsOrCode);

    const effectiveDetail: ErrorDetail = isLegacyFieldErrors
      ? fieldErrorsOrCode
      : (detail ?? "Invalid input.");
    const effectiveCode = typeof fieldErrorsOrCode === "string"
      ? fieldErrorsOrCode
      : "invalid";

    super(effectiveDetail, effectiveCode);
    this.statusCode = HTTP_400_BAD_REQUEST;
    this.defaultDetail = "Invalid input.";
    this.defaultCode = "invalid";

    if (isLegacyFieldErrors) {
      this.fieldErrors = fieldErrorsOrCode;
      if (typeof detail === "string") {
        this.message = detail;
      }
    } else if (
      detail !== undefined &&
      typeof detail === "object" &&
      !Array.isArray(detail)
    ) {
      this.fieldErrors = detail as ValidationErrors;
    }
  }

  /**
   * Create a {@link ValidationError} from a field-errors dictionary.
   */
  static fromFieldErrors(errors: ValidationErrors): ValidationError {
    return new ValidationError("Validation error", errors);
  }
}

/**
 * Raised when the request body cannot be parsed (`400 Bad Request`).
 */
export class ParseError extends APIException {
  override statusCode: number = HTTP_400_BAD_REQUEST;
  override defaultDetail: string = "Malformed request.";
  override defaultCode: string = "parse_error";

  constructor(detail?: ErrorDetail, code?: string) {
    super(detail ?? "Malformed request.", code ?? "parse_error");
    this.statusCode = HTTP_400_BAD_REQUEST;
    this.defaultDetail = "Malformed request.";
    this.defaultCode = "parse_error";
  }
}

/**
 * Raised when authentication credentials are invalid (`401 Unauthorized`).
 */
export class AuthenticationFailed extends APIException {
  override statusCode: number = HTTP_401_UNAUTHORIZED;
  override defaultDetail: string = "Incorrect authentication credentials.";
  override defaultCode: string = "authentication_failed";

  constructor(detail?: ErrorDetail, code?: string) {
    super(
      detail ?? "Incorrect authentication credentials.",
      code ?? "authentication_failed",
    );
    this.statusCode = HTTP_401_UNAUTHORIZED;
    this.defaultDetail = "Incorrect authentication credentials.";
    this.defaultCode = "authentication_failed";
  }
}

/**
 * Raised when authentication credentials were not provided (`401 Unauthorized`).
 */
export class NotAuthenticated extends APIException {
  override statusCode: number = HTTP_401_UNAUTHORIZED;
  override defaultDetail: string =
    "Authentication credentials were not provided.";
  override defaultCode: string = "not_authenticated";

  constructor(detail?: ErrorDetail, code?: string) {
    super(
      detail ?? "Authentication credentials were not provided.",
      code ?? "not_authenticated",
    );
    this.statusCode = HTTP_401_UNAUTHORIZED;
    this.defaultDetail = "Authentication credentials were not provided.";
    this.defaultCode = "not_authenticated";
  }
}

/**
 * Raised when an authenticated user lacks permission (`403 Forbidden`).
 */
export class PermissionDenied extends APIException {
  override statusCode: number = HTTP_403_FORBIDDEN;
  override defaultDetail: string =
    "You do not have permission to perform this action.";
  override defaultCode: string = "permission_denied";

  constructor(detail?: ErrorDetail, code?: string) {
    super(
      detail ?? "You do not have permission to perform this action.",
      code ?? "permission_denied",
    );
    this.statusCode = HTTP_403_FORBIDDEN;
    this.defaultDetail = "You do not have permission to perform this action.";
    this.defaultCode = "permission_denied";
  }
}

/**
 * Raised when a requested resource cannot be found (`404 Not Found`).
 */
export class NotFound extends APIException {
  override statusCode: number = HTTP_404_NOT_FOUND;
  override defaultDetail: string = "Not found.";
  override defaultCode: string = "not_found";

  constructor(detail?: ErrorDetail, code?: string) {
    super(detail ?? "Not found.", code ?? "not_found");
    this.statusCode = HTTP_404_NOT_FOUND;
    this.defaultDetail = "Not found.";
    this.defaultCode = "not_found";
  }
}

/**
 * Raised when an HTTP method is not allowed on an endpoint (`405 Method Not Allowed`).
 */
export class MethodNotAllowed extends APIException {
  override statusCode: number = HTTP_405_METHOD_NOT_ALLOWED;
  override defaultDetail: string = "Method not allowed.";
  override defaultCode: string = "method_not_allowed";

  /** The disallowed HTTP method name. */
  readonly method: string;

  /** Allowed methods on the target endpoint, if known. */
  readonly allowedMethods?: string[];

  constructor(
    method: string,
    detail?: ErrorDetail,
    allowedMethods?: string[],
    code?: string,
  ) {
    const resolvedDetail = detail ?? `Method "${method}" not allowed.`;
    super(resolvedDetail, code ?? "method_not_allowed");
    this.statusCode = HTTP_405_METHOD_NOT_ALLOWED;
    this.defaultDetail = "Method not allowed.";
    this.defaultCode = "method_not_allowed";
    this.method = method;
    this.allowedMethods = allowedMethods;
    if (allowedMethods && allowedMethods.length > 0) {
      this.headers = { Allow: allowedMethods.join(", ") };
    }
  }
}

/**
 * Raised when content negotiation fails to match the `Accept` header
 * (`406 Not Acceptable`).
 */
export class NotAcceptable extends APIException {
  override statusCode: number = HTTP_406_NOT_ACCEPTABLE;
  override defaultDetail: string =
    "Could not satisfy the request Accept header.";
  override defaultCode: string = "not_acceptable";

  /** Available media types supported by the endpoint. */
  readonly availableRenderers?: string[];

  constructor(
    detail?: ErrorDetail,
    availableRenderers?: string[],
    code?: string,
  ) {
    super(
      detail ?? "Could not satisfy the request Accept header.",
      code ?? "not_acceptable",
    );
    this.statusCode = HTTP_406_NOT_ACCEPTABLE;
    this.defaultDetail = "Could not satisfy the request Accept header.";
    this.defaultCode = "not_acceptable";
    this.availableRenderers = availableRenderers;
    const headers: Record<string, string> = { Vary: "Accept" };
    if (availableRenderers && availableRenderers.length > 0) {
      headers["Accept"] = availableRenderers.join(", ");
    }
    this.headers = headers;
  }
}

/**
 * Raised when no configured parser can handle the request `Content-Type`
 * (`415 Unsupported Media Type`).
 */
export class UnsupportedMediaType extends APIException {
  override statusCode: number = HTTP_415_UNSUPPORTED_MEDIA_TYPE;
  override defaultDetail: string = "Unsupported media type in request.";
  override defaultCode: string = "unsupported_media_type";

  /** The unsupported Content-Type media type. */
  readonly mediaType: string;

  constructor(mediaType: string, detail?: ErrorDetail, code?: string) {
    const resolvedDetail = detail ??
      `Unsupported media type "${mediaType}" in request.`;
    super(resolvedDetail, code ?? "unsupported_media_type");
    this.statusCode = HTTP_415_UNSUPPORTED_MEDIA_TYPE;
    this.defaultDetail = "Unsupported media type in request.";
    this.defaultCode = "unsupported_media_type";
    this.mediaType = mediaType;
  }
}

/**
 * Raised when a request is rate-limited (`429 Too Many Requests`).
 */
export class Throttled extends APIException {
  override statusCode: number = HTTP_429_TOO_MANY_REQUESTS;
  override defaultDetail: string = "Request was throttled.";
  override defaultCode: string = "throttled";

  /** Seconds until the next request will be allowed, if known. */
  readonly wait: number | null;

  constructor(
    wait: number | null = null,
    detail?: ErrorDetail,
    code?: string,
  ) {
    const resolvedDetail = detail ??
      (wait != null
        ? `Request was throttled. Expected available in ${wait} seconds.`
        : "Request was throttled.");
    super(resolvedDetail, code ?? "throttled");
    this.statusCode = HTTP_429_TOO_MANY_REQUESTS;
    this.defaultDetail = "Request was throttled.";
    this.defaultCode = "throttled";
    this.wait = wait;
    if (wait != null) {
      this.headers = { "Retry-After": String(wait) };
    }
  }
}

// ============================================================================
// Centralized Exception Handler
// ============================================================================

/**
 * Default DRF-style exception handler.
 *
 * Converts {@link APIException} subclasses, core Alexi HTTP exceptions
 * (`Http404`, `PermissionDenied`, `BadRequest`, `ValidationError`), and
 * middleware auth errors (`UnauthorizedError`, `ForbiddenError`) into
 * structured JSON {@link Response} objects.
 *
 * Returns `null` for unhandled errors so callers can either convert them into
 * a `500 Internal Server Error` response or let middleware handle them.
 *
 * @param error The thrown error value.
 * @param _context Request and view context.
 * @returns A JSON `Response` for recognized exceptions, or `null`.
 */
export function exceptionHandler(
  error: unknown,
  _context: ExceptionHandlerContext = {},
): Response | null {
  if (error instanceof APIException) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(error.headers ?? {}),
    };

    const body = typeof error.detail === "string"
      ? { detail: error.detail }
      : error.detail;

    return new Response(JSON.stringify(body), {
      status: error.statusCode,
      headers,
    });
  }

  if (error instanceof Http404) {
    return Response.json(
      { detail: error.message || "Not found." },
      { status: HTTP_404_NOT_FOUND },
    );
  }

  if (error instanceof CorePermissionDenied) {
    return Response.json(
      { detail: error.message || "Permission denied." },
      { status: HTTP_403_FORBIDDEN },
    );
  }

  if (error instanceof CoreBadRequest) {
    return Response.json(
      { detail: error.message || "Bad request." },
      { status: HTTP_400_BAD_REQUEST },
    );
  }

  if (error instanceof CoreValidationError) {
    return Response.json(error.errorDict, { status: HTTP_400_BAD_REQUEST });
  }

  if (error instanceof UnauthorizedError) {
    return Response.json(
      { detail: error.message || "Authentication required." },
      { status: HTTP_401_UNAUTHORIZED },
    );
  }

  if (error instanceof ForbiddenError) {
    return Response.json(
      { detail: error.message || "Permission denied." },
      { status: HTTP_403_FORBIDDEN },
    );
  }

  return null;
}
