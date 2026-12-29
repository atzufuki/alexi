/**
 * Tests for authentication classes
 *
 * @module @alexi/restframework/authentication/authentication_test
 */

import { assertEquals, assertNotEquals } from "jsr:@std/assert@1";
import { Application, setup } from "@alexi/core";
import { AbstractUser, AuthenticationMiddleware } from "@alexi/core/auth";
import { createTokenPair } from "@alexi/core/auth/jwt";
import { BooleanField, isInitialized, Manager, shutdown } from "@alexi/core/db";
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";
import { setRequestContext } from "@alexi/core/http";
import { overrideSettings } from "@alexi/core/test";
import { path } from "@alexi/core/urls";
import { BaseAuthentication, JWTAuthentication } from "./authentication.ts";
import type { AuthenticatedUser } from "./authentication.ts";
import { IsAdminUser, IsAuthenticated } from "../permissions/permission.ts";
import { APIView } from "../views/api_view.ts";
import type { ViewSetContext } from "../viewsets/viewset.ts";
import { ViewSet } from "../viewsets/viewset.ts";

// ============================================================================
// Test Helpers
// ============================================================================

/**
 * Create a mock ViewSetContext with optional Authorization header
 */
function createContext(options: {
  authorizationHeader?: string;
  method?: string;
}): ViewSetContext {
  const headers: Record<string, string> = {};
  if (options.authorizationHeader) {
    headers["Authorization"] = options.authorizationHeader;
  }
  const request = new Request("http://localhost/test", {
    method: options.method ?? "GET",
    headers,
  });

  return {
    request,
    params: {},
    action: "list",
  };
}

/**
 * Create a minimal unsigned JWT (alg: none) for testing without a secret key.
 * NOT for production use.
 */
