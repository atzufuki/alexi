/**
 * Alexi Admin Dashboard View
 *
 * Renders the admin index / dashboard page (GET /admin/) using `@alexi/core/views`
 * (`admin/dashboard.html`) and enforces `@alexi/core/auth` authentication plus
 * per-model `ModelAdmin` permissions.
 *
 * @module
 */

import type { AdminSite } from "../site.ts";
import type { DatabaseBackend } from "../../db/mod.ts";
import {
  buildNavItems,
  normalizeAdminPrefix,
  renderAdminTemplate,
} from "../templates/render.ts";
import { prepareAdminCsrf, requireAdminAuth } from "./auth_guard.ts";

// =============================================================================
// Types
// =============================================================================

export interface DashboardViewContext {
  request: Request;
  params: Record<string, string>;
  adminSite: AdminSite;
  /** Optional database backend — used for live AUTH_USER_MODEL checks */
  backend?: DatabaseBackend;
  /** Optional settings — used for SECRET_KEY and AUTH_USER_MODEL when verifying JWT */
  settings?: Record<string, unknown>;
}

// =============================================================================
// Dashboard View
// =============================================================================

/**
 * Render the admin dashboard (GET /admin/).
 *
 * Authenticates the request via `@alexi/core/auth` and enforces `isAdmin`.
 * Lists registered models filtered by each `ModelAdmin`'s permissions
 * (`hasViewPermission`, `hasChangePermission`, `hasAddPermission`).
 */
export async function renderDashboard(
  context: DashboardViewContext,
): Promise<Response> {
  const { request, adminSite, backend, settings } = context;
  const urlPrefix = normalizeAdminPrefix(adminSite.urlPrefix);

  // --- Auth guard (requires valid @alexi/core/auth user + isActive + isAdmin === true) ---
  const access = await requireAdminAuth(request, urlPrefix, settings, backend);
  if (!access.allowed) {
    return access.response;
  }

  const userEmail = access.authResult.email;
  const { csrfToken, csrfCookieHeader } = prepareAdminCsrf(request, urlPrefix);
  const url = new URL(request.url);
  const navItems = buildNavItems(adminSite, url.pathname, request);

  const models = [];
  for (const model of adminSite.getRegisteredModels()) {
    const admin = adminSite.getModelAdmin(model);
    const canView = admin.hasViewPermission(request);
    const canChange = admin.hasChangePermission(request);
    const canAdd = admin.hasAddPermission(request);
    if (!canView && !canChange && !canAdd) {
      continue;
    }
    models.push({
      name: admin.getVerboseNamePlural(),
      listUrl: admin.getListUrl(),
      addUrl: admin.getAddUrl(),
      canView,
      canChange,
      canAdd,
    });
  }

  const html = await renderAdminTemplate("admin/dashboard.html", {
    title: "Site administration",
    siteTitle: adminSite.title,
    urlPrefix,
    userEmail,
    navItems,
    models,
    csrf_token: csrfToken,
    csrfToken,
  });

  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  if (csrfCookieHeader) {
    headers.append("Set-Cookie", csrfCookieHeader);
  }

  return new Response(html, {
    status: 200,
    headers,
  });
}
