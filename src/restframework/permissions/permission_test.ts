/**
 * Tests for permission classes
 *
 * @module @alexi/restframework/permissions/permission_test
 */

import { assertEquals, assertInstanceOf } from "jsr:@std/assert@1";
import {
  AllowAny,
  And,
  BasePermission,
  DenyAll,
  IsAdminUser,
  IsAuthenticated,
  IsAuthenticatedOrReadOnly,
  Not,
  Or,
} from "./permission.ts";
import { BaseAuthentication } from "../authentication/authentication.ts";
import type { AuthenticatedUser } from "../authentication/authentication.ts";
import { ViewSet } from "../viewsets/viewset.ts";
import type { HttpMethod, ViewSetContext } from "../viewsets/viewset.ts";

// ============================================================================
// Test Helpers
// ============================================================================

/**
 * Create a mock ViewSetContext for testing
 */
function createContext(options: {
  user?: { id: number | string; email?: string; isAdmin?: boolean };
  method?: string;
}): ViewSetContext {
  const request = new Request("http://localhost/test", {
    method: options.method ?? "GET",
  });

  return {
    request,
    params: {},
    action: "list",
    user: options.user,
  };
}

// ============================================================================
// AllowAny Tests
// ============================================================================

Deno.test({
  name: "AllowAny: allows unauthenticated requests",
  fn() {
    const permission = new AllowAny();
    const context = createContext({});

    assertEquals(permission.hasPermission(context), true);
  },
});

Deno.test({
  name: "AllowAny: allows authenticated requests",
  fn() {
    const permission = new AllowAny();
    const context = createContext({ user: { id: 1, email: "test@test.com" } });

    assertEquals(permission.hasPermission(context), true);
  },
});

Deno.test({
  name: "AllowAny: allows object permission for any user",
  fn() {
    const permission = new AllowAny();
    const context = createContext({});
    const obj = { id: 1 };

    assertEquals(permission.hasObjectPermission(context, obj), true);
  },
});

// ============================================================================
// DenyAll Tests
// ============================================================================

Deno.test({
  name: "DenyAll: denies unauthenticated requests",
  fn() {
    const permission = new DenyAll();
    const context = createContext({});

    assertEquals(permission.hasPermission(context), false);
  },
});

Deno.test({
  name: "DenyAll: denies authenticated requests",
  fn() {
    const permission = new DenyAll();
    const context = createContext({
      user: { id: 1, email: "admin@test.com", isAdmin: true },
    });

    assertEquals(permission.hasPermission(context), false);
  },
});

// ============================================================================
// IsAuthenticated Tests
// ============================================================================

Deno.test({
  name: "IsAuthenticated: denies unauthenticated requests",
  fn() {
    const permission = new IsAuthenticated();
    const context = createContext({});

    assertEquals(permission.hasPermission(context), false);
  },
});

Deno.test({
  name: "IsAuthenticated: allows authenticated requests",
  fn() {
    const permission = new IsAuthenticated();
    const context = createContext({ user: { id: 1, email: "test@test.com" } });

    assertEquals(permission.hasPermission(context), true);
  },
});

Deno.test({
  name: "IsAuthenticated: denies user with null id",
  fn() {
    const permission = new IsAuthenticated();
    const context = createContext({
      user: { id: null as unknown as number, email: "test@test.com" },
    });

    assertEquals(permission.hasPermission(context), false);
  },
});

// ============================================================================
// IsAdminUser Tests
// ============================================================================

Deno.test({
  name: "IsAdminUser: denies unauthenticated requests",
  fn() {
    const permission = new IsAdminUser();
    const context = createContext({});

    assertEquals(permission.hasPermission(context), false);
  },
});

Deno.test({
  name: "IsAdminUser: denies non-admin users",
  fn() {
    const permission = new IsAdminUser();
    const context = createContext({
      user: { id: 1, email: "user@test.com", isAdmin: false },
    });

    assertEquals(permission.hasPermission(context), false);
  },
});

Deno.test({
  name: "IsAdminUser: allows admin users",
  fn() {
    const permission = new IsAdminUser();
    const context = createContext({
      user: { id: 1, email: "admin@test.com", isAdmin: true },
    });

    assertEquals(permission.hasPermission(context), true);
  },
});

Deno.test({
  name: "IsAdminUser: denies users without isAdmin property",
  fn() {
    const permission = new IsAdminUser();
    const context = createContext({
      user: { id: 1, email: "user@test.com" },
    });

    assertEquals(permission.hasPermission(context), false);
  },
});

// ============================================================================
// IsAuthenticatedOrReadOnly Tests
// ============================================================================

Deno.test({
  name: "IsAuthenticatedOrReadOnly: allows GET for unauthenticated",
  fn() {
    const permission = new IsAuthenticatedOrReadOnly();
    const context = createContext({ method: "GET" });

    assertEquals(permission.hasPermission(context), true);
  },
});

