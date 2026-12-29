/**
 * OpenAPI 3.1 schema and interactive documentation views for Alexi REST Framework.
 *
 * Provides:
 * - {@link OpenAPIView} — serves the generated OpenAPI 3.1.0 JSON schema document.
 * - {@link SwaggerUIView} — serves an interactive Swagger UI documentation page.
 * - {@link ScalarDocsView} — serves an interactive Scalar API Reference page.
 *
 * All three views extend {@link APIView}, participate in DRF's authentication,
 * permission, throttling, and content-negotiation pipeline, and exclude
 * themselves from schema introspection automatically.
 *
 * @module @alexi/restframework/schema/views
 */

import type { URLPattern, View } from "@alexi/core/urls";
import type { AuthenticationClass } from "../authentication/mod.ts";
import { MethodNotAllowed } from "../exceptions.ts";
import type { PermissionClass } from "../permissions/mod.ts";
import {
  BaseRenderer,
  JSONRenderer,
  type RenderContext,
  type RendererClass,
} from "../renderers/mod.ts";
import type { SimpleRouter } from "../routers/default_router.ts";
import { HTTP_200_OK } from "../status.ts";
import {
  APIView,
  type APIViewContext,
  type HttpMethod,
  setViewMetadata,
  type ViewSetContext,
} from "../views/api_view.ts";
import { extendSchema } from "./decorators.ts";
import { SchemaGenerator } from "./generator.ts";
import type { OpenAPIDocument, SchemaGeneratorOptions } from "./types.ts";

// ============================================================================
// Security / HTML Escaping Helpers
// ============================================================================

/**
 * Escape HTML special characters for safe interpolation in text and attributes.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Serialize a value to JSON that is safe to embed inside an inline `<script>`
 * tag without allowing `</script>` breakout or HTML comment injection.
 */
function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Create an `APIView` URL handler that instantiates `ViewClass`, applies a
 * per-instance initializer callback, and runs the full `APIView.dispatch`
 * pipeline.
 */
