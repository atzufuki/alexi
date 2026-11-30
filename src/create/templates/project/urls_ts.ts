/**
 * Project root urls.ts template generator
 *
 * Generates `project/urls.ts` — the Django-style root URL configuration
 * referenced by `ROOT_URLCONF` in `project/settings.ts`.
 *
 * @module @alexi/create/templates/project/urls_ts
 */

import { DEFAULT_TEMPLATE, type ProjectTemplate } from "../../args.ts";

/**
 * Generate project/urls.ts content for a new project.
 *
 * @param name - Project name
 * @param template - Project template preset (`minimal`, `api`, or `posts`)
 */
export function generateProjectUrls(
  name: string,
  template: ProjectTemplate = DEFAULT_TEMPLATE,
): string {
  if (template === "minimal") {
    return `/**
 * ${toPascalCase(name)} — Root URL Configuration
 *
 * Mounts the built-in admin site. When \`DEBUG = true\` and no root \`""\` route
 * is defined, Alexi automatically serves a welcome page at \`/\`.
 *
 * @module project/urls
 */

import { include, path } from "@alexi/core/urls";
import { admin } from "@alexi/core/admin";

export const urlpatterns = [
  path("admin/", include(admin.site.urls)),
];
`;
  }

  if (template === "api") {
    return `/**
 * ${toPascalCase(name)} — Root URL Configuration (REST API)
 *
 * Mounts the admin site and REST API routes via \`DefaultRouter\`.
 *
 * @module project/urls
 */

import { include, path } from "@alexi/core/urls";
import { admin } from "@alexi/core/admin";
import { DefaultRouter } from "@alexi/restframework";

const router = new DefaultRouter();
// Register your ViewSets here:
// router.register("items", ItemViewSet);

function healthView(_request: Request): Response {
  return Response.json({
    status: "ok",
    timestamp: new Date().toISOString(),
  });
}

const apiPatterns = [
  path("health/", healthView, { name: "api-health" }),
  ...router.urls,
];

export const urlpatterns = [
  path("admin/", include(admin.site.urls)),
  path("api/", include(apiPatterns)),
];
`;
  }

  return `/**
 * ${toPascalCase(name)} — Root URL Configuration
 *
 * Mounts the admin site and includes the application URL patterns.
 *
 * @module project/urls
 */

import { include, path } from "@alexi/core/urls";
import { adminSite } from "@${name}/admin.ts";
import { urlpatterns as appPatterns } from "@${name}/urls.ts";

export const urlpatterns = [
  path("admin/", include(adminSite.urls)),
  path("", include(appPatterns)),
];
`;
}

/**
 * Convert kebab-case to PascalCase
 */
function toPascalCase(str: string): string {
  return str
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
}
