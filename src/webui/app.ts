/**
 * Alexi WebUI Application
 *
 * Desktop application support using WebUI.
 * Wraps web applications in native desktop windows.
 *
 * @module @alexi/webui/config
 */

import type { AppConfig } from "@alexi/core/apps";

/**
 * App configuration for `@alexi/webui`.
 */
export const WebuiConfig: AppConfig = {
  /**
   * App name. Must match the name in INSTALLED_APPS.
   */
  name: "alexi_webui",

  /**
   * Human-readable name.
   */
  verboseName: "Alexi WebUI",

  appPath: new URL("./", import.meta.url).href,
};

export default WebuiConfig;
