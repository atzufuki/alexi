/**
 * Project root urls.ts template generator
 *
 * Generates `project/urls.ts` — the Django-style root URL configuration
 * referenced by `ROOT_URLCONF` in `project/settings.ts`.
 *
 * @module @alexi/create/templates/project/urls_ts
 */

/**
 * Generate project/urls.ts content for a new project
 */
export function generateProjectUrls(name: string): string {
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