Deno.test({
  name: "IsAuthenticatedOrReadOnly: allows HEAD for unauthenticated",
  fn() {
    const permission = new IsAuthenticatedOrReadOnly();
    const context = createContext({ method: "HEAD" });

    assertEquals(permission.hasPermission(context), true);
  },
});

Deno.test({
  name: "IsAuthenticatedOrReadOnly: allows OPTIONS for unauthenticated",
  fn() {
    const permission = new IsAuthenticatedOrReadOnly();
    const context = createContext({ method: "OPTIONS" });

    assertEquals(permission.hasPermission(context), true);
  },
});

Deno.test({
  name: "IsAuthenticatedOrReadOnly: denies POST for unauthenticated",
  fn() {
    const permission = new IsAuthenticatedOrReadOnly();
    const context = createContext({ method: "POST" });

    assertEquals(permission.hasPermission(context), false);
  },
});

Deno.test({
  name: "IsAuthenticatedOrReadOnly: denies PUT for unauthenticated",
  fn() {
    const permission = new IsAuthenticatedOrReadOnly();
    const context = createContext({ method: "PUT" });

    assertEquals(permission.hasPermission(context), false);
  },
});

Deno.test({
  name: "IsAuthenticatedOrReadOnly: denies PATCH for unauthenticated",
  fn() {
    const permission = new IsAuthenticatedOrReadOnly();
    const context = createContext({ method: "PATCH" });

    assertEquals(permission.hasPermission(context), false);
  },
});

Deno.test({
  name: "IsAuthenticatedOrReadOnly: denies DELETE for unauthenticated",
  fn() {
    const permission = new IsAuthenticatedOrReadOnly();
    const context = createContext({ method: "DELETE" });

    assertEquals(permission.hasPermission(context), false);
  },
});

Deno.test({
  name: "IsAuthenticatedOrReadOnly: allows POST for authenticated",
  fn() {
    const permission = new IsAuthenticatedOrReadOnly();
    const context = createContext({
      method: "POST",
      user: { id: 1, email: "user@test.com" },
    });

    assertEquals(permission.hasPermission(context), true);
  },
});

Deno.test({
  name: "IsAuthenticatedOrReadOnly: allows DELETE for authenticated",
  fn() {
    const permission = new IsAuthenticatedOrReadOnly();
    const context = createContext({
      method: "DELETE",
      user: { id: 1, email: "user@test.com" },
    });

    assertEquals(permission.hasPermission(context), true);
  },
});

// ============================================================================
// And Operator Tests
// ============================================================================

Deno.test({
  name: "And: passes when all permissions pass",
  async fn() {
    const Permission = And.of(AllowAny, IsAuthenticated);
    const permission = new Permission();
    const context = createContext({ user: { id: 1, email: "test@test.com" } });

    assertInstanceOf(permission, And);
    assertEquals(await permission.hasPermission(context), true);
  },
});

Deno.test({
  name: "And: fails when one permission fails",
  async fn() {
    const Permission = And.of(AllowAny, IsAuthenticated);
    const permission = new Permission();
    const context = createContext({});

    assertEquals(await permission.hasPermission(context), false);
  },
});

Deno.test({
  name: "And: sets correct message on failure",
  async fn() {
    const Permission = And.of(IsAuthenticated, IsAdminUser);
    const permission = new Permission();
    const context = createContext({});

    await permission.hasPermission(context);
    assertEquals(permission.message, "Authentication required.");
  },
});

Deno.test({
  name: "And: works with object permissions",
  async fn() {
    const Permission = And.of(IsAuthenticated, AllowAny);
    const permission = new Permission();
    const context = createContext({ user: { id: 1, email: "test@test.com" } });
    const obj = { id: 1 };

    assertEquals(await permission.hasObjectPermission(context, obj), true);
  },
});

// ============================================================================
// Or Operator Tests
// ============================================================================

Deno.test({
  name: "Or: passes when at least one permission passes",
  async fn() {
    const Permission = Or.of(IsAuthenticated, AllowAny);
    const permission = new Permission();
    const context = createContext({});

    assertInstanceOf(permission, Or);
    assertEquals(await permission.hasPermission(context), true);
  },
});

Deno.test({
  name: "Or: passes when first permission passes",
  async fn() {
    const Permission = Or.of(AllowAny, IsAuthenticated);
    const permission = new Permission();
    const context = createContext({});

    assertEquals(await permission.hasPermission(context), true);
  },
});

Deno.test({
  name: "Or: fails when all permissions fail",
  async fn() {
    const Permission = Or.of(IsAuthenticated, IsAdminUser);
    const permission = new Permission();
    const context = createContext({});

    assertEquals(await permission.hasPermission(context), false);
  },
});

