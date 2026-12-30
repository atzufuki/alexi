/**
 * Alexi Admin Change List View
 *
 * Renders the model list / changelist page (GET /admin/<model>/) using
 * `@alexi/core/views` (`admin/changelist.html`).
 *
 * Wires the full `ModelAdmin` pipeline:
 * - `hasViewPermission` / `hasChangePermission` / `hasAddPermission` / `hasDeletePermission`
 * - `getQueryset(request, backend)`
 * - `getFilteredQueryset(qs, searchParams)`
 * - `getSearchResults(qs, searchQuery)`
 * - `getOrderedQueryset(qs, ordering)`
 * - `paginate(qs, page, perPage)`
 * - `getActions(request)` & `executeAction(action, request, selectedIds, backend)`
 *
 * @module
 */

import type { AdminSite } from "../site.ts";
import {
  encodeObjectPk,
  type ModelAdmin,
  normalizeQueryset,
} from "../model_admin.ts";
import type { DatabaseBackend, Model } from "../../db/mod.ts";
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

export interface ChangeListViewContext {
  request: Request;
  params: Record<string, string>;
  adminSite: AdminSite;
  backend: DatabaseBackend;
  settings?: Record<string, unknown>;
}

// =============================================================================
// Helpers
// =============================================================================

function humanize(str: string): string {
  return str
    .replace(/([A-Z])/g, " $1")
    .replace(/_/g, " ")
    .replace(/^./, (s) => s.toUpperCase())
    .trim();
}

function formatValue(value: unknown, emptyDisplay = "-"): string {
  if (value === null || value === undefined) return emptyDisplay;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (value instanceof Date) return value.toLocaleString();
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * Safely extract a display value from a model field instance.
 *
 * - For regular fields: calls `.get()` to retrieve the value.
 * - For ForeignKey fields that are loaded: returns the related object's
 *   primary key (a primitive) rather than the live model instance, to avoid
 *   cascading serialization errors when the related model itself has unloaded
 *   ForeignKey fields.
 * - For ForeignKey fields that are NOT loaded: falls back to the raw FK ID
 *   via `.id` instead of throwing.
 * - For plain (non-field) values: returns the value as-is.
 */
function safeGetFieldValue(v: unknown): unknown {
  if (v === null || v === undefined || typeof v !== "object") return v;
  const obj = v as Record<string, unknown>;
  if (typeof obj["isLoaded"] === "function") {
    const fk = obj as {
      isLoaded(): boolean;
      get(): unknown;
      id: unknown;
    };
    if (!fk.isLoaded()) return fk.id;
    const related = fk.get() as Record<string, unknown> | null;
    if (related === null || related === undefined) return fk.id;
    if (typeof related["pk"] !== "undefined") return related["pk"];
    return fk.id;
  }
  if (typeof obj["get"] === "function") {
    return (obj as { get(): unknown }).get();
  }
  return v;
}

/**
 * Build a URL that preserves existing query params but overrides specified ones.
 */
function buildUrl(
  baseUrl: string,
  params: URLSearchParams,
  overrides: Record<string, string | null>,
): string {
  const newParams = new URLSearchParams(params);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) {
      newParams.delete(key);
    } else {
      newParams.set(key, value);
    }
  }
  const qs = newParams.toString();
  return qs ? `${baseUrl}?${qs}` : baseUrl;
}

// =============================================================================
// Filter Context Builder
// =============================================================================

interface FilterSectionContext {
  label: string;
  options: Array<{ label: string; url: string; active: boolean }>;
}

function buildFilterSections(
  modelAdmin: ModelAdmin,
  listUrl: string,
  searchParams: URLSearchParams,
): FilterSectionContext[] {
  const filterFields = modelAdmin.listFilter;
  if (filterFields.length === 0) return [];

  const modelFields = getModelFields(modelAdmin.model);
  const sections: FilterSectionContext[] = [];

  for (const fieldName of filterFields) {
    const field = modelFields.find((f) => f.name === fieldName);
    if (!field) continue;

    const label = field.options.verboseName ?? humanize(fieldName);
    const activeValue = searchParams.get(fieldName);
    const choices = field.options.choices ?? [];

    if (field.type === "BooleanField") {
      sections.push({
        label,
        options: [
          {
            label: "All",
            url: buildUrl(listUrl, searchParams, {
              [fieldName]: null,
              p: null,
            }),
            active: !activeValue,
          },
          {
            label: "Yes",
            url: buildUrl(listUrl, searchParams, {
              [fieldName]: "true",
              p: null,
            }),
            active: activeValue === "true",
          },
          {
            label: "No",
            url: buildUrl(listUrl, searchParams, {
              [fieldName]: "false",
              p: null,
            }),
            active: activeValue === "false",
          },
        ],
      });
    } else if (choices.length > 0) {
      const options = [
        {
          label: "All",
          url: buildUrl(listUrl, searchParams, { [fieldName]: null, p: null }),
          active: !activeValue,
        },
        ...choices.map(([value, display]) => ({
          label: display,
          url: buildUrl(listUrl, searchParams, {
            [fieldName]: String(value),
            p: null,
          }),
          active: activeValue === String(value),
        })),
      ];
      sections.push({ label, options });
    }
  }

  return sections;
}

