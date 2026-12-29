/**
 * Alexi Views - Template View
 *
 * Django-style template view helper for rendering HTML templates via the
 * Django Template Language (DTL) engine with inheritance, loops, conditionals,
 * filters, auto-escaping, and context processors.
 *
 * ```ts
 * export const noteListView = templateView({
 *   templateName: "my-app/note_list.html",
 *   context: async (request, params) => ({
 *     notes: await fetchNotes(),
 *   }),
 * });
 * ```
 *
 * @module @alexi/core/views/template
 */

import {
  clearAstCache,
  globalChainLoader,
  globalFilesystemLoader,
  invalidateAstCache,
  render,
  templateRegistry,
} from "./engine/mod.ts";
import type { TemplateContext, TemplateLoader } from "./engine/mod.ts";
import { isTemplateDebug } from "./debug.ts";
import {
  applyContextProcessors,
  getTemplateAutoescape,
} from "./context_processors.ts";
import type { ContextProcessor } from "./context_processors.ts";

// Re-export engine symbols so callers can use them without a separate import
export {
  ChainTemplateLoader,
  FilesystemTemplateLoader,
  globalChainLoader,
  globalFilesystemLoader,
  MemoryTemplateLoader,
  registerTemplateDir,
  render,
  TemplateNotFoundError,
  TemplateParseError,
  templateRegistry,
} from "./engine/mod.ts";
export type { TemplateContext, TemplateLoader } from "./engine/mod.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Context factory function signature for `templateView`.
 */
export type ContextFunction = (
  request: Request,
  params: Record<string, string>,
) => TemplateContext | Promise<TemplateContext>;

/**
 * Options for `templateView`.
 */
export interface TemplateViewOptions {
  /**
   * Django-style template name, e.g. `"my-app/note_list.html"`.
   * Resolved via the global `globalChainLoader` (`templateRegistry` →
   * `globalFilesystemLoader`) or an explicit `loader`.
   */
  templateName: string;

  /**
   * Function that receives the request and URL params, and returns a context
   * object for the template.
   *
   * @example
   * ```ts
   * context: async (request, params) => ({
   *   notes: await NoteModel.objects.all().fetch(),
   * })
   * ```
   */
  context?: ContextFunction;

  /**
   * Custom template loader.
   * Defaults to the global `globalChainLoader`.
   */
  loader?: TemplateLoader;

  /**
   * Content-Type header value.
   * @default "text/html; charset=utf-8"
   */
  contentType?: string;

  /**
   * Cache-Control header value.
   * @default "no-cache"
   */
  cacheControl?: string;

  /**
   * Override debug mode for error responses.
   * When `false` (default), HTTP 500 responses return a generic
   * `"Internal Server Error"` without leaking template paths or stack traces.
   */
  debug?: boolean;

  /**
   * Optional per-view context processors run in addition to global
   * `TEMPLATES[0].OPTIONS.contextProcessors`.
   */
  contextProcessors?: ContextProcessor[];
}

// =============================================================================
// templateView
// =============================================================================

/**
 * Create a view function that renders a Django-style HTML template.
 *
 * @param options - Template view options
 * @returns Request handler `(request, params) => Promise<Response>`
 */
export function templateView(
  options: TemplateViewOptions,
): (request: Request, params: Record<string, string>) => Promise<Response> {
  const {
    templateName,
    context: contextFn,
    loader,
    contentType = "text/html; charset=utf-8",
    cacheControl = "no-cache",
    debug,
    contextProcessors,
  } = options;

  return async (
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> => {
    try {
      const viewCtx: TemplateContext = contextFn
        ? await contextFn(request, params)
        : {};

      const ctx = await applyContextProcessors(
        request,
        viewCtx,
        contextProcessors,
      );

      // Propagate CSRF token attached by CsrfViewMiddleware if not already set
      const reqCsrf = (request as unknown as Record<string, unknown>)[
        "csrfToken"
      ];
      if (
        typeof reqCsrf === "string" &&
        ctx["csrf_token"] === undefined &&
        ctx["csrfToken"] === undefined
      ) {
        ctx["csrf_token"] = reqCsrf;
      }

      const resolvedLoader = loader ?? globalChainLoader;
      const html = await render(templateName, ctx, resolvedLoader, {
        autoescape: getTemplateAutoescape(),
      });

      return new Response(html, {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Cache-Control": cacheControl,
        },
      });
    } catch (error) {
      console.error(
        `[templateView] Failed to render template: ${templateName}`,
        error,
      );
      const message = isTemplateDebug(debug)
        ? `Template error: ${templateName}\n${error}`
        : "Internal Server Error";
      return new Response(message, {
        status: 500,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
  };
}

// =============================================================================
// Cache management
// =============================================================================

/**
 * Clear the compiled AST template cache.
 * Useful for development hot-reloading and test isolation.
 */
export function clearTemplateCache(): void {
  clearAstCache();
}

/**
 * Remove a specific template from the compiled AST caches (global loaders).
 *
 * @param templateName - Template name to invalidate
 */
export function invalidateTemplate(templateName: string): void {
  invalidateAstCache(globalChainLoader, templateName);
  invalidateAstCache(templateRegistry, templateName);
  invalidateAstCache(globalFilesystemLoader, templateName);
}
