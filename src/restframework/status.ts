/**
 * HTTP status code constants and classification helpers for Alexi REST Framework.
 *
 * Mirrors Django REST Framework's `rest_framework.status` module.
 *
 * @module @alexi/restframework/status
 */

// ============================================================================
// Informational - 1xx
// ============================================================================

/** 100 Continue */
export const HTTP_100_CONTINUE = 100 as const;
/** 101 Switching Protocols */
export const HTTP_101_SWITCHING_PROTOCOLS = 101 as const;
/** 102 Processing */
export const HTTP_102_PROCESSING = 102 as const;
/** 103 Early Hints */
export const HTTP_103_EARLY_HINTS = 103 as const;

// ============================================================================
// Successful - 2xx
// ============================================================================

/** 200 OK */
export const HTTP_200_OK = 200 as const;
/** 201 Created */
export const HTTP_201_CREATED = 201 as const;
/** 202 Accepted */
export const HTTP_202_ACCEPTED = 202 as const;
/** 203 Non-Authoritative Information */
export const HTTP_203_NON_AUTHORITATIVE_INFORMATION = 203 as const;
/** 204 No Content */
export const HTTP_204_NO_CONTENT = 204 as const;
/** 205 Reset Content */
export const HTTP_205_RESET_CONTENT = 205 as const;
/** 206 Partial Content */
export const HTTP_206_PARTIAL_CONTENT = 206 as const;
/** 207 Multi-Status */
export const HTTP_207_MULTI_STATUS = 207 as const;
/** 208 Already Reported */
export const HTTP_208_ALREADY_REPORTED = 208 as const;
/** 226 IM Used */
export const HTTP_226_IM_USED = 226 as const;

// ============================================================================
// Redirection - 3xx
// ============================================================================

/** 300 Multiple Choices */
export const HTTP_300_MULTIPLE_CHOICES = 300 as const;
/** 301 Moved Permanently */
export const HTTP_301_MOVED_PERMANENTLY = 301 as const;
/** 302 Found */
export const HTTP_302_FOUND = 302 as const;
/** 303 See Other */
export const HTTP_303_SEE_OTHER = 303 as const;
/** 304 Not Modified */
export const HTTP_304_NOT_MODIFIED = 304 as const;
/** 305 Use Proxy */
export const HTTP_305_USE_PROXY = 305 as const;
/** 307 Temporary Redirect */
export const HTTP_307_TEMPORARY_REDIRECT = 307 as const;
/** 308 Permanent Redirect */
export const HTTP_308_PERMANENT_REDIRECT = 308 as const;

// ============================================================================
// Client Error - 4xx
// ============================================================================

/** 400 Bad Request */
export const HTTP_400_BAD_REQUEST = 400 as const;
/** 401 Unauthorized */
export const HTTP_401_UNAUTHORIZED = 401 as const;
/** 402 Payment Required */
export const HTTP_402_PAYMENT_REQUIRED = 402 as const;
/** 403 Forbidden */
export const HTTP_403_FORBIDDEN = 403 as const;
/** 404 Not Found */
export const HTTP_404_NOT_FOUND = 404 as const;
/** 405 Method Not Allowed */
export const HTTP_405_METHOD_NOT_ALLOWED = 405 as const;
/** 406 Not Acceptable */
export const HTTP_406_NOT_ACCEPTABLE = 406 as const;
/** 407 Proxy Authentication Required */
export const HTTP_407_PROXY_AUTHENTICATION_REQUIRED = 407 as const;
/** 408 Request Timeout */
export const HTTP_408_REQUEST_TIMEOUT = 408 as const;
/** 409 Conflict */
export const HTTP_409_CONFLICT = 409 as const;
/** 410 Gone */
export const HTTP_410_GONE = 410 as const;
/** 411 Length Required */
export const HTTP_411_LENGTH_REQUIRED = 411 as const;
/** 412 Precondition Failed */
export const HTTP_412_PRECONDITION_FAILED = 412 as const;
/** 413 Request Entity Too Large */
export const HTTP_413_REQUEST_ENTITY_TOO_LARGE = 413 as const;
/** 414 Request-URI Too Long */
export const HTTP_414_REQUEST_URI_TOO_LONG = 414 as const;
/** 415 Unsupported Media Type */
export const HTTP_415_UNSUPPORTED_MEDIA_TYPE = 415 as const;
/** 416 Requested Range Not Satisfiable */
export const HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE = 416 as const;
/** 417 Expectation Failed */
export const HTTP_417_EXPECTATION_FAILED = 417 as const;
/** 418 I'm a teapot */
export const HTTP_418_IM_A_TEAPOT = 418 as const;
/** 422 Unprocessable Entity */
export const HTTP_422_UNPROCESSABLE_ENTITY = 422 as const;
/** 423 Locked */
export const HTTP_423_LOCKED = 423 as const;
/** 424 Failed Dependency */
export const HTTP_424_FAILED_DEPENDENCY = 424 as const;
/** 426 Upgrade Required */
export const HTTP_426_UPGRADE_REQUIRED = 426 as const;
/** 428 Precondition Required */
export const HTTP_428_PRECONDITION_REQUIRED = 428 as const;
/** 429 Too Many Requests */
export const HTTP_429_TOO_MANY_REQUESTS = 429 as const;
/** 431 Request Header Fields Too Large */
export const HTTP_431_REQUEST_HEADER_FIELDS_TOO_LARGE = 431 as const;
/** 451 Unavailable For Legal Reasons */
export const HTTP_451_UNAVAILABLE_FOR_LEGAL_REASONS = 451 as const;

// ============================================================================
// Server Error - 5xx
// ============================================================================

