/**
 * Alexi Admin Delete Confirmation View
 *
 * Renders the delete confirmation page for a model instance using
 * `@alexi/core/views` (`admin/delete_confirmation.html`).
 *
 * Wires:
 * - `modelAdmin.getQueryset(request, backend)` for object lookup
 * - `modelAdmin.hasDeletePermission(request, obj)` enforcement (403)
 * - `modelAdmin.deleteModel(request, obj)` for deletion
 *
 * - GET  /admin/<model>/<id>/delete/  → confirmation page
 * - POST /admin/<model>/<id>/delete/  → delete object, redirect to changelist
 *
 * @module
 */

import type { DatabaseBackend, Model } from "../../db/mod.ts";
import type { AdminSite } from "../site.ts";
import {
  coercePrimaryKey,
  type ModelAdmin,
  normalizeQueryset,
} from "../model_admin.ts";
import { getModelFields, getModelMeta } from "../introspection.ts";
import {
  buildNavItems,
  normalizeAdminPrefix,
  renderAdminTemplate,
} from "../templates/render.ts";
import {
  enforceAdminCsrf,
  prepareAdminCsrf,
  requireAdminAuth,
} from "./auth_guard.ts";

// =============================================================================
// Types
// =============================================================================

export interface DeleteViewContext {
  request: Request;
  params: Record<string, string>;
  adminSite: AdminSite;
  backend: DatabaseBackend;
  settings?: Record<string, unknown>;
}

// =============================================================================
// Helpers
// =============================================================================

async function fetchModelInstance(
  modelAdmin: ModelAdmin,
  request: Request,
  backend: DatabaseBackend,
  id: string,
): Promise<Model | null> {
  try {
    const meta = getModelMeta(modelAdmin.model);
    const pkName = meta.primaryKey ?? "id";
    const pkValue = coercePrimaryKey(modelAdmin.model, id);
    const qs = normalizeQueryset(
      modelAdmin.getQueryset(request, backend),
      backend,
    );
    const filtered = qs.filter({ [pkName]: pkValue });
    const fetched = await filtered.limit(1).fetch();
    const items = fetched.array() as Model[];
    return items[0] ?? null;
  } catch {
    return null;
  }
}

function buildObjectSummary(
  instance: Model,
  modelAdmin: ModelAdmin,
): { verboseName: string; displayValue: string } {
  const meta = getModelMeta(modelAdmin.model);
  const pkField = meta.primaryKey ?? "id";
  const fields = getModelFields(modelAdmin.model);
  const r = instance as unknown as Record<string, unknown>;

  const readField = (name: string): unknown => {
    const v = r[name];
    if (v && typeof v === "object") {
      if ("isLoaded" in v) {
        return (v as unknown as { id: unknown }).id;
      }
      if ("get" in v) {
        return (v as { get(): unknown }).get();
      }
    }
    return v;
  };

  const pkValue = meta.isCompositePrimaryKey
    ? (Array.isArray(instance.pk)
      ? `(${instance.pk.join(", ")})`
      : String(instance.pk ?? ""))
    : readField(pkField);
  const pkFieldSet = new Set(meta.primaryKeyFields);
  const displayField = fields.find((f) =>
    !pkFieldSet.has(f.name) &&
    (f.type === "CharField" || f.type === "TextField")
  );
  const rawDisplay = displayField
    ? String(readField(displayField.name) ?? "")
    : String(pkValue ?? "");

  return {
    verboseName: meta.verboseName,
    displayValue: rawDisplay || `#${pkValue}`,
  };
}

// =============================================================================
// Delete Confirmation View (GET + POST)
// =============================================================================

/**
 * Render the delete confirmation page for a model instance.
 *
 * @param context   - View context
 * @param modelName - Lowercase model name from the URL
 * @param objectId  - Object PK to delete
 */
export async function renderDeleteConfirmation(
  context: DeleteViewContext,
  modelName: string,
  objectId: string,
): Promise<Response> {
  const { request, adminSite, backend, settings } = context;
  const urlPrefix = normalizeAdminPrefix(adminSite.urlPrefix);

  // --- Auth guard (requires valid @alexi/core/auth user + isAdmin === true) ---
  const access = await requireAdminAuth(request, urlPrefix, settings, backend);
  if (!access.allowed) {
    return access.response;
  }

  const userEmail = access.authResult.email;

  // --- Find model admin ---
  const modelAdmin = adminSite.getModelAdminByName(modelName);
  if (!modelAdmin) {
    return new Response("Model not found", { status: 404 });
  }

  const meta = getModelMeta(modelAdmin.model);
  const listUrl = modelAdmin.getListUrl();
  const changeUrl = modelAdmin.getDetailUrl(objectId);
  const deleteAction = modelAdmin.getDeleteUrl(objectId);
  const url = new URL(request.url);
  const navItems = buildNavItems(adminSite, url.pathname, request);
  const title = `Delete ${meta.verboseName}`;

  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  // Enforce CSRF early on POST before mutating or leaking state
  if (request.method === "POST") {
    const csrfError = await enforceAdminCsrf(request);
    if (csrfError) {
      return csrfError;
    }
  }

  // Fetch object through modelAdmin.getQueryset(request, backend)
  const instance = await fetchModelInstance(
    modelAdmin,
    request,
    backend,
    objectId,
  );
  if (!instance) {
    return new Response("Object not found", { status: 404 });
  }

  // Enforce modelAdmin.hasDeletePermission(request, obj)
  if (!modelAdmin.hasDeletePermission(request, instance)) {
    return new Response("Forbidden: delete permission required.", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const objectSummary = buildObjectSummary(instance, modelAdmin);

  // =========================================================================
  // GET: Render confirmation page
  // =========================================================================

  if (request.method === "GET") {
    const { csrfToken, csrfCookieHeader } = prepareAdminCsrf(
      request,
      urlPrefix,
    );

    const html = await renderAdminTemplate("admin/delete_confirmation.html", {
      title,
      pageTitle: title,
      siteTitle: adminSite.title,
      urlPrefix,
      userEmail,
      navItems,
      listUrl,
      changeUrl,
      deleteAction,
      objectId,
      verboseName: meta.verboseName,
      verboseNamePlural: meta.verboseNamePlural,
      objectSummary,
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

  // =========================================================================
  // POST: Perform deletion via modelAdmin.deleteModel() and redirect
  // =========================================================================

  try {
    await modelAdmin.deleteModel(request, instance);
  } catch (err) {
    const { csrfToken } = prepareAdminCsrf(request, urlPrefix);
    const html = await renderAdminTemplate("admin/delete_confirmation.html", {
      title,
      pageTitle: title,
      siteTitle: adminSite.title,
      urlPrefix,
      userEmail,
      navItems,
      listUrl,
      changeUrl,
      deleteAction,
      objectId,
      verboseName: meta.verboseName,
      verboseNamePlural: meta.verboseNamePlural,
      objectSummary,
      error: String(err),
      csrf_token: csrfToken,
      csrfToken,
    });

    return new Response(html, {
      status: 500,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  // Redirect to changelist on success
  return new Response(null, {
    status: 302,
    headers: { Location: listUrl, "HX-Redirect": listUrl },
  });
}
