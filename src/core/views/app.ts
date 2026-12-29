/**
 * Alexi Views - Django-style view helpers
 *
 * Provides view helper functions for common response patterns like
 * template rendering, redirects, and JSON responses.
 *
 * @module @alexi/core/views/config
 */

import type { AppConfig } from "../apps/mod.ts";

/**
 * App configuration for `@alexi/core/views`.
 */
export const ViewsConfig: AppConfig = {
  name: "alexi_views",
  verboseName: "Alexi Views",
};

export default ViewsConfig;