/** 500 Internal Server Error */
export const HTTP_500_INTERNAL_SERVER_ERROR = 500 as const;
/** 501 Not Implemented */
export const HTTP_501_NOT_IMPLEMENTED = 501 as const;
/** 502 Bad Gateway */
export const HTTP_502_BAD_GATEWAY = 502 as const;
/** 503 Service Unavailable */
export const HTTP_503_SERVICE_UNAVAILABLE = 503 as const;
/** 504 Gateway Timeout */
export const HTTP_504_GATEWAY_TIMEOUT = 504 as const;
/** 505 HTTP Version Not Supported */
export const HTTP_505_HTTP_VERSION_NOT_SUPPORTED = 505 as const;
/** 507 Insufficient Storage */
export const HTTP_507_INSUFFICIENT_STORAGE = 507 as const;
/** 508 Loop Detected */
export const HTTP_508_LOOP_DETECTED = 508 as const;
/** 510 Not Extended */
export const HTTP_510_NOT_EXTENDED = 510 as const;
/** 511 Network Authentication Required */
export const HTTP_511_NETWORK_AUTHENTICATION_REQUIRED = 511 as const;

// ============================================================================
// Classification Helpers
// ============================================================================

/** Return `true` for 1xx informational status codes. */
export function isInformational(code: number): boolean {
  return code >= 100 && code <= 199;
}

/** Return `true` for 2xx successful status codes. */
export function isSuccess(code: number): boolean {
  return code >= 200 && code <= 299;
}

/** Return `true` for 3xx redirection status codes. */
export function isRedirect(code: number): boolean {
  return code >= 300 && code <= 399;
}

/** Return `true` for 4xx client error status codes. */
export function isClientError(code: number): boolean {
  return code >= 400 && code <= 499;
}

/** Return `true` for 5xx server error status codes. */
export function isServerError(code: number): boolean {
  return code >= 500 && code <= 599;
}

// ============================================================================
// Namespace Object (DRF-style `status.HTTP_200_OK`)
// ============================================================================

/**
 * DRF-style namespace object containing all HTTP status code constants and
 * classification helpers.
 *
 * @example
 * ```ts
 * import { status } from "@alexi/restframework";
 *
 * return Response.json(data, { status: status.HTTP_201_CREATED });
 * ```
 */
export const status = {
  HTTP_100_CONTINUE,
  HTTP_101_SWITCHING_PROTOCOLS,
  HTTP_102_PROCESSING,
  HTTP_103_EARLY_HINTS,
  HTTP_200_OK,
  HTTP_201_CREATED,
  HTTP_202_ACCEPTED,
  HTTP_203_NON_AUTHORITATIVE_INFORMATION,
  HTTP_204_NO_CONTENT,
  HTTP_205_RESET_CONTENT,
  HTTP_206_PARTIAL_CONTENT,
  HTTP_207_MULTI_STATUS,
  HTTP_208_ALREADY_REPORTED,
  HTTP_226_IM_USED,
  HTTP_300_MULTIPLE_CHOICES,
  HTTP_301_MOVED_PERMANENTLY,
  HTTP_302_FOUND,
  HTTP_303_SEE_OTHER,
  HTTP_304_NOT_MODIFIED,
  HTTP_305_USE_PROXY,
  HTTP_307_TEMPORARY_REDIRECT,
  HTTP_308_PERMANENT_REDIRECT,
  HTTP_400_BAD_REQUEST,
  HTTP_401_UNAUTHORIZED,
  HTTP_402_PAYMENT_REQUIRED,
  HTTP_403_FORBIDDEN,
  HTTP_404_NOT_FOUND,
  HTTP_405_METHOD_NOT_ALLOWED,
  HTTP_406_NOT_ACCEPTABLE,
  HTTP_407_PROXY_AUTHENTICATION_REQUIRED,
  HTTP_408_REQUEST_TIMEOUT,
  HTTP_409_CONFLICT,
  HTTP_410_GONE,
  HTTP_411_LENGTH_REQUIRED,
  HTTP_412_PRECONDITION_FAILED,
  HTTP_413_REQUEST_ENTITY_TOO_LARGE,
  HTTP_414_REQUEST_URI_TOO_LONG,
  HTTP_415_UNSUPPORTED_MEDIA_TYPE,
  HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE,
  HTTP_417_EXPECTATION_FAILED,
  HTTP_418_IM_A_TEAPOT,
  HTTP_422_UNPROCESSABLE_ENTITY,
  HTTP_423_LOCKED,
  HTTP_424_FAILED_DEPENDENCY,
  HTTP_426_UPGRADE_REQUIRED,
  HTTP_428_PRECONDITION_REQUIRED,
  HTTP_429_TOO_MANY_REQUESTS,
  HTTP_431_REQUEST_HEADER_FIELDS_TOO_LARGE,
  HTTP_451_UNAVAILABLE_FOR_LEGAL_REASONS,
  HTTP_500_INTERNAL_SERVER_ERROR,
  HTTP_501_NOT_IMPLEMENTED,
  HTTP_502_BAD_GATEWAY,
  HTTP_503_SERVICE_UNAVAILABLE,
  HTTP_504_GATEWAY_TIMEOUT,
  HTTP_505_HTTP_VERSION_NOT_SUPPORTED,
  HTTP_507_INSUFFICIENT_STORAGE,
  HTTP_508_LOOP_DETECTED,
  HTTP_510_NOT_EXTENDED,
  HTTP_511_NETWORK_AUTHENTICATION_REQUIRED,
  isInformational,
  isSuccess,
  isRedirect,
  isClientError,
  isServerError,
} as const;
