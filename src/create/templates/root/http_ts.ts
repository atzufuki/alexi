/**
 * http.ts template generator (Deno Deploy production entrypoint)
 *
 * Generates the http.ts file — the production server entrypoint.
 * Named after the HTTP protocol, just as Django's wsgi.py is named
 * after the WSGI protocol.
 *
 * @module @alexi/create/templates/root/http_ts
 */

/**
 * Generate http.ts content for a new project
 */
export function generateHttpTs(name: string): string {
  return `/**
 * ${toPascalCase(name)} — HTTP Entry Point
 *
 * Production server entrypoint for Deno Deploy and \`deno serve\`.
 * Analogous to Django's wsgi.py — a thin shell that bootstraps settings
 * (from \`ALEXI_SETTINGS_MODULE\`, pre-configured \`conf\`, or \`./settings.ts\`)
 * and exports the Application returned by \`getHttpApplication()\`.
 *
 * Usage:
 *   deno serve -A --unstable-kv project/http.ts
 *   ALEXI_SETTINGS_MODULE=./project/production.ts deno serve -A --unstable-kv project/http.ts
 *   # or deploy to Deno Deploy — it picks up the default export.
 *
 * @module http
 */

import { getHttpApplication, isSettingsConfigured } from "@alexi/core";

export default isSettingsConfigured() || Deno.env.get("ALEXI_SETTINGS_MODULE")
  ? await getHttpApplication()
  : await getHttpApplication(await import("./settings.ts"));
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
