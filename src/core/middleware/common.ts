/**
 * Common Middleware for Alexi
 *
 * Mirrors Django's `django.middleware.common.CommonMiddleware`, providing
 * `APPEND_SLASH` trailing-slash normalization redirects.
 *
 * @module @alexi/core/middleware/common
 */

import { conf, isSettingsConfigured } from "../conf.ts";
import { getUrlConf, resolve } from "../urls/resolver.ts";
import type { URLPattern } from "../urls/types.ts";
import { BaseMiddleware } from "./types.ts";
import type { MiddlewareClass, NextFunction } from "./types.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Configuration options for {@link CommonMiddleware} and
 * {@link commonMiddleware}.
 */
export interface CommonOptions {
  /**
   * Whether to redirect missing-trailing-slash URLs to their slash-terminated
   * equivalents with HTTP 301 when the latter matches an active URL pattern.
   *
   * Falls back to `settings.APPEND_SLASH` (`true` by default).
   */
  appendSlash?: boolean;

  /**
   * Optional explicit URL patterns to test against when checking whether
   * `pathname + "/"` resolves. Defaults to the active `ROOT_URLCONF`.
   */
  urls?: URLPattern[];
}

const SAFE_REDIRECT_METHODS = new Set(["GET", "HEAD"]);

// =============================================================================
// CommonMiddleware
// =============================================================================

/**
 * Django-style `CommonMiddleware` supporting `APPEND_SLASH`.
 *
 * When a `GET` or `HEAD` request receives a `404` for a path that does not end
 * with `/`, and `APPEND_SLASH` is enabled (the default), this middleware checks
 * whether `pathname + "/"` resolves in the active URL configuration. If it
 * does, a permanent HTTP `301` redirect to `pathname + "/" + search` is
 * returned.
 *
 * Non-safe methods (`POST`, `PUT`, `PATCH`, `DELETE`) are never redirected to
 * avoid silently discarding request bodies.
 */
export class CommonMiddleware extends BaseMiddleware {
  protected readonly options: CommonOptions;

  constructor(getResponse: NextFunction, options: CommonOptions = {}) {
    super(getResponse);
    this.options = options;
  }

  private _shouldAppendSlash(): boolean {
    if (this.options.appendSlash !== undefined) {
      return this.options.appendSlash;
    }
    if (isSettingsConfigured()) {
      return conf.APPEND_SLASH ?? true;
    }
    return true;
  }

  override async call(request: Request): Promise<Response> {
    const response = await this.getResponse(request);

    if (response.status !== 404 || !this._shouldAppendSlash()) {
      return response;
    }

    if (!SAFE_REDIRECT_METHODS.has(request.method.toUpperCase())) {
      return response;
    }

    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname.endsWith("/")) {
      return response;
    }

    const patterns = this.options.urls ?? getUrlConf();
    if (!patterns || patterns.length === 0) {
      return response;
    }

    const candidatePath = `${url.pathname}/`;
    if (resolve(candidatePath, patterns) !== null) {
      // Cancel/drain the original 404 body if present
      await response.body?.cancel().catch(() => {});
      return new Response(null, {
        status: 301,
        headers: {
          Location: `${candidatePath}${url.search}`,
        },
      });
    }

    return response;
  }
}

/**
 * Factory returning a configured {@link CommonMiddleware} subclass.
 *
 * @example
 * ```ts
 * import { commonMiddleware } from "@alexi/core/middleware";
 *
 * export const MIDDLEWARE = [
 *   commonMiddleware({ appendSlash: true }),
 * ];
 * ```
 */
export function commonMiddleware(
  options: CommonOptions = {},
): MiddlewareClass {
  return class ConfiguredCommonMiddleware extends CommonMiddleware {
    constructor(getResponse: NextFunction) {
      super(getResponse, options);
    }
  };
}