function createUnsignedJWT(payload: Record<string, unknown>): string {
  const header = btoa(JSON.stringify({ alg: "none", typ: "JWT" }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const body = btoa(JSON.stringify(payload))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${header}.${body}.`;
}

/**
 * Create an HS256-signed JWT for testing
 */
async function createSignedJWT(
  payload: Record<string, unknown>,
  secretKey: string,
): Promise<string> {
  const header = { alg: "HS256", typ: "JWT" };
  const toB64Url = (obj: unknown) =>
    btoa(JSON.stringify(obj))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

  const headerB64 = toB64Url(header);
  const payloadB64 = toB64Url(payload);
  const signingInput = `${headerB64}.${payloadB64}`;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secretKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signatureBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(signingInput),
  );

  const signatureB64 = btoa(
    String.fromCharCode(...new Uint8Array(signatureBuffer)),
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  return `${headerB64}.${payloadB64}.${signatureB64}`;
}

// ============================================================================
// BaseAuthentication Tests
// ============================================================================

Deno.test({
  name: "BaseAuthentication: can be extended",
  async fn() {
    class AlwaysAuthAuthentication extends BaseAuthentication {
      authenticate(_context: ViewSetContext): AuthenticatedUser {
        return { id: 42, email: "test@test.com", isAdmin: false };
      }
    }

    const auth = new AlwaysAuthAuthentication();
    const context = createContext({});
    const user = await auth.authenticate(context);

    assertEquals(user?.id, 42);
    assertEquals(user?.email, "test@test.com");
  },
});

Deno.test({
  name: "BaseAuthentication: can return null for anonymous",
  async fn() {
    class NeverAuthAuthentication extends BaseAuthentication {
      authenticate(_context: ViewSetContext): null {
        return null;
      }
    }

    const auth = new NeverAuthAuthentication();
    const context = createContext({});
    const user = await auth.authenticate(context);

    assertEquals(user, null);
  },
});

// ============================================================================
// JWTAuthentication: No header
// ============================================================================

Deno.test({
  name: "JWTAuthentication: returns null when no Authorization header",
  async fn() {
    const auth = new JWTAuthentication();
    auth.secretKey = ""; // No secret, allow unsigned
    const context = createContext({});
    const user = await auth.authenticate(context);

    assertEquals(user, null);
  },
});

Deno.test({
  name: "JWTAuthentication: returns null for non-Bearer scheme",
  async fn() {
    const token = createUnsignedJWT({ userId: 1, email: "test@test.com" });
    const auth = new JWTAuthentication();
    auth.secretKey = "";
    const context = createContext({ authorizationHeader: `Basic ${token}` });
    const user = await auth.authenticate(context);

    assertEquals(user, null);
  },
});

Deno.test({
  name: "JWTAuthentication: returns null for malformed token",
  async fn() {
    const auth = new JWTAuthentication();
    auth.secretKey = "";
    const context = createContext({
      authorizationHeader: "Bearer not.a.valid.jwt.at.all",
    });
    const user = await auth.authenticate(context);

    assertEquals(user, null);
  },
});

// ============================================================================
// JWTAuthentication: Unsigned tokens are ALWAYS rejected
// ============================================================================

const TEST_SECRET = "drf-jwt-auth-test-secret";

Deno.test({
  name: "JWTAuthentication: rejects unsigned JWT even when secretKey is empty",
  async fn() {
    const token = createUnsignedJWT({
      userId: 7,
      email: "user@test.com",
      isAdmin: true,
    });

    const auth = new JWTAuthentication();
    auth.secretKey = "";
    const context = createContext({ authorizationHeader: `Bearer ${token}` });
    const user = await auth.authenticate(context);

    assertEquals(user, null);
  },
});

Deno.test({
  name: "JWTAuthentication: rejects unsigned JWT when secret key is set",
  async fn() {
    const token = createUnsignedJWT({ userId: 1 });

    const auth = new JWTAuthentication();
    auth.secretKey = "my-secret";
    const context = createContext({ authorizationHeader: `Bearer ${token}` });
    const user = await auth.authenticate(context);

    assertEquals(user, null);
  },
});

Deno.test({
  name: "JWTAuthentication: returns null for expired signed token",
  async fn() {
    const pastTimestamp = Math.floor(Date.now() / 1000) - 3600; // 1 hour ago
    const token = await createSignedJWT(
      {
        userId: 1,
        exp: pastTimestamp,
      },
      TEST_SECRET,
    );

    const auth = new JWTAuthentication();
    auth.secretKey = TEST_SECRET;
    const context = createContext({ authorizationHeader: `Bearer ${token}` });
    const user = await auth.authenticate(context);

    assertEquals(user, null);
  },
});

Deno.test({
  name: "JWTAuthentication: returns null for token without userId",
  async fn() {
    const token = await createSignedJWT(
      { email: "user@test.com" },
      TEST_SECRET,
    );

    const auth = new JWTAuthentication();
    auth.secretKey = TEST_SECRET;
    const context = createContext({ authorizationHeader: `Bearer ${token}` });
    const user = await auth.authenticate(context);

    assertEquals(user, null);
  },
});

Deno.test({
  name: "JWTAuthentication: supports sub claim as userId fallback",
  async fn() {
    const token = await createSignedJWT(
      { sub: "123", email: "user@test.com" },
      TEST_SECRET,
    );

    const auth = new JWTAuthentication();
    auth.secretKey = TEST_SECRET;
    const context = createContext({ authorizationHeader: `Bearer ${token}` });
    const user = await auth.authenticate(context);

    assertNotEquals(user, null);
    assertEquals(user?.id, 123);
  },
});

Deno.test({
  name: "JWTAuthentication: sets isAdmin correctly",
  async fn() {
    const adminToken = await createSignedJWT(
      {
        userId: 1,
        email: "admin@test.com",
        isAdmin: true,
      },
      TEST_SECRET,
    );
    const userToken = await createSignedJWT(
      {
        userId: 2,
        email: "user@test.com",
        isAdmin: false,
      },
      TEST_SECRET,
    );
    const noAdminToken = await createSignedJWT(
      {
        userId: 3,
        email: "nofield@test.com",
      },
      TEST_SECRET,
    );

    const auth = new JWTAuthentication();
    auth.secretKey = TEST_SECRET;

    const adminContext = createContext({
      authorizationHeader: `Bearer ${adminToken}`,
    });
    const userContext = createContext({
      authorizationHeader: `Bearer ${userToken}`,
    });
    const noAdminContext = createContext({
      authorizationHeader: `Bearer ${noAdminToken}`,
    });

    const adminUser = await auth.authenticate(adminContext);
    const regularUser = await auth.authenticate(userContext);
    const noAdminUser = await auth.authenticate(noAdminContext);

    assertEquals(adminUser?.isAdmin, true);
    assertEquals(regularUser?.isAdmin, false);
    assertEquals(noAdminUser?.isAdmin, false);
  },
});

// ============================================================================
// JWTAuthentication: HS256 signed tokens
// ============================================================================

Deno.test({
  name: "JWTAuthentication: authenticates valid HS256 JWT",
  async fn() {
    const secret = "test-secret-key";
    const token = await createSignedJWT(
      { userId: 5, email: "signed@test.com", isAdmin: true },
      secret,
    );

    const auth = new JWTAuthentication();
    auth.secretKey = secret;
    const context = createContext({ authorizationHeader: `Bearer ${token}` });
    const user = await auth.authenticate(context);

    assertNotEquals(user, null);
    assertEquals(user?.id, 5);
    assertEquals(user?.email, "signed@test.com");
    assertEquals(user?.isAdmin, true);
  },
});

Deno.test({
  name: "JWTAuthentication: rejects HS256 JWT with wrong secret",
  async fn() {
    const token = await createSignedJWT(
      { userId: 5, email: "signed@test.com" },
      "correct-secret",
    );

    const auth = new JWTAuthentication();
    auth.secretKey = "wrong-secret";
    const context = createContext({ authorizationHeader: `Bearer ${token}` });
    const user = await auth.authenticate(context);

    assertEquals(user, null);
  },
});

Deno.test({
  name: "JWTAuthentication: rejects HS256 JWT with no secret configured",
  async fn() {
    const token = await createSignedJWT(
      { userId: 5 },
      "some-secret",
    );

    const auth = new JWTAuthentication();
    auth.secretKey = ""; // No secret
    const context = createContext({ authorizationHeader: `Bearer ${token}` });
    const user = await auth.authenticate(context);

    // HS256 requires a secret key for verification
    assertEquals(user, null);
  },
});

// ============================================================================
// ViewSet.performAuthentication() Integration Tests
// ============================================================================

Deno.test({
  name: "ViewSet.performAuthentication: populates context.user on success",
  async fn() {
    const token = await createSignedJWT(
      {
        userId: 99,
        email: "viewset@test.com",
        isAdmin: false,
      },
      TEST_SECRET,
    );

    class TestAuth extends JWTAuthentication {
      override secretKey = TEST_SECRET;
    }

    class TestViewSet extends ViewSet {
      override authenticationClasses = [TestAuth];
    }

    const viewset = new TestViewSet();
    const context = createContext({ authorizationHeader: `Bearer ${token}` });
    await viewset.performAuthentication(context);

    assertNotEquals(context.user, undefined);
    assertEquals(context.user?.id, 99);
    assertEquals(context.user?.email, "viewset@test.com");
  },
});

Deno.test({
  name:
    "ViewSet.performAuthentication: context.user remains undefined without credentials",
  async fn() {
    class TestAuth extends JWTAuthentication {
      override secretKey = "";
    }

    class TestViewSet extends ViewSet {
      override authenticationClasses = [TestAuth];
    }

    const viewset = new TestViewSet();
    const context = createContext({});
    await viewset.performAuthentication(context);

    assertEquals(context.user, undefined);
  },
});

Deno.test({
  name:
    "ViewSet.performAuthentication: no authenticationClasses leaves user undefined",
  async fn() {
    class TestViewSet extends ViewSet {}

    const viewset = new TestViewSet();
    const context = createContext({});
    await viewset.performAuthentication(context);

    assertEquals(context.user, undefined);
  },
});

Deno.test({
  name: "ViewSet.performAuthentication: first successful authenticator wins",
  async fn() {
    let firstCalled = false;
    let secondCalled = false;

    class FirstAuth extends BaseAuthentication {
      authenticate(_context: ViewSetContext): AuthenticatedUser {
        firstCalled = true;
        return { id: 1, email: "first@test.com" };
      }
    }

    class SecondAuth extends BaseAuthentication {
      authenticate(_context: ViewSetContext): AuthenticatedUser {
        secondCalled = true;
        return { id: 2, email: "second@test.com" };
      }
    }

    class TestViewSet extends ViewSet {
      override authenticationClasses = [FirstAuth, SecondAuth];
    }

    const viewset = new TestViewSet();
    const context = createContext({});
    await viewset.performAuthentication(context);

    assertEquals(firstCalled, true);
    assertEquals(secondCalled, false); // Should not be called since FirstAuth succeeded
    assertEquals(context.user?.id, 1);
  },
});

Deno.test({
  name: "ViewSet.performAuthentication: falls through to second authenticator",
  async fn() {
    class FailingAuth extends BaseAuthentication {
      authenticate(_context: ViewSetContext): null {
        return null;
      }
    }

    class SucceedingAuth extends BaseAuthentication {
      authenticate(_context: ViewSetContext): AuthenticatedUser {
        return { id: 42, email: "fallback@test.com" };
      }
    }

    class TestViewSet extends ViewSet {
      override authenticationClasses = [FailingAuth, SucceedingAuth];
    }

    const viewset = new TestViewSet();
    const context = createContext({});
    await viewset.performAuthentication(context);

    assertEquals(context.user?.id, 42);
  },
});

// ============================================================================
// End-to-end: asView() with authentication + permission
// ============================================================================

Deno.test({
  name: "asView: returns 401 when authenticationClasses set but no token",
  async fn() {
    class TestAuth extends JWTAuthentication {
      override secretKey = "";
    }

    const { IsAuthenticated } = await import("../permissions/permission.ts");

    class ProtectedViewSet extends ViewSet {
      override authenticationClasses = [TestAuth];
      override permissionClasses = [IsAuthenticated];

      override async list(_context: ViewSetContext): Promise<Response> {
        return Response.json({ data: "secret" });
      }
    }

    const view = ProtectedViewSet.asView(
      { GET: "list" } as Record<string, string>,
    );
    const request = new Request("http://localhost/test");
    const response = await view(request, {});

    assertEquals(response.status, 401);
  },
});

Deno.test({
  name: "asView: returns 200 when valid JWT provided with IsAuthenticated",
  async fn() {
    const token = await createSignedJWT(
      { userId: 1, email: "test@test.com" },
      TEST_SECRET,
    );

    class TestAuth extends JWTAuthentication {
      override secretKey = TEST_SECRET;
    }

    const { IsAuthenticated } = await import("../permissions/permission.ts");

    class ProtectedViewSet extends ViewSet {
      override authenticationClasses = [TestAuth];
      override permissionClasses = [IsAuthenticated];

      override async list(_context: ViewSetContext): Promise<Response> {
        return Response.json({ data: "secret" });
      }
    }

    const view = ProtectedViewSet.asView(
      { GET: "list" } as Record<string, string>,
    );
    const request = new Request("http://localhost/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const response = await view(request, {});

    assertEquals(response.status, 200);
  },
});

Deno.test({
  name: "asView: context.user available in action after authentication",
  async fn() {
    const token = await createSignedJWT(
      {
        userId: 42,
        email: "me@test.com",
        isAdmin: false,
      },
      TEST_SECRET,
    );

    class TestAuth extends JWTAuthentication {
      override secretKey = TEST_SECRET;
    }

    let capturedUserId: unknown = undefined;

    class MyViewSet extends ViewSet {
      override authenticationClasses = [TestAuth];

      override async list(context: ViewSetContext): Promise<Response> {
        capturedUserId = context.user?.id;
        return Response.json({ ok: true });
      }
    }

    const view = MyViewSet.asView({ GET: "list" } as Record<string, string>);
    const request = new Request("http://localhost/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    await view(request, {});

    assertEquals(capturedUserId, 42);
  },
});

Deno.test({
  name: "JWTAuthentication: rejects refresh token from createTokenPair",
  fn: async () => {
    const orig = Deno.env.get("SECRET_KEY");
    Deno.env.set("SECRET_KEY", "drf-refresh-test-secret");
    try {
      const auth = new JWTAuthentication();
      const { accessToken, refreshToken } = await createTokenPair(
        42,
        "user@example.com",
        false,
      );

      const accessUser = await auth.authenticate(
        createContext({ authorizationHeader: `Bearer ${accessToken}` }),
      );
      assertEquals(accessUser?.id, 42);

      const refreshUser = await auth.authenticate(
        createContext({ authorizationHeader: `Bearer ${refreshToken}` }),
      );
      assertEquals(refreshUser, null);
    } finally {
      if (orig === undefined) Deno.env.delete("SECRET_KEY");
      else Deno.env.set("SECRET_KEY", orig);
    }
  },
});

// ============================================================================
// RequestContext & AuthenticationMiddleware live ORM revocation integration
// ============================================================================

Deno.test({
  name:
    "JWTAuthentication: rejects request when RequestContext.authRejected is true",
  async fn() {
    const token = await createSignedJWT(
      { userId: 10, email: "revoked@test.com", isAdmin: true },
      TEST_SECRET,
    );

    const auth = new JWTAuthentication();
    auth.secretKey = TEST_SECRET;
    const context = createContext({ authorizationHeader: `Bearer ${token}` });

    setRequestContext(context.request, {
      user: undefined,
      authChecked: true,
      authRejected: true,
    });

    const user = await auth.authenticate(context);
    assertEquals(user, null);
  },
});

Deno.test({
  name:
    "JWTAuthentication: reuses refreshed RequestContext.user and rejects inactive users",
  async fn() {
    const token = await createSignedJWT(
      { userId: 11, email: "admin@test.com", isAdmin: true },
      TEST_SECRET,
    );

    const auth = new JWTAuthentication();
    auth.secretKey = TEST_SECRET;

    // 1. Middleware refreshed isAdmin from true -> false
    const demotedCtx = createContext({
      authorizationHeader: `Bearer ${token}`,
    });
    setRequestContext(demotedCtx.request, {
      user: {
        id: 11,
        email: "admin@test.com",
        isActive: true,
        isAdmin: false,
      },
      authChecked: true,
      authScheme: "bearer",
    });

    const demotedUser = await auth.authenticate(demotedCtx);
    assertNotEquals(demotedUser, null);
    assertEquals(demotedUser?.id, 11);
    assertEquals(demotedUser?.isAdmin, false);

    // 2. Middleware attached a user whose isActive is false
    const inactiveCtx = createContext({
      authorizationHeader: `Bearer ${token}`,
    });
    setRequestContext(inactiveCtx.request, {
      user: {
        id: 11,
        email: "admin@test.com",
        isActive: false,
        isAdmin: true,
      },
      authChecked: true,
      authScheme: "bearer",
    });

    const inactiveUser = await auth.authenticate(inactiveCtx);
    assertEquals(inactiveUser, null);
  },
});

Deno.test({
  name:
    "JWTAuthentication: does not reuse session-authenticated RequestContext user for invalid Bearer header",
  async fn() {
    const auth = new JWTAuthentication();
    auth.secretKey = TEST_SECRET;

    const context = createContext({
      authorizationHeader: "Bearer invalid.jwt.token",
    });
    setRequestContext(context.request, {
      user: { id: 12, email: "session@test.com", isAdmin: true },
      authChecked: true,
      authScheme: "session",
    });

    const user = await auth.authenticate(context);
    assertEquals(user, null);
  },
});

Deno.test({
  name:
    "DRF APIView & ViewSet behind AuthenticationMiddleware: enforces live ORM isAdmin revocation, isActive=false, and user deletion",
  async fn() {
    await overrideSettings({ SECRET_KEY: TEST_SECRET }, async () => {
      interface LiveUserRow {
        id: number;
        email: string;
        isActive: boolean;
        isAdmin: boolean;
      }

      const dbUsers = new Map<number, LiveUserRow>([
        [
          1,
          {
            id: 1,
            email: "admin@example.com",
            isActive: true,
            isAdmin: true,
          },
        ],
      ]);

      const LiveUserModel = {
        objects: {
          filter(query: Record<string, unknown>) {
            return {
              async first() {
                const row = dbUsers.get(Number(query["id"]));
                if (!row) return null;
                return {
                  id: { get: () => row.id },
                  email: { get: () => row.email },
                  isActive: { get: () => row.isActive },
                  isAdmin: { get: () => row.isAdmin },
                };
              },
            };
          },
        },
      };

      class AdminApiView extends APIView {
        override authenticationClasses = [JWTAuthentication];
        override permissionClasses = [IsAuthenticated, IsAdminUser];

        override async get(context: ViewSetContext): Promise<Response> {
          return Response.json({
            id: context.user?.id,
            isAdmin: context.user?.isAdmin,
          });
        }
      }

      class ProfileViewSet extends ViewSet {
        override authenticationClasses = [JWTAuthentication];
        override permissionClasses = [IsAuthenticated];

        override async list(context: ViewSetContext): Promise<Response> {
          return Response.json({
            id: context.user?.id,
            isAdmin: context.user?.isAdmin,
          });
        }
      }

      const app = new Application({
        middleware: [
          AuthenticationMiddleware.configure({ userModel: LiveUserModel }),
        ],
        urls: [
          path("api/admin/", AdminApiView.asView()),
          path("api/profile/", ProfileViewSet.asView({ GET: "list" })),
        ],
      });

      // Mint a valid HS256 admin access token while the user is active & admin
      const { accessToken } = await createTokenPair(
        1,
        "admin@example.com",
        true,
        TEST_SECRET,
      );
      const authHeaders = { Authorization: `Bearer ${accessToken}` };

      // 1. Active admin succeeds on both endpoints
      const rAdminOk = await app.handler(
        new Request("http://localhost/api/admin/", { headers: authHeaders }),
      );
      assertEquals(rAdminOk.status, 200);
      assertEquals(await rAdminOk.json(), { id: 1, isAdmin: true });

      // 2. Revoke isAdmin in DB while reusing the exact same signed admin JWT
      dbUsers.get(1)!.isAdmin = false;

      const rAdminRevoked = await app.handler(
        new Request("http://localhost/api/admin/", { headers: authHeaders }),
      );
      assertEquals(rAdminRevoked.status, 403);

      const rProfileDemoted = await app.handler(
        new Request("http://localhost/api/profile/", { headers: authHeaders }),
      );
      assertEquals(rProfileDemoted.status, 200);
      assertEquals(await rProfileDemoted.json(), { id: 1, isAdmin: false });

      // 3. Deactivate user (isActive = false) in DB -> 401 on both APIView & ViewSet
      dbUsers.get(1)!.isActive = false;

      const rAdminInactive = await app.handler(
        new Request("http://localhost/api/admin/", { headers: authHeaders }),
      );
      assertEquals(rAdminInactive.status, 401);

      const rProfileInactive = await app.handler(
        new Request("http://localhost/api/profile/", { headers: authHeaders }),
      );
      assertEquals(rProfileInactive.status, 401);

      // 4. Delete user from DB -> 401 on both APIView & ViewSet
      dbUsers.delete(1);

      const rAdminDeleted = await app.handler(
        new Request("http://localhost/api/admin/", { headers: authHeaders }),
      );
      assertEquals(rAdminDeleted.status, 401);

      const rProfileDeleted = await app.handler(
        new Request("http://localhost/api/profile/", { headers: authHeaders }),
      );
      assertEquals(rProfileDeleted.status, 401);
    });
  },
});

// ============================================================================
// Standalone JWTAuthentication live ORM revocation & custom secretKey (#553)
// ============================================================================

Deno.test({
  name:
    "JWTAuthentication standalone (#553): enforces live ORM isActive, isAdmin/isStaff/isSuperuser revocation, and user deletion via AUTH_USER_MODEL",
  async fn() {
    interface LiveUserRow {
      id: number;
      email: string;
      isActive: boolean;
      isAdmin: boolean;
      isStaff: boolean;
      isSuperuser: boolean;
    }

    const dbUsers = new Map<number, LiveUserRow>([
      [
        1,
        {
          id: 1,
          email: "admin@example.com",
          isActive: true,
          isAdmin: true,
          isStaff: true,
          isSuperuser: true,
        },
      ],
    ]);

    class StandaloneLiveUserModel {
      static objects = {
        filter(query: Record<string, unknown>) {
          return {
            async first() {
              const row = dbUsers.get(Number(query["id"]));
              if (!row) return null;
              return {
                id: { get: () => row.id },
                email: { get: () => row.email },
                isActive: { get: () => row.isActive },
                isAdmin: { get: () => row.isAdmin },
                isStaff: { get: () => row.isStaff },
                isSuperuser: { get: () => row.isSuperuser },
              };
            },
          };
        },
      };
    }

    await overrideSettings(
      {
        SECRET_KEY: TEST_SECRET,
        AUTH_USER_MODEL: StandaloneLiveUserModel,
      },
      async () => {
        // Standalone APIView & ViewSet (NO AuthenticationMiddleware installed)
        class AdminApiView extends APIView {
          override authenticationClasses = [JWTAuthentication];
          override permissionClasses = [IsAuthenticated, IsAdminUser];

          override async get(context: ViewSetContext): Promise<Response> {
            return Response.json({
              id: context.user?.id,
              email: context.user?.email,
              isActive: context.user?.isActive,
              isAdmin: context.user?.isAdmin,
              isStaff: context.user?.isStaff,
              isSuperuser: context.user?.isSuperuser,
            });
          }
        }

        class ProfileViewSet extends ViewSet {
          override authenticationClasses = [JWTAuthentication];
          override permissionClasses = [IsAuthenticated];

          override async list(context: ViewSetContext): Promise<Response> {
            return Response.json({
              id: context.user?.id,
              email: context.user?.email,
              isActive: context.user?.isActive,
              isAdmin: context.user?.isAdmin,
              isStaff: context.user?.isStaff,
              isSuperuser: context.user?.isSuperuser,
            });
          }
        }

        const adminView = AdminApiView.asView();
        const profileView = ProfileViewSet.asView({ GET: "list" });

        // Mint a signed JWT carrying stale admin/staff/superuser claims
        const token = await createSignedJWT(
          {
            userId: 1,
            email: "admin@example.com",
            isActive: true,
            isAdmin: true,
            isStaff: true,
            isSuperuser: true,
            tokenType: "access",
          },
          TEST_SECRET,
        );
        const authHeaders = { Authorization: `Bearer ${token}` };

        // 1. Active privileged user succeeds on both endpoints
        const rAdminOk = await adminView(
          new Request("http://localhost/api/admin/", { headers: authHeaders }),
          {},
        );
        assertEquals(rAdminOk.status, 200);
        assertEquals(await rAdminOk.json(), {
          id: 1,
          email: "admin@example.com",
          isActive: true,
          isAdmin: true,
          isStaff: true,
          isSuperuser: true,
        });

        // 2. Revoke isAdmin/isStaff/isSuperuser & update email in DB while reusing stale JWT
        const row = dbUsers.get(1)!;
        row.isAdmin = false;
        row.isStaff = false;
        row.isSuperuser = false;
        row.email = "demoted@example.com";

        const rAdminRevoked = await adminView(
          new Request("http://localhost/api/admin/", { headers: authHeaders }),
          {},
        );
        assertEquals(rAdminRevoked.status, 403);

        const rProfileRevoked = await profileView(
          new Request("http://localhost/api/profile/", {
            headers: authHeaders,
          }),
          {},
        );
        assertEquals(rProfileRevoked.status, 200);
        assertEquals(await rProfileRevoked.json(), {
          id: 1,
          email: "demoted@example.com",
          isActive: true,
          isAdmin: false,
          isStaff: false,
          isSuperuser: false,
        });

        // 3. Deactivate user (isActive = false) -> 401 on both endpoints
        row.isActive = false;

        const rAdminInactive = await adminView(
          new Request("http://localhost/api/admin/", { headers: authHeaders }),
          {},
        );
        assertEquals(rAdminInactive.status, 401);

        const rProfileInactive = await profileView(
          new Request("http://localhost/api/profile/", {
            headers: authHeaders,
          }),
          {},
        );
        assertEquals(rProfileInactive.status, 401);

        // 4. Delete user from DB -> 401 on both endpoints
        dbUsers.delete(1);

        const rAdminDeleted = await adminView(
          new Request("http://localhost/api/admin/", { headers: authHeaders }),
          {},
        );
        assertEquals(rAdminDeleted.status, 401);

        const rProfileDeleted = await profileView(
          new Request("http://localhost/api/profile/", {
            headers: authHeaders,
          }),
          {},
        );
        assertEquals(rProfileDeleted.status, 401);
      },
    );
  },
});

Deno.test({
  name:
    "JWTAuthentication standalone (#553): enforces live AbstractUser ORM record backed by DenoKVBackend",
  async fn() {
    class StandaloneOrmUser extends AbstractUser {
      isStaff = new BooleanField({ default: false });
      isSuperuser = new BooleanField({ default: false });
      static objects = new Manager(StandaloneOrmUser);
      static override meta = { dbTable: "drf_jwt_standalone_users" };
    }

    const backend = new DenoKVBackend({
      name: "drf_jwt_standalone_test",
      path: ":memory:",
    });
    await backend.connect();
    await setup({ DATABASES: { default: backend } });

    try {
      await overrideSettings(
        {
          SECRET_KEY: TEST_SECRET,
          AUTH_USER_MODEL: StandaloneOrmUser,
        },
        async () => {
          const created = await StandaloneOrmUser.objects.create({
            email: "orm-admin@example.com",
            password: "hashed-password",
            isActive: true,
            isAdmin: true,
            isStaff: true,
            isSuperuser: true,
          });
          const userId = created.id.get() as number;

          const token = await createSignedJWT(
            {
              userId,
              email: "orm-admin@example.com",
              isAdmin: true,
              isStaff: true,
              isSuperuser: true,
              tokenType: "access",
            },
            TEST_SECRET,
          );

          const auth = new JWTAuthentication();

          // 1. Active ORM admin authenticates with live flags
          const u1 = await auth.authenticate(
            createContext({ authorizationHeader: `Bearer ${token}` }),
          );
          assertNotEquals(u1, null);
          assertEquals(u1?.id, userId);
          assertEquals(u1?.isAdmin, true);
          assertEquals(u1?.isStaff, true);
          assertEquals(u1?.isSuperuser, true);

          // 2. Revoke privileges in ORM -> live flags refreshed
          await StandaloneOrmUser.objects.filter({ id: userId }).update({
            isAdmin: false,
            isStaff: false,
            isSuperuser: false,
          });
          const u2 = await auth.authenticate(
            createContext({ authorizationHeader: `Bearer ${token}` }),
          );
          assertNotEquals(u2, null);
          assertEquals(u2?.isAdmin, false);
          assertEquals(u2?.isStaff, false);
          assertEquals(u2?.isSuperuser, false);

          // 3. Deactivate in ORM -> rejected
          await StandaloneOrmUser.objects.filter({ id: userId }).update({
            isActive: false,
          });
          const u3 = await auth.authenticate(
            createContext({ authorizationHeader: `Bearer ${token}` }),
          );
          assertEquals(u3, null);

          // 4. Delete from ORM -> rejected
          await StandaloneOrmUser.objects.filter({ id: userId }).delete();
          const u4 = await auth.authenticate(
            createContext({ authorizationHeader: `Bearer ${token}` }),
          );
          assertEquals(u4, null);
        },
      );
    } finally {
      await shutdown();
    }
  },
});

Deno.test({
  name:
    "JWTAuthentication (#553): custom secretKey is never bypassed by AuthenticationMiddleware RequestContext reuse",
  async fn() {
    const APP_SECRET = "global-app-secret-key";
    const CUSTOM_SECRET = "endpoint-custom-secret-key";

    interface LiveUserRow {
      id: number;
      email: string;
      isActive: boolean;
      isAdmin: boolean;
    }

    const dbUsers = new Map<number, LiveUserRow>([
      [
        1,
        {
          id: 1,
          email: "alice@example.com",
          isActive: true,
          isAdmin: true,
        },
      ],
    ]);

    class CustomKeyUserModel {
      static objects = {
        filter(query: Record<string, unknown>) {
          return {
            async first() {
              const row = dbUsers.get(Number(query["id"]));
              if (!row) return null;
              return {
                id: { get: () => row.id },
                email: { get: () => row.email },
                isActive: { get: () => row.isActive },
                isAdmin: { get: () => row.isAdmin },
              };
            },
          };
        },
      };
    }

    await overrideSettings(
      {
        SECRET_KEY: APP_SECRET,
        AUTH_USER_MODEL: CustomKeyUserModel,
      },
      async () => {
        class CustomSecretJWTAuth extends JWTAuthentication {
          override secretKey = CUSTOM_SECRET;
        }

        class EmptySecretJWTAuth extends JWTAuthentication {
          override secretKey = "";
        }

        class PartnerApiView extends APIView {
          override authenticationClasses = [CustomSecretJWTAuth];
          override permissionClasses = [IsAuthenticated, IsAdminUser];

          override async get(context: ViewSetContext): Promise<Response> {
            return Response.json({
              id: context.user?.id,
              isAdmin: context.user?.isAdmin,
            });
          }
        }

        class EmptySecretApiView extends APIView {
          override authenticationClasses = [EmptySecretJWTAuth];
          override permissionClasses = [IsAuthenticated];

          override async get(context: ViewSetContext): Promise<Response> {
            return Response.json({ id: context.user?.id });
          }
        }

        const app = new Application({
          middleware: [
            AuthenticationMiddleware.configure({
              userModel: CustomKeyUserModel,
            }),
          ],
          urls: [
            path("api/partner/", PartnerApiView.asView()),
            path("api/empty-secret/", EmptySecretApiView.asView()),
          ],
        });

        const appToken = await createSignedJWT(
          {
            userId: 1,
            email: "alice@example.com",
            isAdmin: true,
            tokenType: "access",
          },
          APP_SECRET,
        );
        const customToken = await createSignedJWT(
          {
            userId: 1,
            email: "alice@example.com",
            isAdmin: true,
            tokenType: "access",
          },
          CUSTOM_SECRET,
        );

        // 1. Token signed with global APP_SECRET is verified by AuthenticationMiddleware
        //    and populates RequestContext.user, but PartnerApiView MUST reject it
        //    because CustomSecretJWTAuth requires CUSTOM_SECRET!
        const rWrongSecret = await app.handler(
          new Request("http://localhost/api/partner/", {
            headers: { Authorization: `Bearer ${appToken}` },
          }),
        );
        assertEquals(rWrongSecret.status, 401);

        // 2. Empty custom secretKey override also MUST NOT be bypassed by middleware context
        const rEmptySecret = await app.handler(
          new Request("http://localhost/api/empty-secret/", {
            headers: { Authorization: `Bearer ${appToken}` },
          }),
        );
        assertEquals(rEmptySecret.status, 401);

        // 3. Token signed with CUSTOM_SECRET succeeds on PartnerApiView even though
        //    AuthenticationMiddleware could not verify it with APP_SECRET
        const rCustomOk = await app.handler(
          new Request("http://localhost/api/partner/", {
            headers: { Authorization: `Bearer ${customToken}` },
          }),
        );
        assertEquals(rCustomOk.status, 200);
        assertEquals(await rCustomOk.json(), { id: 1, isAdmin: true });

        // 4. Custom-secret token STILL enforces live ORM revocation (isAdmin=false -> 403)
        dbUsers.get(1)!.isAdmin = false;
        const rCustomRevokedAdmin = await app.handler(
          new Request("http://localhost/api/partner/", {
            headers: { Authorization: `Bearer ${customToken}` },
          }),
        );
        assertEquals(rCustomRevokedAdmin.status, 403);

        // 5. Custom-secret token STILL enforces live ORM deactivation (isActive=false -> 401)
        dbUsers.get(1)!.isAdmin = true;
        dbUsers.get(1)!.isActive = false;
        const rCustomInactive = await app.handler(
          new Request("http://localhost/api/partner/", {
            headers: { Authorization: `Bearer ${customToken}` },
          }),
        );
        assertEquals(rCustomInactive.status, 401);

        // 6. Custom-secret token STILL rejects deleted ORM user -> 401
        dbUsers.delete(1);
        const rCustomDeleted = await app.handler(
          new Request("http://localhost/api/partner/", {
            headers: { Authorization: `Bearer ${customToken}` },
          }),
        );
        assertEquals(rCustomDeleted.status, 401);
      },
    );
  },
});

Deno.test({
  name:
    "JWTAuthentication (#553): plain AuthenticationMiddleware (without userModel) still enforces conf.AUTH_USER_MODEL live checks",
  async fn() {
    const dbUsers = new Map<
      number,
      { id: number; email: string; isActive: boolean; isAdmin: boolean }
    >([
      [
        1,
        { id: 1, email: "admin@example.com", isActive: true, isAdmin: true },
      ],
    ]);

    class ConfUserModel {
      static objects = {
        filter(query: Record<string, unknown>) {
          return {
            async first() {
              const row = dbUsers.get(Number(query["id"]));
              if (!row) return null;
              return {
                id: { get: () => row.id },
                email: { get: () => row.email },
                isActive: { get: () => row.isActive },
                isAdmin: { get: () => row.isAdmin },
              };
            },
          };
        },
      };
    }

    await overrideSettings(
      {
        SECRET_KEY: TEST_SECRET,
        AUTH_USER_MODEL: ConfUserModel,
      },
      async () => {
        class AdminView extends APIView {
          override authenticationClasses = [JWTAuthentication];
          override permissionClasses = [IsAuthenticated, IsAdminUser];

          override async get(context: ViewSetContext): Promise<Response> {
            return Response.json({ id: context.user?.id });
          }
        }

        const app = new Application({
          // Plain AuthenticationMiddleware (no .configure({ userModel }))
          middleware: [AuthenticationMiddleware],
          urls: [path("api/admin/", AdminView.asView())],
        });

        const { accessToken } = await createTokenPair(
          1,
          "admin@example.com",
          true,
          TEST_SECRET,
        );
        const headers = { Authorization: `Bearer ${accessToken}` };

        assertEquals(
          (await app.handler(
            new Request("http://localhost/api/admin/", { headers }),
          )).status,
          200,
        );

        dbUsers.get(1)!.isAdmin = false;
        assertEquals(
          (await app.handler(
            new Request("http://localhost/api/admin/", { headers }),
          )).status,
          403,
        );

        dbUsers.get(1)!.isAdmin = true;
        dbUsers.get(1)!.isActive = false;
        assertEquals(
          (await app.handler(
            new Request("http://localhost/api/admin/", { headers }),
          )).status,
          401,
        );
      },
    );
  },
});

// ============================================================================
// Standalone JWTAuthentication explicitly bound manager without setup() (#560)
// ============================================================================

Deno.test({
  name:
    "JWTAuthentication standalone (#560): enforces live checks for Manager.using(backend) without global setup()",
  async fn() {
    class BoundUsingOrmUser extends AbstractUser {
      isStaff = new BooleanField({ default: false });
      isSuperuser = new BooleanField({ default: false });
      static objects = new Manager(BoundUsingOrmUser);
      static override meta = { dbTable: "drf_jwt_bound_using_users" };
    }

    const backend = new DenoKVBackend({
      name: "drf_jwt_bound_using_test",
      path: ":memory:",
    });
    await backend.connect();
    BoundUsingOrmUser.objects = BoundUsingOrmUser.objects.using(backend);

    try {
      assertEquals(isInitialized(), false);

      const created = await BoundUsingOrmUser.objects.create({
        email: "bound-admin@example.com",
        password: "hashed-password",
        isActive: true,
        isAdmin: true,
        isStaff: true,
        isSuperuser: true,
      });
      const userId = created.id.get() as number;

      class BoundUserJWTAuth extends JWTAuthentication {
        override secretKey = TEST_SECRET;
        override userModel = BoundUsingOrmUser;
      }

      class AdminApiView extends APIView {
        override authenticationClasses = [BoundUserJWTAuth];
        override permissionClasses = [IsAuthenticated, IsAdminUser];

        override async get(context: ViewSetContext): Promise<Response> {
          return Response.json({
            id: context.user?.id,
            isAdmin: context.user?.isAdmin,
            isStaff: context.user?.isStaff,
            isSuperuser: context.user?.isSuperuser,
          });
        }
      }

      class ProfileViewSet extends ViewSet {
        override authenticationClasses = [BoundUserJWTAuth];
        override permissionClasses = [IsAuthenticated];

        override async list(context: ViewSetContext): Promise<Response> {
          return Response.json({
            id: context.user?.id,
            isAdmin: context.user?.isAdmin,
            isStaff: context.user?.isStaff,
            isSuperuser: context.user?.isSuperuser,
          });
        }
      }

      const adminView = AdminApiView.asView();
      const profileView = ProfileViewSet.asView({ GET: "list" });

      const token = await createSignedJWT(
        {
          userId,
          email: "bound-admin@example.com",
          isActive: true,
          isAdmin: true,
          isStaff: true,
          isSuperuser: true,
          tokenType: "access",
        },
        TEST_SECRET,
      );
      const headers = { Authorization: `Bearer ${token}` };

      // 1. Active admin succeeds against the bound backend without setup()
      const rOk = await adminView(
        new Request("http://localhost/api/admin/", { headers }),
        {},
      );
      assertEquals(rOk.status, 200);
      assertEquals(await rOk.json(), {
        id: userId,
        isAdmin: true,
        isStaff: true,
        isSuperuser: true,
      });

      // 2. Demote user -> 403 on admin endpoint, downgraded flags on profile
      await BoundUsingOrmUser.objects.filter({ id: userId }).update({
        isAdmin: false,
        isStaff: false,
        isSuperuser: false,
      });
      const rDemotedAdmin = await adminView(
        new Request("http://localhost/api/admin/", { headers }),
        {},
      );
      assertEquals(rDemotedAdmin.status, 403);

      const rDemotedProfile = await profileView(
        new Request("http://localhost/api/profile/", { headers }),
        {},
      );
      assertEquals(rDemotedProfile.status, 200);
      assertEquals(await rDemotedProfile.json(), {
        id: userId,
        isAdmin: false,
        isStaff: false,
        isSuperuser: false,
      });

      // 3. Deactivate user -> 401 on both endpoints
      await BoundUsingOrmUser.objects.filter({ id: userId }).update({
        isActive: false,
      });
      assertEquals(
        (await adminView(
          new Request("http://localhost/api/admin/", { headers }),
          {},
        )).status,
        401,
      );
      assertEquals(
        (await profileView(
          new Request("http://localhost/api/profile/", { headers }),
          {},
        )).status,
        401,
      );

      // 4. Delete user -> 401 on both endpoints
      await BoundUsingOrmUser.objects.filter({ id: userId }).delete();
      assertEquals(
        (await adminView(
          new Request("http://localhost/api/admin/", { headers }),
          {},
        )).status,
        401,
      );
      assertEquals(
        (await profileView(
          new Request("http://localhost/api/profile/", { headers }),
          {},
        )).status,
        401,
      );
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name:
    "JWTAuthentication standalone (#560): enforces live checks for Manager.setBackend(backend) via AUTH_USER_MODEL without global setup()",
  async fn() {
    class BoundSetBackendUser extends AbstractUser {
      isStaff = new BooleanField({ default: false });
      isSuperuser = new BooleanField({ default: false });
      static objects = new Manager(BoundSetBackendUser);
      static override meta = { dbTable: "drf_jwt_bound_set_backend_users" };
    }

    const backend = new DenoKVBackend({
      name: "drf_jwt_bound_set_backend_test",
      path: ":memory:",
    });
    await backend.connect();
    BoundSetBackendUser.objects.setBackend(backend);

    try {
      assertEquals(isInitialized(), false);

      await overrideSettings(
        {
          SECRET_KEY: TEST_SECRET,
          AUTH_USER_MODEL: BoundSetBackendUser,
        },
        async () => {
          const created = await BoundSetBackendUser.objects.create({
            email: "set-backend-admin@example.com",
            password: "hashed-password",
            isActive: true,
            isAdmin: true,
            isStaff: true,
            isSuperuser: true,
          });
          const userId = created.id.get() as number;

          const token = await createSignedJWT(
            {
              userId,
              email: "set-backend-admin@example.com",
              isAdmin: true,
              isStaff: true,
              isSuperuser: true,
              tokenType: "access",
            },
            TEST_SECRET,
          );

          const auth = new JWTAuthentication();

          const u1 = await auth.authenticate(
            createContext({ authorizationHeader: `Bearer ${token}` }),
          );
          assertNotEquals(u1, null);
          assertEquals(u1?.isAdmin, true);

          await BoundSetBackendUser.objects.filter({ id: userId }).update({
            isAdmin: false,
            isStaff: false,
            isSuperuser: false,
          });
          const u2 = await auth.authenticate(
            createContext({ authorizationHeader: `Bearer ${token}` }),
          );
          assertNotEquals(u2, null);
          assertEquals(u2?.isAdmin, false);
          assertEquals(u2?.isStaff, false);
          assertEquals(u2?.isSuperuser, false);

          await BoundSetBackendUser.objects.filter({ id: userId }).update({
            isActive: false,
          });
          assertEquals(
            await auth.authenticate(
              createContext({ authorizationHeader: `Bearer ${token}` }),
            ),
            null,
          );

          await BoundSetBackendUser.objects.filter({ id: userId }).delete();
          assertEquals(
            await auth.authenticate(
              createContext({ authorizationHeader: `Bearer ${token}` }),
            ),
            null,
          );
        },
      );
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name:
    "JWTAuthentication standalone (#560): prefers manager's explicitly bound backend over global default backend",
  async fn() {
    class MultiDbUser extends AbstractUser {
      static objects = new Manager(MultiDbUser);
      static override meta = { dbTable: "drf_jwt_multi_db_users" };
    }

    const defaultBackend = new DenoKVBackend({
      name: "drf_jwt_default_db",
      path: ":memory:",
    });
    const authBackend = new DenoKVBackend({
      name: "drf_jwt_auth_db",
      path: ":memory:",
    });
    await defaultBackend.connect();
    await authBackend.connect();
    await setup({ DATABASES: { default: defaultBackend } });

    try {
      // Seed a stale active admin record in defaultBackend
      const defaultUser = await MultiDbUser.objects.using(defaultBackend)
        .create({
          email: "multi@example.com",
          password: "hashed-password",
          isActive: true,
          isAdmin: true,
        });
      const userId = defaultUser.id.get() as number;

      // Bind the model manager explicitly to authBackend where user is demoted
      MultiDbUser.objects = MultiDbUser.objects.using(authBackend);
      await MultiDbUser.objects.create({
        id: userId,
        email: "multi@example.com",
        password: "hashed-password",
        isActive: true,
        isAdmin: false,
      });

      const token = await createSignedJWT(
        {
          userId,
          email: "multi@example.com",
          isAdmin: true,
          tokenType: "access",
        },
        TEST_SECRET,
      );

      const auth = new JWTAuthentication();
      auth.secretKey = TEST_SECRET;
      auth.userModel = MultiDbUser;

      // Must read live demoted status from authBackend, NOT defaultBackend
      const demoted = await auth.authenticate(
        createContext({ authorizationHeader: `Bearer ${token}` }),
      );
      assertNotEquals(demoted, null);
      assertEquals(demoted?.isAdmin, false);

      // Deactivating in authBackend must reject even while defaultBackend is active admin
      await MultiDbUser.objects.filter({ id: userId }).update({
        isActive: false,
      });
      assertEquals(
        await auth.authenticate(
          createContext({ authorizationHeader: `Bearer ${token}` }),
        ),
        null,
      );
    } finally {
      await authBackend.disconnect();
      await shutdown();
    }
  },
});

Deno.test({
  name:
    "JWTAuthentication standalone (#560): supports manager with _backend only and fails closed when bound backend is disconnected or missing",
  async fn() {
    // 1. Duck-typed manager exposing only `_backend` + `using()`
    const rows = new Map<
      number,
      { id: number; email: string; isActive: boolean; isAdmin: boolean }
    >([
      [1, { id: 1, email: "u@example.com", isActive: true, isAdmin: false }],
    ]);
    const fakeConnectedBackend = { isConnected: true };
    const UnderscoreBoundUser = {
      objects: {
        _backend: fakeConnectedBackend,
        using(backend: unknown) {
          assertEquals(backend, fakeConnectedBackend);
          return {
            filter(query: Record<string, unknown>) {
              return {
                async first() {
                  const row = rows.get(Number(query["id"]));
                  if (!row) return null;
                  return {
                    id: { get: () => row.id },
                    email: { get: () => row.email },
                    isActive: { get: () => row.isActive },
                    isAdmin: { get: () => row.isAdmin },
                  };
                },
              };
            },
          };
        },
        filter() {
          throw new Error("should use _backend via using()");
        },
      },
    };

    const token = await createSignedJWT(
      {
        userId: 1,
        email: "u@example.com",
        isAdmin: true,
        tokenType: "access",
      },
      TEST_SECRET,
    );

    assertEquals(isInitialized(), false);
    const underscoreAuth = new JWTAuthentication();
    underscoreAuth.secretKey = TEST_SECRET;
    underscoreAuth.userModel = UnderscoreBoundUser;

    const u1 = await underscoreAuth.authenticate(
      createContext({ authorizationHeader: `Bearer ${token}` }),
    );
    assertNotEquals(u1, null);
    assertEquals(u1?.isAdmin, false);

    // 2. Disconnected explicitly bound backend fails closed (does not trust stale admin claim)
    class DisconnectedBoundUser extends AbstractUser {
      static objects = new Manager(DisconnectedBoundUser);
      static override meta = { dbTable: "drf_jwt_disconnected_bound_users" };
    }
    const disconnectedBackend = new DenoKVBackend({
      name: "drf_jwt_disconnected_test",
      path: ":memory:",
    });
    assertEquals(disconnectedBackend.isConnected, false);
    DisconnectedBoundUser.objects.setBackend(disconnectedBackend);

    const disconnectedAuth = new JWTAuthentication();
    disconnectedAuth.secretKey = TEST_SECRET;
    disconnectedAuth.userModel = DisconnectedBoundUser;
    assertEquals(
      await disconnectedAuth.authenticate(
        createContext({ authorizationHeader: `Bearer ${token}` }),
      ),
      null,
    );

    // 3. Explicitly configured userModel with unbound Manager & no setup() fails closed
    class UnboundConfiguredUser extends AbstractUser {
      static objects = new Manager(UnboundConfiguredUser);
      static override meta = { dbTable: "drf_jwt_unbound_configured_users" };
    }

    const unboundAuth = new JWTAuthentication();
    unboundAuth.secretKey = TEST_SECRET;
    unboundAuth.userModel = UnboundConfiguredUser;
    assertEquals(
      await unboundAuth.authenticate(
        createContext({ authorizationHeader: `Bearer ${token}` }),
      ),
      null,
    );
  },
});