function createConfiguredView<T extends APIView>(
  ViewClass: new () => T,
  configure?: (instance: T) => void,
): View {
  const view: View = async (
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> => {
    const instance = new ViewClass();
    if (configure) {
      configure(instance);
    }

    const method = request.method.toUpperCase() as HttpMethod;
    const allowedMethods = instance.getAllowedMethods();

    let handlerName: string | null = method.toLowerCase();
    const self = instance as unknown as Record<string, unknown>;

    if (typeof self[handlerName] !== "function") {
      if (method === "HEAD" && typeof self["get"] === "function") {
        handlerName = "get";
      } else {
        handlerName = null;
      }
    }

    const context: ViewSetContext = {
      request,
      params,
      action: handlerName ?? method.toLowerCase(),
      allowedMethods,
    };

    if (!handlerName) {
      instance.initialize(context);
      return await instance.handleException(
        new MethodNotAllowed(method, undefined, allowedMethods),
        context,
      );
    }

    return await instance.dispatch(context, handlerName);
  };

  setViewMetadata(view, {
    viewClass: ViewClass,
    excludeFromSchema: true,
  });

  return view;
}

// ============================================================================
// Specialized Renderers
// ============================================================================

/**
 * Renderer emitting `application/vnd.oai.openapi+json` OpenAPI 3.1 JSON
 * documents when requested via `Accept: application/vnd.oai.openapi+json` or
 * `?format=openapi`.
 */
export class OpenAPIJSONRenderer extends BaseRenderer {
  /** Official OpenAPI JSON MIME type. */
  readonly mediaType = "application/vnd.oai.openapi+json";
  /** `?format=` query parameter token. */
  readonly format = "openapi";

  /** Render the OpenAPI document object as formatted JSON. */
  render(data: unknown, _context?: RenderContext): string {
    return JSON.stringify(data, null, 2);
  }
}

/**
 * Minimal HTML renderer used by {@link SwaggerUIView} and
 * {@link ScalarDocsView} so browser `Accept: text/html` requests pass DRF
 * content negotiation cleanly.
 */
export class HTMLDocsRenderer extends BaseRenderer {
  /** HTML MIME type. */
  readonly mediaType = "text/html";
  /** `?format=` query parameter token. */
  readonly format = "html";

  /** Return rendered HTML content. */
  render(data: unknown, _context?: RenderContext): string {
    return typeof data === "string" ? data : String(data);
  }
}

// ============================================================================
// View Options Interfaces
// ============================================================================

/**
 * Configuration options for {@link OpenAPIView.asView}.
 */
export interface OpenAPIViewOptions extends SchemaGeneratorOptions {
  /** Pre-configured {@link SchemaGenerator} instance (overrides inline generator options). */
  generator?: SchemaGenerator;
  /** Optional authentication classes applied to the schema endpoint. */
  authenticationClasses?: AuthenticationClass[];
  /** Optional permission classes applied to the schema endpoint. */
  permissionClasses?: PermissionClass[];
}

/**
 * Configuration options for {@link SwaggerUIView.asView}.
 */
export interface SwaggerUIViewOptions {
  /** URL pointing to the OpenAPI 3.1 JSON schema endpoint (default: `"/api/schema/"`). */
  schemaUrl?: string;
  /** HTML page title (default: `"API Documentation — Swagger UI"`). */
  title?: string;
  /** Swagger UI CDN version (default: `"5"`). */
  swaggerUiVersion?: string;
  /** Custom Swagger UI stylesheet URL (overrides CDN default). */
  swaggerUiCssUrl?: string;
  /** Custom Swagger UI bundle script URL (overrides CDN default). */
  swaggerUiJsUrl?: string;
  /** Custom Swagger UI standalone preset script URL (overrides CDN default). */
  swaggerUiPresetUrl?: string;
  /** Additional configuration properties merged into `SwaggerUIBundle(...)`. */
  swaggerUiSettings?: Record<string, unknown>;
  /** Optional authentication classes applied to the docs endpoint. */
  authenticationClasses?: AuthenticationClass[];
  /** Optional permission classes applied to the docs endpoint. */
  permissionClasses?: PermissionClass[];
}

/**
 * Configuration options for {@link ScalarDocsView.asView}.
 */
export interface ScalarDocsViewOptions {
  /** URL pointing to the OpenAPI 3.1 JSON schema endpoint (default: `"/api/schema/"`). */
  schemaUrl?: string;
  /** HTML page title (default: `"API Documentation — Scalar"`). */
  title?: string;
  /** Custom Scalar API Reference script URL (default: jsDelivr CDN). */
  scalarJsUrl?: string;
  /** Additional Scalar configuration object serialized to `data-configuration`. */
  scalarConfiguration?: Record<string, unknown>;
  /** Optional authentication classes applied to the docs endpoint. */
  authenticationClasses?: AuthenticationClass[];
  /** Optional permission classes applied to the docs endpoint. */
  permissionClasses?: PermissionClass[];
}

// ============================================================================
// OpenAPIView
// ============================================================================

/**
 * Serves a dynamically generated OpenAPI 3.1.0 JSON schema document.
 *
 * Supports both inline configuration via `OpenAPIView.asView(options)` and
 * subclassing for reusable project-specific schema views.
 *
 * @example Mounting directly with a router
 * ```ts
 * import { path, include } from "@alexi/core/urls";
 * import { DefaultRouter } from "@alexi/restframework";
 * import { OpenAPIView, SwaggerUIView } from "@alexi/restframework/schema";
 *
 * const router = new DefaultRouter();
 * router.register("todos", TodoViewSet);
 *
 * export const urlpatterns = [
 *   path("api/", include([...router.urls])),
 *   path("api/schema/", OpenAPIView.asView({
 *     title: "Todo API",
 *     version: "1.0.0",
 *     router,
 *     prefix: "/api",
 *   })),
 *   path("api/docs/", SwaggerUIView.asView({ schemaUrl: "/api/schema/" })),
 * ];
 * ```
 */
@extendSchema({ exclude: true })
export class OpenAPIView extends APIView {
  /** Supported renderers (`application/json` default + `application/vnd.oai.openapi+json`). */
  override rendererClasses: RendererClass[] = [
    JSONRenderer,
    OpenAPIJSONRenderer,
  ];

  /** Optional pre-built {@link SchemaGenerator} instance. */
  generator?: SchemaGenerator;

  /** API title (`info.title`). */
  title?: string;

  /** API version (`info.version`). */
  version?: string;

  /** Short API summary (`info.summary`). */
  summary?: string;

  /** Detailed API description (`info.description`). */
  description?: string;

  /** Single router to introspect. */
  router?: SimpleRouter;

  /** Multiple routers to introspect. */
  routers?: SimpleRouter[];

  /** URL patterns (or lazy provider function) to introspect. */
  patterns?: ReadonlyArray<URLPattern> | (() => ReadonlyArray<URLPattern>);

  /** Optional URL path prefix prepended to router-derived paths. */
  prefix?: string;

  /** Additional {@link SchemaGeneratorOptions} forwarded to {@link SchemaGenerator}. */
  schemaOptions?: SchemaGeneratorOptions;

  /**
   * Build or return the {@link SchemaGenerator} used by this view.
   */
  getGenerator(): SchemaGenerator {
    if (this.generator) {
      return this.generator;
    }

    const opts: SchemaGeneratorOptions = {
      ...(this.schemaOptions ?? {}),
    };
    if (this.title !== undefined) opts.title = this.title;
    if (this.version !== undefined) opts.version = this.version;
    if (this.summary !== undefined) opts.summary = this.summary;
    if (this.description !== undefined) opts.description = this.description;
    if (this.router !== undefined) opts.router = this.router;
    if (this.routers !== undefined) opts.routers = this.routers;
    if (this.patterns !== undefined) opts.patterns = this.patterns;
    if (this.prefix !== undefined) opts.prefix = this.prefix;

    return new SchemaGenerator(opts);
  }

  /**
   * Generate the OpenAPI 3.1 document for the current request.
   */
  getSchema(_context: APIViewContext): OpenAPIDocument {
    return this.getGenerator().getSchema();
  }

  /**
   * Handle HTTP `GET` requests by returning the OpenAPI 3.1 JSON document.
   */
  override async get(context: APIViewContext): Promise<Response> {
    const document = this.getSchema(context);
    return Response.json(document, { status: HTTP_200_OK });
  }

  /**
   * Create a URL-mountable {@link View} for this OpenAPI schema endpoint.
   */
  static override asView(options?: OpenAPIViewOptions): View {
    const ViewClass = this as unknown as new () => OpenAPIView;
    return createConfiguredView(ViewClass, (instance) => {
      if (!options) return;
      if (options.generator) {
        instance.generator = options.generator;
      }
      if (options.authenticationClasses) {
        instance.authenticationClasses = options.authenticationClasses;
      }
      if (options.permissionClasses) {
        instance.permissionClasses = options.permissionClasses;
      }

      const {
        generator: _gen,
        authenticationClasses: _auth,
        permissionClasses: _perm,
        ...generatorOpts
      } = options;
      if (Object.keys(generatorOpts).length > 0) {
        instance.schemaOptions = {
          ...(instance.schemaOptions ?? {}),
          ...generatorOpts,
        };
      }
    });
  }
}

// ============================================================================
// SwaggerUIView
// ============================================================================

/**
 * Interactive Swagger UI documentation view pointing to an OpenAPI 3.1 schema
 * URL served by {@link OpenAPIView}.
 *
 * @example
 * ```ts
 * path("api/docs/", SwaggerUIView.asView({
 *   schemaUrl: "/api/schema/",
 *   title: "Todo API — Swagger UI",
 * }))
 * ```
 */
@extendSchema({ exclude: true })
export class SwaggerUIView extends APIView {
  /** HTML renderer for browser requests. */
  override rendererClasses: RendererClass[] = [HTMLDocsRenderer];

  /** URL pointing to the OpenAPI 3.1 JSON schema endpoint. */
  schemaUrl = "/api/schema/";

  /** HTML document title. */
  title = "API Documentation — Swagger UI";

  /** Swagger UI CDN version tag used when custom URLs are not provided. */
  swaggerUiVersion = "5";

  /** Optional custom CSS URL for Swagger UI. */
  swaggerUiCssUrl?: string;

  /** Optional custom bundle JS URL for Swagger UI. */
  swaggerUiJsUrl?: string;

  /** Optional custom standalone preset JS URL for Swagger UI. */
  swaggerUiPresetUrl?: string;

  /** Additional options merged into the `SwaggerUIBundle(...)` configuration object. */
  swaggerUiSettings?: Record<string, unknown>;

  /**
   * Render the self-contained Swagger UI HTML5 document.
   */
  renderHtml(_request?: Request): string {
    const cssUrl = this.swaggerUiCssUrl ??
      `https://cdn.jsdelivr.net/npm/swagger-ui-dist@${this.swaggerUiVersion}/swagger-ui.css`;
    const jsUrl = this.swaggerUiJsUrl ??
      `https://cdn.jsdelivr.net/npm/swagger-ui-dist@${this.swaggerUiVersion}/swagger-ui-bundle.js`;
    const presetUrl = this.swaggerUiPresetUrl ??
      `https://cdn.jsdelivr.net/npm/swagger-ui-dist@${this.swaggerUiVersion}/swagger-ui-standalone-preset.js`;

    const bundleConfig: Record<string, unknown> = {
      url: this.schemaUrl,
      dom_id: "#swagger-ui",
      deepLinking: true,
      layout: "StandaloneLayout",
      ...(this.swaggerUiSettings ?? {}),
    };

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(this.title)}</title>
  <link rel="stylesheet" href="${escapeHtml(cssUrl)}" />
  <style>
    html { box-sizing: border-box; overflow-y: scroll; }
    *, *:before, *:after { box-sizing: inherit; }
    body { margin: 0; background: #fafafa; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="${escapeHtml(jsUrl)}"></script>
  <script src="${escapeHtml(presetUrl)}"></script>
  <script>
    window.onload = function () {
      const config = ${safeJsonForScript(bundleConfig)};
      config.presets = [
        SwaggerUIBundle.presets.apis,
        SwaggerUIStandalonePreset,
      ];
      window.ui = SwaggerUIBundle(config);
    };
  </script>
</body>
</html>`;
  }

  /**
   * Handle HTTP `GET` requests by returning the Swagger UI HTML page.
   */
  override async get(context: APIViewContext): Promise<Response> {
    const html = this.renderHtml(context.request);
    return new Response(html, {
      status: HTTP_200_OK,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  /**
   * Create a URL-mountable {@link View} for this Swagger UI documentation page.
   */
  static override asView(options?: SwaggerUIViewOptions): View {
    const ViewClass = this as unknown as new () => SwaggerUIView;
    return createConfiguredView(ViewClass, (instance) => {
      if (!options) return;
      if (options.schemaUrl !== undefined) {
        instance.schemaUrl = options.schemaUrl;
      }
      if (options.title !== undefined) instance.title = options.title;
      if (options.swaggerUiVersion !== undefined) {
        instance.swaggerUiVersion = options.swaggerUiVersion;
      }
      if (options.swaggerUiCssUrl !== undefined) {
        instance.swaggerUiCssUrl = options.swaggerUiCssUrl;
      }
      if (options.swaggerUiJsUrl !== undefined) {
        instance.swaggerUiJsUrl = options.swaggerUiJsUrl;
      }
      if (options.swaggerUiPresetUrl !== undefined) {
        instance.swaggerUiPresetUrl = options.swaggerUiPresetUrl;
      }
      if (options.swaggerUiSettings !== undefined) {
        instance.swaggerUiSettings = options.swaggerUiSettings;
      }
      if (options.authenticationClasses !== undefined) {
        instance.authenticationClasses = options.authenticationClasses;
      }
      if (options.permissionClasses !== undefined) {
        instance.permissionClasses = options.permissionClasses;
      }
    });
  }
}

// ============================================================================
// ScalarDocsView
// ============================================================================

/**
 * Interactive Scalar API Reference documentation view pointing to an
 * OpenAPI 3.1 schema URL served by {@link OpenAPIView}.
 *
 * @example
 * ```ts
 * path("api/scalar/", ScalarDocsView.asView({
 *   schemaUrl: "/api/schema/",
 *   title: "Todo API — Scalar",
 * }))
 * ```
 */
@extendSchema({ exclude: true })
export class ScalarDocsView extends APIView {
  /** HTML renderer for browser requests. */
  override rendererClasses: RendererClass[] = [HTMLDocsRenderer];

  /** URL pointing to the OpenAPI 3.1 JSON schema endpoint. */
  schemaUrl = "/api/schema/";

  /** HTML document title. */
  title = "API Documentation — Scalar";

  /** Scalar API Reference script URL. */
  scalarJsUrl = "https://cdn.jsdelivr.net/npm/@scalar/api-reference";

  /** Optional Scalar configuration serialized into `data-configuration`. */
  scalarConfiguration?: Record<string, unknown>;

  /**
   * Render the self-contained Scalar API Reference HTML5 document.
   */
  renderHtml(_request?: Request): string {
    const configAttr = this.scalarConfiguration
      ? ` data-configuration="${
        escapeHtml(JSON.stringify(this.scalarConfiguration))
      }"`
      : "";

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(this.title)}</title>
  <style>
    body { margin: 0; }
  </style>
</head>
<body>
  <script id="api-reference" data-url="${
      escapeHtml(this.schemaUrl)
    }"${configAttr}></script>
  <script src="${escapeHtml(this.scalarJsUrl)}"></script>
</body>
</html>`;
  }

  /**
   * Handle HTTP `GET` requests by returning the Scalar API Reference HTML page.
   */
  override async get(context: APIViewContext): Promise<Response> {
    const html = this.renderHtml(context.request);
    return new Response(html, {
      status: HTTP_200_OK,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  /**
   * Create a URL-mountable {@link View} for this Scalar API Reference page.
   */
  static override asView(options?: ScalarDocsViewOptions): View {
    const ViewClass = this as unknown as new () => ScalarDocsView;
    return createConfiguredView(ViewClass, (instance) => {
      if (!options) return;
      if (options.schemaUrl !== undefined) {
        instance.schemaUrl = options.schemaUrl;
      }
      if (options.title !== undefined) instance.title = options.title;
      if (options.scalarJsUrl !== undefined) {
        instance.scalarJsUrl = options.scalarJsUrl;
      }
      if (options.scalarConfiguration !== undefined) {
        instance.scalarConfiguration = options.scalarConfiguration;
      }
      if (options.authenticationClasses !== undefined) {
        instance.authenticationClasses = options.authenticationClasses;
      }
      if (options.permissionClasses !== undefined) {
        instance.permissionClasses = options.permissionClasses;
      }
    });
  }
}
