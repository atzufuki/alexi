/**
 * Alexi Middleware - Django-style middleware framework
 *
 * Provides ready-to-use middleware for common use cases like security,
 * common URL handling, CORS, CSRF, logging, and error handling.
 *
 * @module @alexi/core/middleware/config
 */

import type { AppConfig } from "../apps/mod.ts";

/**
 * App configuration for `@alexi/core/middleware`.
 */
export const MiddlewareConfig: AppConfig = {
  name: "alexi_middleware",
  verboseName: "Alexi Middleware",
};

export default MiddlewareConfig;