// =============================================================================
// Pagination Context Builder
// =============================================================================

interface PaginationTemplateContext {
  info: string;
  prevUrl: string | null;
  nextUrl: string | null;
  items: Array<
    { isEllipsis: true } | {
      isEllipsis: false;
      page: number;
      url: string;
      active: boolean;
    }
  >;
}

function buildPaginationContext(
  total: number,
  page: number,
  perPage: number,
  totalPages: number,
  listUrl: string,
  searchParams: URLSearchParams,
): PaginationTemplateContext | null {
  if (totalPages <= 1) return null;

  const prevUrl = page > 1
    ? buildUrl(listUrl, searchParams, { p: String(page - 1) })
    : null;
  const nextUrl = page < totalPages
    ? buildUrl(listUrl, searchParams, { p: String(page + 1) })
    : null;

  const windowSize = 2;
  const pages = new Set<number>();
  pages.add(1);
  pages.add(totalPages);
  for (
    let i = Math.max(1, page - windowSize);
    i <= Math.min(totalPages, page + windowSize);
    i++
  ) {
    pages.add(i);
  }

  const sortedPages = Array.from(pages).sort((a, b) => a - b);
  const items: PaginationTemplateContext["items"] = [];
  let prev = 0;
  for (const p of sortedPages) {
    if (p - prev > 1) {
      items.push({ isEllipsis: true });
    }
    items.push({
      isEllipsis: false,
      page: p,
      url: buildUrl(listUrl, searchParams, { p: String(p) }),
      active: p === page,
    });
    prev = p;
  }

  const start = (page - 1) * perPage + 1;
  const end = Math.min(page * perPage, total);

  return {
    info: `${start}–${end} of ${total}`,
    prevUrl,
    nextUrl,
    items,
  };
}

// =============================================================================
// Change List View
// =============================================================================

/**
 * Render the model change list (GET /admin/<model>/) or execute a bulk action
 * (POST /admin/<model>/).
 *
 * Query parameters:
 *  - `q`        — search query (passed to `modelAdmin.getSearchResults`)
 *  - `p`        — page number (1-based, passed to `modelAdmin.paginate`)
 *  - `o`        — ordering field (passed to `modelAdmin.getOrderedQueryset`)
 *  - `<field>`  — filter by field value (passed to `modelAdmin.getFilteredQueryset`)
 */
