/**
 * Tests for CsrfViewMiddleware and CSRF utilities (#462).
 */

import {
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import {
  CSRF_COOKIE_NAME,
  CSRF_FIELD_NAME,
  CSRF_HEADER_NAME,
  csrfExempt,
  csrfInputHtml,
  csrfMiddleware,
  CsrfViewMiddleware,
  generateCsrfToken,
  getCsrfToken,
  isCsrfExempt,
  verifyCsrfToken,
} from "./csrf.ts";

Deno.test("generateCsrfToken: produces 64-char unique hex tokens", () => {
  const t1 = generateCsrfToken();
  const t2 = generateCsrfToken();
  assertEquals(t1.length, 64);
  assertEquals(/^[0-9a-f]{64}$/.test(t1), true);
  assertNotEquals(t1, t2);
});

Deno.test("csrfInputHtml: renders escaped hidden input", () => {
  const html = csrfInputHtml('abc"<>');
  assertEquals(
    html,
    '<input type="hidden" name="csrfmiddlewaretoken" value="abc&quot;&lt;&gt;">',
  );
});

Deno.test("CsrfViewMiddleware: sets csrftoken cookie on GET and attaches request.csrfToken", async () => {
  let seenToken: unknown;
  const mw = new CsrfViewMiddleware(async (req?) => {
    seenToken = (req as unknown as Record<string, unknown>)["csrfToken"];
    return new Response("ok");
  });

  const req = new Request("http://localhost/form/");
  const res = await mw.call(req);

  assertEquals(res.status, 200);
  assertEquals(typeof seenToken, "string");
  assertEquals((seenToken as string).length, 64);
  assertEquals(getCsrfToken(req), seenToken);

  const cookie = res.headers.get("Set-Cookie") ?? "";
  assertStringIncludes(cookie, `${CSRF_COOKIE_NAME}=${seenToken}`);
  assertStringIncludes(cookie, "SameSite=Lax");
});

Deno.test("CsrfViewMiddleware: rejects POST without cookie or token with 403", async () => {
  let called = false;
  const mw = new CsrfViewMiddleware(async () => {
    called = true;
    return new Response("ok");
  });

  const req = new Request("http://localhost/submit/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "name=alice",
  });
  const res = await mw.call(req);

  assertEquals(res.status, 403);
  assertEquals(called, false);
});

Deno.test("CsrfViewMiddleware: rejects POST with mismatched CSRF token", async () => {
  const mw = new CsrfViewMiddleware(async () => new Response("ok"));
  const req = new Request("http://localhost/submit/", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `${CSRF_COOKIE_NAME}=cookie-token-value`,
    },
    body: `${CSRF_FIELD_NAME}=different-token-value`,
  });

  const res = await mw.call(req);
  assertEquals(res.status, 403);
});

Deno.test("CsrfViewMiddleware: accepts POST with matching X-CSRFToken header", async () => {
  const token = generateCsrfToken();
  const mw = new CsrfViewMiddleware(async () => new Response("accepted"));
  const req = new Request("http://localhost/submit/", {
    method: "POST",
    headers: {
      Cookie: `${CSRF_COOKIE_NAME}=${token}`,
      [CSRF_HEADER_NAME]: token,
    },
    body: JSON.stringify({ ok: true }),
  });

  const res = await mw.call(req);
  assertEquals(res.status, 200);
  assertEquals(await res.text(), "accepted");
});

Deno.test("CsrfViewMiddleware: accepts POST with urlencoded csrfmiddlewaretoken and preserves body for view", async () => {
  const token = generateCsrfToken();
  let receivedName: string | null = null;

  const mw = new CsrfViewMiddleware(async (req?) => {
    const text = await req!.text();
    receivedName = new URLSearchParams(text).get("name");
    return new Response("saved");
  });

  const req = new Request("http://localhost/submit/", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `${CSRF_COOKIE_NAME}=${token}`,
    },
    body: `${CSRF_FIELD_NAME}=${token}&name=alice`,
  });

  const res = await mw.call(req);
  assertEquals(res.status, 200);
  assertEquals(receivedName, "alice");
});

Deno.test("CsrfViewMiddleware: accepts POST with multipart csrfmiddlewaretoken and preserves FormData", async () => {
  const token = generateCsrfToken();
  let receivedTitle: FormDataEntryValue | null = null;

  const mw = new CsrfViewMiddleware(async (req?) => {
    const fd = await req!.formData();
    receivedTitle = fd.get("title");
    return new Response("uploaded");
  });

  const fd = new FormData();
  fd.append(CSRF_FIELD_NAME, token);
  fd.append("title", "Hello Multipart");

  const req = new Request("http://localhost/upload/", {
    method: "POST",
    headers: {
      Cookie: `${CSRF_COOKIE_NAME}=${token}`,
    },
    body: fd,
  });

  const res = await mw.call(req);
  assertEquals(res.status, 200);
  assertEquals(receivedTitle, "Hello Multipart");
});

Deno.test("CsrfViewMiddleware: rejects cross-origin POST unless in trustedOrigins", async () => {
  const token = generateCsrfToken();
  const mw = new CsrfViewMiddleware(async () => new Response("ok"));

  const badOriginReq = new Request("http://localhost/submit/", {
    method: "POST",
    headers: {
      Origin: "https://evil.example",
      Cookie: `${CSRF_COOKIE_NAME}=${token}`,
      [CSRF_HEADER_NAME]: token,
    },
  });
  const res1 = await mw.call(badOriginReq);
  assertEquals(res1.status, 403);

  const TrustedMW = csrfMiddleware({
    trustedOrigins: ["https://trusted.example"],
  });
  const trustedMw = new TrustedMW(async () => new Response("ok"));
  const goodOriginReq = new Request("http://localhost/submit/", {
    method: "POST",
    headers: {
      Origin: "https://trusted.example",
      Cookie: `${CSRF_COOKIE_NAME}=${token}`,
      [CSRF_HEADER_NAME]: token,
    },
  });
  const res2 = await trustedMw.call(goodOriginReq);
  assertEquals(res2.status, 200);
});

Deno.test("csrfMiddleware: respects exemptPaths", async () => {
  const MwClass = csrfMiddleware({ exemptPaths: [/^\/api\//] });
  const mw = new MwClass(async () => new Response("api ok"));

  const apiReq = new Request("http://localhost/api/items/", {
    method: "POST",
  });
  assertEquals((await mw.call(apiReq)).status, 200);

  const webReq = new Request("http://localhost/web/submit/", {
    method: "POST",
  });
  assertEquals((await mw.call(webReq)).status, 403);
});

Deno.test("csrfExempt & verifyCsrfToken: marks view and validates safe methods", async () => {
  const handler = csrfExempt(async () => new Response("ok"));
  assertEquals(isCsrfExempt(handler), true);
  assertEquals(isCsrfExempt(() => {}), false);

  const getCheck = await verifyCsrfToken(new Request("http://localhost/"));
  assertEquals(getCheck.valid, true);
});
