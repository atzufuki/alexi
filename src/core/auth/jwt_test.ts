import {
  assertEquals,
  assertExists,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import { configureSettings, resetSettings } from "../mod.ts";
import { ImproperlyConfigured } from "../exceptions/mod.ts";
import {
  createTokenPair,
  decodeToken,
  signJWT,
  verifyJWT,
  verifyToken,
} from "./jwt.ts";

const TEST_SECRET = "jwt-unit-test-secret-key";

function makeUnsignedToken(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): string {
  const encode = (obj: Record<string, unknown>) =>
    btoa(JSON.stringify(obj))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  return `${encode(header)}.${encode(payload)}.`;
}

// =============================================================================
// createTokenPair
// =============================================================================

Deno.test("createTokenPair: returns accessToken, refreshToken, expiresAt", async () => {
  const tokens = await createTokenPair(
    1,
    "user@example.com",
    false,
    TEST_SECRET,
  );

  assertExists(tokens.accessToken);
  assertExists(tokens.refreshToken);
  assertExists(tokens.expiresAt);
  assertEquals(typeof tokens.accessToken, "string");
  assertEquals(typeof tokens.refreshToken, "string");
  assertEquals(typeof tokens.expiresAt, "number");
});

Deno.test("createTokenPair: access and refresh tokens are different", async () => {
  const tokens = await createTokenPair(
    1,
    "user@example.com",
    false,
    TEST_SECRET,
  );
  assertNotEquals(tokens.accessToken, tokens.refreshToken);
});

Deno.test("createTokenPair: expiresAt is in the future", async () => {
  const before = Math.floor(Date.now() / 1000);
  const tokens = await createTokenPair(
    1,
    "user@example.com",
    false,
    TEST_SECRET,
  );
  const after = Math.floor(Date.now() / 1000);

  // expiresAt should be ~1 hour ahead (3600s default)
  assertEquals(tokens.expiresAt > before + 3500, true);
  assertEquals(tokens.expiresAt <= after + 3601, true);
});

Deno.test("createTokenPair: tokens are compact JWT (3 parts separated by dots)", async () => {
  const tokens = await createTokenPair(
    42,
    "admin@example.com",
    true,
    TEST_SECRET,
  );

  const accessParts = tokens.accessToken.split(".");
  const refreshParts = tokens.refreshToken.split(".");

  assertEquals(accessParts.length, 3);
  assertEquals(refreshParts.length, 3);
});

Deno.test("signJWT & createTokenPair: throw ImproperlyConfigured when SECRET_KEY is empty or missing", async () => {
  const orig = Deno.env.get("SECRET_KEY");
  Deno.env.delete("SECRET_KEY");
  resetSettings();

  try {
    await assertRejects(
      () => signJWT({ userId: 1 }, ""),
      ImproperlyConfigured,
      "SECRET_KEY",
    );
    await assertRejects(
      () => signJWT({ userId: 1 }, "   "),
      ImproperlyConfigured,
      "SECRET_KEY",
    );
    await assertRejects(
      () => createTokenPair(1, "user@example.com", false),
      ImproperlyConfigured,
      "SECRET_KEY",
    );
    await assertRejects(
      () => createTokenPair(1, "user@example.com", false, ""),
      ImproperlyConfigured,
      "SECRET_KEY",
    );
  } finally {
    if (orig !== undefined) Deno.env.set("SECRET_KEY", orig);
  }
});

// =============================================================================
// verifyToken
// =============================================================================

Deno.test("verifyToken: rejects unsigned (alg: none) and missing-alg tokens even when SECRET_KEY is empty or DEBUG is true", async () => {
  const orig = Deno.env.get("SECRET_KEY");
  Deno.env.delete("SECRET_KEY");

  const now = Math.floor(Date.now() / 1000);
  const payload = {
    userId: 1,
    email: "attacker@example.com",
    isAdmin: true,
    tokenType: "access",
    exp: now + 3600,
    iat: now,
  };
  const algNoneToken = makeUnsignedToken(
    { alg: "none", typ: "JWT" },
    payload,
  );
  const missingAlgToken = makeUnsignedToken({ typ: "JWT" }, payload);

  try {
    // No settings configured, no SECRET_KEY
    resetSettings();
    assertEquals(await verifyToken(algNoneToken, ""), null);
    assertEquals(await verifyToken(algNoneToken), null);
    assertEquals(await verifyToken(missingAlgToken, ""), null);
    assertEquals(await verifyJWT(algNoneToken, ""), null);
    assertEquals(await verifyJWT(missingAlgToken, ""), null);

    // DEBUG = true with empty SECRET_KEY must still fail closed
    configureSettings({ DEBUG: true, SECRET_KEY: "" });
    assertEquals(await verifyToken(algNoneToken), null);
    assertEquals(await verifyToken(missingAlgToken), null);
    assertEquals(await verifyJWT(algNoneToken, ""), null);

    // DEBUG = true with non-empty SECRET_KEY must still reject unsigned tokens
    configureSettings({ DEBUG: true, SECRET_KEY: TEST_SECRET });
    assertEquals(await verifyToken(algNoneToken), null);
    assertEquals(await verifyToken(missingAlgToken), null);
    assertEquals(await verifyJWT(algNoneToken, TEST_SECRET), null);
  } finally {
    resetSettings();
    if (orig !== undefined) Deno.env.set("SECRET_KEY", orig);
  }
});

Deno.test("verifyToken: returns payload for HS256 signed token", async () => {
  const secret = "test-secret-key";
  const now = Math.floor(Date.now() / 1000);
  const signed = await signJWT(
    {
      userId: 5,
      email: "signed@example.com",
      isAdmin: true,
      exp: now + 3600,
      iat: now,
    },
    secret,
  );

  const payload = await verifyToken(signed, secret);

  assertExists(payload);
  assertEquals(payload!.userId, 5);
  assertEquals(payload!.email, "signed@example.com");
  assertEquals(payload!.isAdmin, true);
  assertEquals(typeof payload!.exp, "number");
  assertEquals(typeof payload!.iat, "number");
});

Deno.test("verifyToken: returns null for expired token", async () => {
  const secret = "test-secret";
  const expiredToken = await signJWT(
    {
      userId: 1,
      exp: Math.floor(Date.now() / 1000) - 10,
      iat: Math.floor(Date.now() / 1000) - 3610,
    },
    secret,
  );

  const payload = await verifyToken(expiredToken, secret);
  assertEquals(payload, null);
});

Deno.test("verifyToken: returns null for token with wrong secret", async () => {
  const token = await signJWT(
    {
      userId: 1,
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
    },
    "correct-secret",
  );

  const payload = await verifyToken(token, "wrong-secret");
  assertEquals(payload, null);
});

Deno.test("verifyToken: returns null for malformed token", async () => {
  assertEquals(await verifyToken("not.a.valid.jwt", "secret"), null);
  assertEquals(await verifyToken("", "secret"), null);
  assertEquals(await verifyToken("only-one-part", "secret"), null);
});

Deno.test("verifyToken: returns null for unsigned token when secret is set", async () => {
  // Unsigned tokens must be rejected when a secret key is configured
  const unsigned = makeUnsignedToken(
    { alg: "none", typ: "JWT" },
    {
      userId: 1,
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
    },
  );

  const payload = await verifyToken(unsigned, "some-secret-key");
  assertEquals(payload, null);
});

// =============================================================================
// Round-trip: createTokenPair → verifyToken
// =============================================================================

Deno.test("createTokenPair + verifyToken: round-trip with secret key", async () => {
  const secret = "round-trip-secret";
  const originalSecret = Deno.env.get("SECRET_KEY");
  Deno.env.set("SECRET_KEY", secret);

  try {
    const tokens = await createTokenPair(99, "roundtrip@example.com", true);
    const payload = await verifyToken(tokens.accessToken);

    assertExists(payload);
    assertEquals(payload!.userId, 99);
    assertEquals(payload!.email, "roundtrip@example.com");
    assertEquals(payload!.isAdmin, true);
    assertEquals(payload!.exp, tokens.expiresAt);
  } finally {
    if (originalSecret === undefined) {
      Deno.env.delete("SECRET_KEY");
    } else {
      Deno.env.set("SECRET_KEY", originalSecret);
    }
  }
});

// =============================================================================
// verifyJWT (internal) — also used by JWTAuthentication
// =============================================================================

Deno.test("verifyJWT: returns raw payload for valid HS256 token", async () => {
  const secret = "internal-test";
  const now = Math.floor(Date.now() / 1000);
  const token = await signJWT(
    { sub: "123", custom: "value", exp: now + 3600, iat: now },
    secret,
  );

  const raw = await verifyJWT(token, secret);

  assertExists(raw);
  assertEquals(raw!.sub, "123");
  assertEquals(raw!.custom, "value");
});

Deno.test("verifyJWT: rejects valid HS256 token when secret is empty", async () => {
  const now = Math.floor(Date.now() / 1000);
  const token = await signJWT(
    { sub: "42", exp: now + 3600, iat: now },
    TEST_SECRET,
  );

  assertEquals(await verifyJWT(token, ""), null);
  assertEquals(await verifyJWT(token, "   "), null);
});

Deno.test("verifyJWT: returns null for tampered payload", async () => {
  const secret = "tamper-test";
  const now = Math.floor(Date.now() / 1000);
  const token = await signJWT(
    { userId: 1, exp: now + 3600, iat: now },
    secret,
  );

  // Tamper with the payload part
  const parts = token.split(".");
  const tamperedPayload = btoa(
    JSON.stringify({ userId: 999, exp: now + 3600, iat: now }),
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

  const raw = await verifyJWT(tampered, secret);
  assertEquals(raw, null);
});

// Satisfy assertRejects import (used to confirm no unexpected throws)
Deno.test("verifyToken: does not throw on invalid input", async () => {
  // Should return null, not throw
  const result = await verifyToken("garbage", "key");
  assertEquals(result, null);

  // assertRejects verifies that a Promise rejects — confirm our fn doesn't reject
  let threw = false;
  try {
    await verifyToken("bad.token.here", "key");
  } catch {
    threw = true;
  }
  assertEquals(threw, false);

  // Suppress unused import warning
  await assertRejects(async () => {
    throw new Error("expected");
  });
});

// =============================================================================
// Phase 1a Security Hardening Tests (#462)
// =============================================================================

Deno.test("createTokenPair: sets tokenType='access' and tokenType='refresh'", async () => {
  const secret = "token-type-secret";
  const orig = Deno.env.get("SECRET_KEY");
  Deno.env.set("SECRET_KEY", secret);

  try {
    const { accessToken, refreshToken } = await createTokenPair(
      10,
      "typed@example.com",
      false,
    );

    const accessPayload = await verifyToken(accessToken);
    assertExists(accessPayload);
    assertEquals(accessPayload!.tokenType, "access");

    // Refresh token MUST be rejected by default verifyToken (expects access)
    assertEquals(await verifyToken(refreshToken), null);
    assertEquals(decodeToken(refreshToken), null);

    // Refresh token IS accepted when explicitly verifying as refresh token
    const refreshPayload = await verifyToken(
      refreshToken,
      undefined,
      "refresh",
    );
    assertExists(refreshPayload);
    assertEquals(refreshPayload!.tokenType, "refresh");
    assertEquals(refreshPayload!.userId, 10);

    // Access token MUST be rejected when expecting a refresh token
    assertEquals(await verifyToken(accessToken, undefined, "refresh"), null);
  } finally {
    if (orig === undefined) Deno.env.delete("SECRET_KEY");
    else Deno.env.set("SECRET_KEY", orig);
  }
});

Deno.test("JWT: reads conf.SECRET_KEY before Deno.env SECRET_KEY", async () => {
  const orig = Deno.env.get("SECRET_KEY");
  Deno.env.set("SECRET_KEY", "env-secret");
  configureSettings({ SECRET_KEY: "conf-secret" });

  try {
    const { accessToken } = await createTokenPair(1, "conf@example.com", true);

    // Signed with conf-secret — verified with conf-secret, NOT env-secret
    assertExists(await verifyToken(accessToken, "conf-secret"));
    assertEquals(await verifyToken(accessToken, "env-secret"), null);
    assertExists(await verifyToken(accessToken));
  } finally {
    resetSettings();
    if (orig === undefined) Deno.env.delete("SECRET_KEY");
    else Deno.env.set("SECRET_KEY", orig);
  }
});

Deno.test("JWT: base64UrlDecode properly decodes multi-byte UTF-8 payloads", async () => {
  const secret = "utf8-secret";
  const now = Math.floor(Date.now() / 1000);
  const token = await signJWT(
    {
      userId: 77,
      email: "åke@öberg.fi",
      name: "Åke Öberg 日本語 🚀",
      tokenType: "access",
      iat: now,
      exp: now + 3600,
    },
    secret,
  );

  const verified = await verifyToken(token, secret);
  assertExists(verified);
  assertEquals(verified!.email, "åke@öberg.fi");
  assertEquals(verified!["name"], "Åke Öberg 日本語 🚀");

  const decoded = decodeToken(token);
  assertExists(decoded);
  assertEquals(decoded!["name"], "Åke Öberg 日本語 🚀");
});

Deno.test("verifyJWT, verifyToken, and decodeToken: return null (no TypeError) for non-object JSON header or payload", async () => {
  const toB64Url = (raw: string) =>
    btoa(raw)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

  const validHeader = toB64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const validPayload = toB64Url(
    JSON.stringify({
      userId: 1,
      tokenType: "access",
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
  );

  const nonObjectSegments = [
    toB64Url("null"), // bnVsbA
    toB64Url("[]"), // W10
    toB64Url("[1,2,3]"),
    toB64Url("123"),
    toB64Url('"string"'),
    toB64Url("true"),
    toB64Url("false"),
  ];

  // Explicit vectors from security review
  const malformedTokens = [
    "bnVsbA.bnVsbA.aaaa",
    "eyJhbGciOiJIUzI1NiJ9.bnVsbA.aaaa",
    ...nonObjectSegments.map((seg) => `${seg}.${seg}.aaaa`),
    ...nonObjectSegments.map((seg) => `${validHeader}.${seg}.aaaa`),
    ...nonObjectSegments.map((seg) => `${seg}.${validPayload}.aaaa`),
  ];

  for (const token of malformedTokens) {
    assertEquals(await verifyJWT(token, TEST_SECRET), null);
    assertEquals(await verifyToken(token, TEST_SECRET), null);
    assertEquals(decodeToken(token), null);
  }
});
