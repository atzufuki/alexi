/**
 * Tests for HTTP status constants, APIException hierarchy, and exceptionHandler.
 *
 * @module @alexi/restframework/exceptions_test
 */

import { assertEquals, assertExists } from "jsr:@std/assert@1";
import {
  BadRequest as CoreBadRequest,
  Http404,
  PermissionDenied as CorePermissionDenied,
  ValidationError as CoreValidationError,
} from "@alexi/core/exceptions";
import { ForbiddenError, UnauthorizedError } from "@alexi/core/middleware";
import {
  APIException,
  AuthenticationFailed,
  exceptionHandler,
  MethodNotAllowed,
  NotAcceptable,
  NotAuthenticated,
  NotFound,
  ParseError,
  PermissionDenied,
  Throttled,
  UnsupportedMediaType,
  ValidationError,
} from "./exceptions.ts";
import {
  HTTP_100_CONTINUE,
  HTTP_200_OK,
  HTTP_201_CREATED,
  HTTP_204_NO_CONTENT,
  HTTP_301_MOVED_PERMANENTLY,
  HTTP_400_BAD_REQUEST,
  HTTP_401_UNAUTHORIZED,
  HTTP_403_FORBIDDEN,
  HTTP_404_NOT_FOUND,
  HTTP_405_METHOD_NOT_ALLOWED,
  HTTP_406_NOT_ACCEPTABLE,
  HTTP_415_UNSUPPORTED_MEDIA_TYPE,
  HTTP_429_TOO_MANY_REQUESTS,
  HTTP_500_INTERNAL_SERVER_ERROR,
  isClientError,
  isInformational,
  isRedirect,
  isServerError,
  isSuccess,
  status,
} from "./status.ts";
import { SerializerValidationError } from "./serializers/serializer.ts";
import { NotFoundError } from "./viewsets/model_viewset.ts";

// ============================================================================
// HTTP Status Constants & Classification Helpers
// ============================================================================

Deno.test("status: exports DRF status constants and namespace", () => {
  assertEquals(HTTP_100_CONTINUE, 100);
  assertEquals(HTTP_200_OK, 200);
  assertEquals(HTTP_201_CREATED, 201);
  assertEquals(HTTP_204_NO_CONTENT, 204);
  assertEquals(HTTP_301_MOVED_PERMANENTLY, 301);
  assertEquals(HTTP_400_BAD_REQUEST, 400);
  assertEquals(HTTP_401_UNAUTHORIZED, 401);
  assertEquals(HTTP_403_FORBIDDEN, 403);
  assertEquals(HTTP_404_NOT_FOUND, 404);
  assertEquals(HTTP_405_METHOD_NOT_ALLOWED, 405);
  assertEquals(HTTP_406_NOT_ACCEPTABLE, 406);
  assertEquals(HTTP_415_UNSUPPORTED_MEDIA_TYPE, 415);
  assertEquals(HTTP_429_TOO_MANY_REQUESTS, 429);
  assertEquals(HTTP_500_INTERNAL_SERVER_ERROR, 500);

  assertEquals(status.HTTP_201_CREATED, 201);
  assertEquals(status.HTTP_404_NOT_FOUND, 404);
  assertEquals(status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, 415);
});

Deno.test("status: classification predicates classify status ranges accurately", () => {
  assertEquals(isInformational(100), true);
  assertEquals(isInformational(200), false);

  assertEquals(isSuccess(200), true);
  assertEquals(isSuccess(204), true);
  assertEquals(isSuccess(300), false);

  assertEquals(isRedirect(301), true);
  assertEquals(isRedirect(308), true);
  assertEquals(isRedirect(400), false);

  assertEquals(isClientError(400), true);
  assertEquals(isClientError(429), true);
  assertEquals(isClientError(500), false);

  assertEquals(isServerError(500), true);
  assertEquals(isServerError(503), true);
  assertEquals(isServerError(404), false);
});

// ============================================================================
// APIException Hierarchy
// ============================================================================

Deno.test("APIException: base class and custom subclass resolve defaultDetail/defaultCode", () => {
  const base = new APIException();
  assertEquals(base.statusCode, 500);
  assertEquals(base.detail, "A server error occurred.");
  assertEquals(base.code, "error");
  assertEquals(base.getFullDetails(), {
    message: "A server error occurred.",
    code: "error",
  });

  class ServiceUnavailable extends APIException {
    override statusCode = 503;
    override defaultDetail = "Service temporarily unavailable.";
    override defaultCode = "service_unavailable";
  }

  const custom = new ServiceUnavailable();
  assertEquals(custom instanceof APIException, true);
  assertEquals(custom.statusCode, 503);
  assertEquals(custom.detail, "Service temporarily unavailable.");
  assertEquals(custom.code, "service_unavailable");

  const customOverride = new ServiceUnavailable(
    "Down for maintenance",
    "maint",
  );
  assertEquals(customOverride.detail, "Down for maintenance");
  assertEquals(customOverride.code, "maint");
});