Deno.test({
  name: "Or: works with object permissions",
  async fn() {
    const Permission = Or.of(DenyAll, AllowAny);
    const permission = new Permission();
    const context = createContext({});
    const obj = { id: 1 };

    assertEquals(await permission.hasObjectPermission(context, obj), true);
  },
});

// ============================================================================
// Not Operator Tests
// ============================================================================

Deno.test({
  name: "Not: inverts AllowAny to deny",
  async fn() {
    const Permission = Not.of(AllowAny);
    const permission = new Permission();
    const context = createContext({});

    assertInstanceOf(permission, Not);
    assertEquals(await permission.hasPermission(context), false);
  },
});

Deno.test({
  name: "Not: inverts DenyAll to allow",
  async fn() {
    const Permission = Not.of(DenyAll);
    const permission = new Permission();
    const context = createContext({});

    assertEquals(await permission.hasPermission(context), true);
  },
});

Deno.test({
  name: "Not: inverts IsAuthenticated",
  async fn() {
    const Permission = Not.of(IsAuthenticated);
    const permission = new Permission();

    // Unauthenticated should now be allowed
    const unauthContext = createContext({});
    assertEquals(await permission.hasPermission(unauthContext), true);

    // Authenticated should now be denied
    const authContext = createContext({
      user: { id: 1, email: "test@test.com" },
    });
    assertEquals(await permission.hasPermission(authContext), false);
  },
});

Deno.test({
  name: "Not: works with object permissions",
  async fn() {
    const Permission = Not.of(DenyAll);
    const permission = new Permission();
    const context = createContext({});
    const obj = { id: 1 };

    assertEquals(await permission.hasObjectPermission(context, obj), true);
  },
});

// ============================================================================
// ViewSet permission_classes Combinator Integration Tests
// ============================================================================

class HeaderRoleAuth extends BaseAuthentication {
  authenticate(context: ViewSetContext): AuthenticatedUser | null {
    const role = context.request.headers.get("X-Role");
    if (!role) {
      return null;
    }
    return {
      id: role === "admin" ? 1 : 2,
      email: `${role}@test.com`,
      isAdmin: role === "admin",
      isBlocked: role === "blocked",
    };
  }
}

class IsBlockedUser extends BasePermission {
  override message = "User is blocked.";

  hasPermission(context: ViewSetContext): boolean {
    return context.user?.isBlocked === true;
  }
}

class IsStaffOrSpecialHeader extends BasePermission {
  override message = "Special header required.";

  hasPermission(context: ViewSetContext): boolean {
    return context.request.headers.get("X-Special") === "yes";
  }
}

Deno.test({
  name: "And.of: works in ViewSet.permission_classes and getPermissions()",
  async fn() {
    class AdminViewSet extends ViewSet {
      override authentication_classes = [HeaderRoleAuth];
      override permission_classes = [And.of(IsAuthenticated, IsAdminUser)];

      override async list(_context: ViewSetContext): Promise<Response> {
        return Response.json({ ok: true });
      }
    }

    const instance = new AdminViewSet();
    const permissions = instance.getPermissions();
    assertEquals(permissions.length, 1);
    assertInstanceOf(permissions[0], And);

    const view = AdminViewSet.asView(
      { GET: "list" } as Record<HttpMethod, string>,
    );

    // Anonymous -> 401
    const unauth = await view(new Request("http://localhost/admin/"), {});
    assertEquals(unauth.status, 401);

    // Regular authenticated user -> 403
    const userRes = await view(
      new Request("http://localhost/admin/", { headers: { "X-Role": "user" } }),
      {},
    );
    assertEquals(userRes.status, 403);

    // Admin user -> 200
    const adminRes = await view(
      new Request("http://localhost/admin/", {
        headers: { "X-Role": "admin" },
      }),
      {},
    );
    assertEquals(adminRes.status, 200);
  },
});

Deno.test({
  name: "Or.of: works in ViewSet.permission_classes",
  async fn() {
    class FlexibleViewSet extends ViewSet {
      override authentication_classes = [HeaderRoleAuth];
      override permission_classes = [
        Or.of(IsAdminUser, IsStaffOrSpecialHeader),
      ];

      override async list(_context: ViewSetContext): Promise<Response> {
        return Response.json({ ok: true });
      }
    }

    const view = FlexibleViewSet.asView(
      { GET: "list" } as Record<HttpMethod, string>,
    );

    // Neither admin nor special header -> 401/403
    assertEquals(
      (await view(new Request("http://localhost/flex/"), {})).status,
      401,
    );
    assertEquals(
      (await view(
        new Request("http://localhost/flex/", {
          headers: { "X-Role": "user" },
        }),
        {},
      )).status,
      403,
    );

    // Admin passes
    assertEquals(
      (await view(
        new Request("http://localhost/flex/", {
          headers: { "X-Role": "admin" },
        }),
        {},
      )).status,
      200,
    );

    // Non-admin with special header passes
    assertEquals(
      (await view(
        new Request("http://localhost/flex/", {
          headers: { "X-Role": "user", "X-Special": "yes" },
        }),
        {},
      )).status,
      200,
    );
  },
});

