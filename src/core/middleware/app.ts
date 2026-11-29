/**
 * Alexi Middleware - Django-style middleware framework
 *
 * Provides ready-to-use middleware for common use cases like CORS,
 * logging, and error handling.
 *
 * @module @alexi/middleware
 */

import type { AppConfig } from "../apps/mod.ts";

const config: AppConfig = {
  name: "alexi_middleware",
  verboseName: "Alexi Middleware",
};

export default config;