Deno.test("APIException subclasses: carry expected statusCode, detail, code, and headers", () => {
  const ve = new ValidationError({ name: ["Required."] });
  assertEquals(ve instanceof APIException, true);
  assertEquals(ve.statusCode, 400);
  assertEquals(ve.detail, { name: ["Required."] });
  assertEquals(ve.fieldErrors, { name: ["Required."] });

  const veLegacy = ValidationError.fromFieldErrors({ email: ["Invalid."] });
  assertEquals(veLegacy.statusCode, 400);
  assertEquals(veLegacy.fieldErrors, { email: ["Invalid."] });

  const sve = new SerializerValidationError({ title: ["Blank."] });
  assertEquals(sve instanceof ValidationError, true);
  assertEquals(sve instanceof APIException, true);
  assertEquals(sve.statusCode, 400);
  assertEquals(sve.errors, { title: ["Blank."] });

  const pe = new ParseError("Bad JSON");
  assertEquals(pe.statusCode, 400);
  assertEquals(pe.code, "parse_error");

  const af = new AuthenticationFailed();
  assertEquals(af.statusCode, 401);
  assertEquals(af.code, "authentication_failed");

  const na = new NotAuthenticated();
  assertEquals(na.statusCode, 401);
  assertEquals(na.code, "not_authenticated");

  const pd = new PermissionDenied();
  assertEquals(pd.statusCode, 403);
  assertEquals(pd.code, "permission_denied");

  const nf = new NotFound();
  assertEquals(nf.statusCode, 404);
  assertEquals(nf.code, "not_found");

  const nfe = new NotFoundError("Item missing");
  assertEquals(nfe instanceof NotFound, true);
  assertEquals(nfe instanceof APIException, true);
  assertEquals(nfe.statusCode, 404);

  const mna = new MethodNotAllowed("DELETE", undefined, ["GET", "POST"]);
  assertEquals(mna.statusCode, 405);
  assertEquals(mna.headers?.["Allow"], "GET, POST");

  const nac = new NotAcceptable(undefined, ["application/json"]);
  assertEquals(nac.statusCode, 406);
  assertEquals(nac.headers?.["Vary"], "Accept");
  assertEquals(nac.headers?.["Accept"], "application/json");

  const umt = new UnsupportedMediaType("text/xml");
  assertEquals(umt.statusCode, 415);
  assertEquals(umt.mediaType, "text/xml");

  const th = new Throttled(30);
  assertEquals(th.statusCode, 429);
  assertEquals(th.wait, 30);
  assertEquals(th.headers?.["Retry-After"], "30");
});

// ============================================================================
// Centralized exceptionHandler
// ============================================================================

Deno.test("exceptionHandler: formats APIException subclasses into JSON Responses", async () => {
  const r404 = exceptionHandler(new NotFound("Article not found"));
  assertExists(r404);
  assertEquals(r404!.status, 404);
  assertEquals(await r404!.json(), { detail: "Article not found" });

  const r400 = exceptionHandler(
    new ValidationError({ title: ["This field is required."] }),
  );
  assertExists(r400);
  assertEquals(r400!.status, 400);
  assertEquals(await r400!.json(), { title: ["This field is required."] });

  const r405 = exceptionHandler(
    new MethodNotAllowed("PUT", undefined, ["GET", "HEAD"]),
  );
  assertExists(r405);
  assertEquals(r405!.status, 405);
  assertEquals(r405!.headers.get("Allow"), "GET, HEAD");

  const r429 = exceptionHandler(new Throttled(45));
  assertExists(r429);
  assertEquals(r429!.status, 429);
  assertEquals(r429!.headers.get("Retry-After"), "45");
});

Deno.test("exceptionHandler: handles @alexi/core exceptions and middleware errors", async () => {
  const r404 = exceptionHandler(new Http404("No record"));
  assertEquals(r404?.status, 404);
  assertEquals(await r404?.json(), { detail: "No record" });

  const r403 = exceptionHandler(new CorePermissionDenied("Staff only"));
  assertEquals(r403?.status, 403);
  assertEquals(await r403?.json(), { detail: "Staff only" });

  const r400 = exceptionHandler(new CoreBadRequest("Invalid query"));
  assertEquals(r400?.status, 400);
  assertEquals(await r400?.json(), { detail: "Invalid query" });

  const rVal = exceptionHandler(new CoreValidationError({ code: ["Unique"] }));
  assertEquals(rVal?.status, 400);
  assertEquals(await rVal?.json(), { code: ["Unique"] });

  const rUnauth = exceptionHandler(new UnauthorizedError("No token"));
  assertEquals(rUnauth?.status, 401);

  const rForb = exceptionHandler(new ForbiddenError("Forbidden"));
  assertEquals(rForb?.status, 403);

  // Unknown errors return null
  assertEquals(exceptionHandler(new Error("boom")), null);
});
