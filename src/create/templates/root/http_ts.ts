/**
 * http.ts template generator (Deno Deploy, `deno serve`, and `deno desktop` entrypoint)
 *
 * Generates the http.ts file — the production server and desktop entrypoint.
 * Named after the HTTP protocol, just as Django's wsgi.py is named
 * after the WSGI protocol.
 *
 * Statically imports `./settings.ts` as `defaultSettings` so `deno desktop`
 * and `deno compile` automatically include the settings module graph without
 * requiring extra `--include` flags, while still respecting pre-configured
 * settings (`isSettingsConfigured()`) and `ALEXI_SETTINGS_MODULE` overrides.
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
 * Production server and desktop entrypoint for Deno Deploy, \`deno serve\`,
 * and \`deno desktop\`.
 * Analogous to Django's wsgi.py — a thin shell that bootstraps settings
 * (from \`ALEXI_SETTINGS_MODULE\`, pre-configured \`conf\`, or \`./settings.ts\`)
 * and exports the Application returned by \`getHttpApplication()\`.
 *
 * Usage:
 *   deno serve -A --unstable-kv project/http.ts
 *   deno desktop -A --unstable-kv project/http.ts
 *   ALEXI_SETTINGS_MODULE=./project/production.ts deno serve -A --unstable-kv project/http.ts
 *   # or deploy to Deno Deploy — it picks up the default export.
 *
 * @module http
 */

import { getHttpApplication, isSettingsConfigured } from "@alexi/core";
import * as defaultSettings from "./settings.ts";

export default isSettingsConfigured() || Deno.env.get("ALEXI_SETTINGS_MODULE")
  ? await getHttpApplication()
  : await getHttpApplication(defaultSettings);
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
