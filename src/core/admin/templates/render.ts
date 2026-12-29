/**
 * Admin Template Rendering Engine (backed by `@alexi/core/views`)
 *
 * Loads admin HTML templates using a `ChainTemplateLoader` that checks the
 * global `@alexi/core/views` template loaders first (`templateRegistry` and
 * configured `TEMPLATES.DIRS` / `APP_DIRS`) and falls back to the built-in
 * templates shipped under `src/core/admin/templates/`.
 *
 * This gives projects Django-style admin template overriding out of the box
 * while ensuring admin works with zero extra template configuration.
 *
 * @module @alexi/core/admin/templates/render
 */

import { fromFileUrl } from "@std/path";
import {
  ChainTemplateLoader,
  globalFilesystemLoader,
  render,
  type TemplateContext,
  type TemplateLoader,
  TemplateNotFoundError,
  templateRegistry,
} from "../../views/mod.ts";
import type { AdminSite } from "../site.ts";

// =============================================================================
// Built-in Package Template Loader
// =============================================================================

const TEMPLATES_ROOT_URL = new URL("./", import.meta.url);

class AdminPackageTemplateLoader implements TemplateLoader {
  async load(name: string): Promise<string> {
    const cleanName = name.replace(/^\/+/, "");
    if (
      cleanName.includes("..") ||
      cleanName.includes("\\") ||
      cleanName.includes("\0")
    ) {
      throw new TemplateNotFoundError(name);
    }

    const templateUrl = new URL(cleanName, TEMPLATES_ROOT_URL);
    if (!templateUrl.href.startsWith(TEMPLATES_ROOT_URL.href)) {
      throw new TemplateNotFoundError(name);
    }

    if (
      templateUrl.protocol === "file:" &&
      typeof Deno !== "undefined" &&
      typeof Deno.readTextFile === "function"
    ) {
      try {
        return await Deno.readTextFile(fromFileUrl(templateUrl));
      } catch {
        throw new TemplateNotFoundError(name);
      }
    }

    try {
      const response = await fetch(templateUrl);
      if (!response.ok) {
        throw new TemplateNotFoundError(name);
      }
      return await response.text();
    } catch (err) {
      if (err instanceof TemplateNotFoundError) throw err;
      throw new TemplateNotFoundError(name);
    }
  }
}

const builtInAdminTemplateLoader = new AdminPackageTemplateLoader();

/**
 * Chain template loader for admin views:
 * 1. Global `@alexi/core/views` chain (`templateRegistry` → `globalFilesystemLoader`)
 *    so project templates override built-in admin templates (Django parity).
 * 2. Built-in templates bundled in `src/core/admin/templates/`.
 */
export const adminTemplateLoader: ChainTemplateLoader = new ChainTemplateLoader(
  [templateRegistry, globalFilesystemLoader, builtInAdminTemplateLoader],
);

/**
 * Render an admin template via `@alexi/core/views`'s DTL engine.
 */
export async function renderAdminTemplate(
  templateName: string,
  context: TemplateContext,
  loader: TemplateLoader = adminTemplateLoader,
): Promise<string> {
  return await render(templateName, context, loader);
}

// =============================================================================
// Shared Admin View Helpers
// =============================================================================

/**
 * Normalize an admin URL prefix to have a leading slash and no trailing slash.
 */
export function normalizeAdminPrefix(rawPrefix: string): string {
  let prefix = rawPrefix.replace(/\/$/, "");
  if (!prefix.startsWith("/")) prefix = `/${prefix}`;
  return prefix;
}

export interface AdminNavItem {
  name: string;
  url: string;
  active: boolean;
}

/**
 * Build sidebar navigation items from registered models, respecting
 * `ModelAdmin` permissions (`hasViewPermission` / `hasChangePermission` /
 * `hasAddPermission`).
 */
export function buildNavItems(
  site: AdminSite,
  currentPath: string,
  request?: Request,
): AdminNavItem[] {
  const urlPrefix = normalizeAdminPrefix(site.urlPrefix);
  const items: AdminNavItem[] = [
    {
      name: "Dashboard",
      url: `${urlPrefix}/`,
      active: currentPath === `${urlPrefix}/`,
    },
  ];

  for (const model of site.getRegisteredModels()) {
    const admin = site.getModelAdmin(model);
    if (
      !admin.hasViewPermission(request) &&
      !admin.hasChangePermission(request) &&
      !admin.hasAddPermission(request)
    ) {
      continue;
    }
    const url = admin.getListUrl();
    items.push({
      name: admin.getVerboseNamePlural(),
      url,
      active: currentPath.startsWith(url),
    });
  }

  return items;
}