export async function renderChangeList(
  context: ChangeListViewContext,
  modelName: string,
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

  // --- Enforce view/change permission ---
  if (
    !modelAdmin.hasViewPermission(request) &&
    !modelAdmin.hasChangePermission(request)
  ) {
    return new Response("Forbidden: view permission required.", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const meta = getModelMeta(modelAdmin.model);
  const fields = getModelFields(modelAdmin.model);
  const pkFieldName = meta.primaryKey ?? "id";
  const url = new URL(request.url);
  const searchParams = url.searchParams;
  const listUrl = modelAdmin.getListUrl();

  // --- Handle bulk action POST ---
  if (request.method === "POST") {
    const formData = await request.formData();
    const csrfVal = formData.get("csrfmiddlewaretoken");
    const csrfError = await enforceAdminCsrf(
      request,
      typeof csrfVal === "string" ? csrfVal : null,
    );
    if (csrfError) {
      return csrfError;
    }

    const action = String(formData.get("action") ?? "");
    const selectedIds = formData.getAll("_selected_action").map(String);

    if (action && selectedIds.length > 0) {
      const actionResult = await modelAdmin.executeAction(
        action,
        request,
        selectedIds,
        backend,
      );
      if (actionResult.response) {
        return actionResult.response;
      }
    }

    return new Response(null, {
      status: 302,
      headers: {
        Location: listUrl,
        "HX-Redirect": listUrl,
      },
    });
  }

  // --- Parse query params ---
  const searchQuery = searchParams.get("q") ?? "";
  const requestedPage = Math.max(
    1,
    parseInt(searchParams.get("p") ?? "1", 10) || 1,
  );
  const ordering = searchParams.get("o") ?? "";
  const perPage = modelAdmin.listPerPage;

  // --- Determine columns ---
  const listDisplay = modelAdmin.listDisplay.length > 0
    ? modelAdmin.listDisplay
    : fields.slice(0, 6).map((f) => f.name);

  // --- Load data via wired ModelAdmin queryset pipeline ---
  let loadedRows: Array<{
    row: Model | Record<string, unknown>;
    item: Record<string, unknown>;
  }> = [];
  let totalCount = 0;
  let currentPage = requestedPage;
  let totalPages = 1;

  // Collect ForeignKey field names for eager loading via selectRelated()
  const fkFieldNames = fields
    .filter((f) => f.type === "ForeignKey" || f.type === "OneToOneField")
    .map((f) => f.name);

  try {
    let qs = normalizeQueryset(
      modelAdmin.getQueryset(request, backend),
      backend,
    );
    qs = modelAdmin.getFilteredQueryset(qs, searchParams) as typeof qs;
    qs = modelAdmin.getSearchResults(qs, searchQuery) as typeof qs;
    qs = modelAdmin.getOrderedQueryset(qs, ordering || null) as typeof qs;

    if (fkFieldNames.length > 0 && typeof qs.selectRelated === "function") {
      qs = qs.selectRelated(...fkFieldNames);
    }

    const pageResult = await modelAdmin.paginate(qs, requestedPage, perPage);
    totalCount = pageResult.totalCount;
    currentPage = pageResult.currentPage;
    totalPages = pageResult.totalPages;

    loadedRows = pageResult.objects.map((row) => {
      const item: Record<string, unknown> = {};
      const r = row as unknown as Record<string, unknown>;
      for (const f of fields) {
        item[f.name] = safeGetFieldValue(r[f.name]);
      }
      return { row, item };
    });
  } catch (err) {
    console.error(`[Admin] Failed to load ${modelName} list:`, err);
  }

  // --- Build column headers ---
  const listDisplayLinks = modelAdmin.listDisplayLinks.length > 0
    ? modelAdmin.listDisplayLinks
    : listDisplay.length > 0
    ? [listDisplay[0]]
    : [];

  const columns = listDisplay.map((fieldName) => {
    const field = fields.find((f) => f.name === fieldName);
    const label = field?.options.verboseName ?? humanize(fieldName);
    const isOrdering = ordering === fieldName || ordering === `-${fieldName}`;
    const isDesc = ordering === `-${fieldName}`;
    const nextOrder = isOrdering && !isDesc ? `-${fieldName}` : fieldName;

    return {
      label,
      isOrdering,
      arrow: isOrdering ? (isDesc ? " ▾" : " ▴") : "",
      sortUrl: buildUrl(listUrl, searchParams, { o: nextOrder, p: null }),
    };
  });

  // --- Build table rows ---
  const emptyDisplay = modelAdmin.emptyValueDisplay ?? "-";
  const rows = loadedRows.map(({ row, item }) => {
    const id = meta.isCompositePrimaryKey
      ? encodeObjectPk(modelAdmin.model, row)
      : (encodeObjectPk(modelAdmin.model, row) ||
        String(item[pkFieldName] ?? item.id ?? item[fields[0]?.name] ?? ""));
    const changeUrl = modelAdmin.getDetailUrl(id);

    const cells = listDisplay.map((fieldName) => ({
      display: formatValue(item[fieldName], emptyDisplay),
      isLink: listDisplayLinks.includes(fieldName),
      url: changeUrl,
    }));

    return { id, cells };
  });

  const filters = buildFilterSections(modelAdmin, listUrl, searchParams);
  const pagination = buildPaginationContext(
    totalCount,
    currentPage,
    perPage,
    totalPages,
    listUrl,
    searchParams,
  );

  const showSearch = modelAdmin.searchFields.length > 0;
  const searchPlaceholder = modelAdmin.searchPlaceholder ||
    `Search ${modelAdmin.getVerboseNamePlural().toLowerCase()}...`;
  const searchHiddenParams = Array.from(searchParams.entries())
    .filter(([k]) => k !== "q" && k !== "p")
    .map(([key, value]) => ({ key, value }));
  const clearSearchUrl = buildUrl(listUrl, searchParams, { q: null, p: null });

  const countSummary = searchQuery
    ? `${totalCount} ${meta.verboseNamePlural.toLowerCase()} matching "${searchQuery}"`
    : `${totalCount} ${meta.verboseNamePlural.toLowerCase()}`;

  const actions = modelAdmin.getActions(request);
  const canAdd = modelAdmin.hasAddPermission(request);
  const { csrfToken, csrfCookieHeader } = prepareAdminCsrf(request, urlPrefix);
  const navItems = buildNavItems(adminSite, url.pathname, request);

  const html = await renderAdminTemplate("admin/changelist.html", {
    title: meta.verboseNamePlural,
    siteTitle: adminSite.title,
    urlPrefix,
    userEmail,
    navItems,
    verboseName: meta.verboseName,
    verboseNamePlural: meta.verboseNamePlural,
    listUrl,
    addUrl: modelAdmin.getAddUrl(),
    canAdd,
    filters,
    showSearch,
    searchQuery,
    searchPlaceholder,
    searchHiddenParams,
    clearSearchUrl,
    actions,
    countSummary,
    columns,
    rows,
    emptyColspan: listDisplay.length + 1,
    emptyMessage: `0 ${meta.verboseNamePlural.toLowerCase()}`,
    pagination,
    csrf_token: csrfToken,
    csrfToken,
  });

  const responseHeaders = new Headers({
    "Content-Type": "text/html; charset=utf-8",
  });
  if (csrfCookieHeader) {
    responseHeaders.append("Set-Cookie", csrfCookieHeader);
  }

  return new Response(html, {
    status: 200,
    headers: responseHeaders,
  });
}
