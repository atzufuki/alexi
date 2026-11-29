/**
 * Alexi Core Exceptions
 *
 * Django-aligned exception hierarchy (`django.core.exceptions` + `Http404`).
 *
 * @module @alexi/core/exceptions
 */

/**
 * Raised when Alexi is somehow improperly configured — for example, when a
 * required setting is missing or invalid.
 *
 * Mirrors `django.core.exceptions.ImproperlyConfigured`.
 */
export class ImproperlyConfigured extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImproperlyConfigured";
  }
}

/**
 * Raised when a user has performed an operation that should be considered
 * suspicious from a security perspective (e.g. path traversal, invalid host,
 * tampered session/token).
 *
 * Mirrors `django.core.exceptions.SuspiciousOperation`.
 */
export class SuspiciousOperation extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SuspiciousOperation";
  }
}

/**
 * Raised when the `Host` header of an HTTP request does not match
 * `ALLOWED_HOSTS`.
 *
 * Mirrors `django.core.exceptions.DisallowedHost`.
 */
export class DisallowedHost extends SuspiciousOperation {
  constructor(message: string) {
    super(message);
    this.name = "DisallowedHost";
  }
}

/**
 * Raised when a user does not have permission to perform the requested action.
 *
 * Mirrors `django.core.exceptions.PermissionDenied`.
 */
export class PermissionDenied extends Error {
  readonly status = 403;

  constructor(message = "Permission denied") {
    super(message);
    this.name = "PermissionDenied";
  }
}

/**
 * Raised when the client sent an invalid or malformed request.
 *
 * Mirrors `django.core.exceptions.BadRequest`.
 */
export class BadRequest extends Error {
  readonly status = 400;

  constructor(message = "Bad request") {
    super(message);
    this.name = "BadRequest";
  }
}

/**
 * Raised by a view or shortcut (such as `getObjectOr404()`) when a requested
 * resource does not exist.
 *
 * Mirrors `django.http.Http404`.
 */
export class Http404 extends Error {
  readonly status = 404;

  constructor(message = "Not found") {
    super(message);
    this.name = "Http404";
  }
}

/**
 * Raised by a middleware constructor during initialization to indicate that
 * it is not needed in the current configuration and should be skipped.
 *
 * Mirrors `django.core.exceptions.MiddlewareNotUsed`.
 */
export class MiddlewareNotUsed extends Error {
  constructor(message = "") {
    super(message);
    this.name = "MiddlewareNotUsed";
  }
}

/**
 * Raised when model or field validation fails (e.g. from `Model.clean()`,
 * `Model.cleanFields()`, `Model.validateUnique()`, or `Model.fullClean()`).
 *
 * Mirrors `django.core.exceptions.ValidationError`.
 */
export class ValidationError extends Error {
  /** Mapping of field name (or `"__all__"` for non-field errors) to error messages. */
  readonly errorDict: Record<string, string[]>;

  constructor(
    errors: string | string[] | Record<string, string | string[]>,
  ) {
    const errorDict: Record<string, string[]> = {};
    if (typeof errors === "string") {
      errorDict["__all__"] = [errors];
    } else if (Array.isArray(errors)) {
      errorDict["__all__"] = [...errors];
    } else {
      for (const [key, val] of Object.entries(errors)) {
        errorDict[key] = Array.isArray(val) ? [...val] : [val];
      }
    }

    const summary = Object.entries(errorDict)
      .map(([k, msgs]) =>
        k === "__all__" ? msgs.join("; ") : `${k}: ${msgs.join("; ")}`
      )
      .join(" | ");
    super(summary || "Validation error");
    this.name = "ValidationError";
    this.errorDict = errorDict;
  }

  /** Flat list of all error messages across all fields. */
  get messages(): string[] {
    return Object.values(this.errorDict).flat();
  }
}
