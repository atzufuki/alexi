/**
 * Worker settings.ts template generator
 *
 * @module @alexi/create/templates/unified/workers/settings_ts
 */

/**
 * Generate workers/<name>/settings.ts content
 *
 * This is the Service Worker's settings module — the browser-side equivalent
 * of project/settings.ts. It is passed to getWorkerApplication(settings) in the Service Worker entry point.
 */
export function generateWorkerSettingsTs(name: string): string {
  return `/**
 * ${toPascalCase(name)} Worker Settings
 *
 * Service Worker settings module — the browser-side equivalent of
 * project/settings.ts. Passed to getWorkerApplication() in the Service Worker entry point.
 *
 * @module ${name}/workers/${name}/settings
 */

import { RestBackend } from "@alexi/core/db/backends/rest";
import { PostEndpoint } from "./endpoints.ts";
import { urlpatterns } from "./urls.ts";

// =============================================================================
// Database — REST backend proxies ORM queries to the server API
// =============================================================================

export const DATABASES = {
  default: new RestBackend({
    apiUrl: "/api",
    endpoints: [PostEndpoint],
  }),
};

// =============================================================================
// URL Configuration
// =============================================================================

// Static import — dynamic import() is disallowed in Service Workers.
// See https://github.com/w3c/ServiceWorker/issues/1356
export const ROOT_URLCONF = urlpatterns;

// =============================================================================
// Templates
// =============================================================================

/**
 * Django-style TEMPLATES setting.
 * APP_DIRS: true automatically discovers <appPath>/templates/ for each
 * installed app. DIRS lists additional explicit template directories.
 */
export const TEMPLATES = [
  {
    APP_DIRS: true,
    DIRS: [] as string[],
  },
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