Deno.test({
  name: "Not.of: works in ViewSet.permission_classes",
  async fn() {
    class NonAdminViewSet extends ViewSet {
      override authentication_classes = [HeaderRoleAuth];
      override permission_classes = [IsAuthenticated, Not.of(IsAdminUser)];

      override async list(_context: ViewSetContext): Promise<Response> {
        return Response.json({ ok: true });
      }
    }

    const view = NonAdminViewSet.asView(
      { GET: "list" } as Record<HttpMethod, string>,
    );

    // Admin is denied by Not.of(IsAdminUser) -> 403
    assertEquals(
      (await view(
        new Request("http://localhost/self-service/", {
          headers: { "X-Role": "admin" },
        }),
        {},
      )).status,
      403,
    );

    // Regular authenticated user is allowed -> 200
    assertEquals(
      (await view(
        new Request("http://localhost/self-service/", {
          headers: { "X-Role": "user" },
        }),
        {},
      )).status,
      200,
    );
  },
});

Deno.test({
  name:
    "Permission combinators: nested And.of/Or.of/Not.of work in permission_classes",
  async fn() {
    class NestedViewSet extends ViewSet {
      override authentication_classes = [HeaderRoleAuth];
      override permission_classes = [
        Or.of(
          IsAdminUser,
          And.of(IsAuthenticated, Not.of(IsBlockedUser)),
        ),
      ];

      override async list(_context: ViewSetContext): Promise<Response> {
        return Response.json({ ok: true });
      }
    }

    const view = NestedViewSet.asView(
      { GET: "list" } as Record<HttpMethod, string>,
    );

    // Anonymous -> 401
    assertEquals(
      (await view(new Request("http://localhost/nested/"), {})).status,
      401,
    );

    // Blocked non-admin -> 403
    assertEquals(
      (await view(
        new Request("http://localhost/nested/", {
          headers: { "X-Role": "blocked" },
        }),
        {},
      )).status,
      403,
    );

    // Active regular user -> 200
    assertEquals(
      (await view(
        new Request("http://localhost/nested/", {
          headers: { "X-Role": "user" },
        }),
        {},
      )).status,
      200,
    );

    // Admin -> 200
    assertEquals(
      (await view(
        new Request("http://localhost/nested/", {
          headers: { "X-Role": "admin" },
        }),
        {},
      )).status,
      200,
    );
  },
});

// ============================================================================
// Custom Permission Tests
// ============================================================================

Deno.test({
  name: "Custom permission: can implement hasObjectPermission",
  async fn() {
    // Custom permission that checks if user owns the object
    class IsOwner extends BasePermission {
      override message = "You must be the owner.";

      hasPermission(_context: ViewSetContext): boolean {
        return true; // Allow access, object check will happen later
      }

      override hasObjectPermission(
        context: ViewSetContext,
        obj: unknown,
      ): boolean {
        const record = obj as { ownerId?: number };
        return record.ownerId === context.user?.id;
      }
    }

    const permission = new IsOwner();

    // Owner accessing their object
    const ownerContext = createContext({ user: { id: 1 } });
    assertEquals(
      await permission.hasObjectPermission(ownerContext, { ownerId: 1 }),
      true,
    );

    // Non-owner accessing object
    const nonOwnerContext = createContext({ user: { id: 2 } });
    assertEquals(
      await permission.hasObjectPermission(nonOwnerContext, { ownerId: 1 }),
      false,
    );
  },
});

// ============================================================================
// Message Tests
// ============================================================================

Deno.test({
  name: "Permission messages: AllowAny has positive message",
  fn() {
    const permission = new AllowAny();
    assertEquals(permission.message, "Access allowed.");
  },
});

Deno.test({
  name: "Permission messages: DenyAll has denial message",
  fn() {
    const permission = new DenyAll();
    assertEquals(permission.message, "Access denied.");
  },
});

Deno.test({
  name: "Permission messages: IsAuthenticated has auth message",
  fn() {
    const permission = new IsAuthenticated();
    assertEquals(permission.message, "Authentication required.");
  },
});

Deno.test({
  name: "Permission messages: IsAdminUser has admin message",
  fn() {
    const permission = new IsAdminUser();
    assertEquals(permission.message, "Admin access required.");
  },
});

Deno.test({
  name: "Permission messages: IsAuthenticatedOrReadOnly has action message",
  fn() {
    const permission = new IsAuthenticatedOrReadOnly();
    assertEquals(
      permission.message,
      "Authentication required for this action.",
    );
  },
});
