/**
 * Alexi Template Engine - Renderer
 *
 * Renders a parsed AST against a context object, resolving template
 * inheritance, includes, loops, conditionals, DTL filters, `{% url %}`,
 * `{% static %}`, `{% csrf_token %}`, `{% with %}`, and compiled AST caching.
 *
 * No Deno-specific APIs — compatible with Service Workers and browsers.
 */

import { parse, TemplateParseError } from "./parser.ts";
import type {
  ASTNode,
  AutoescapeNode,
  BlockNode,
  ExtendsNode,
  ForNode,
  IfNode,
  StaticNode,
  UrlNode,
  VariableNode,
  WithNode,
} from "./nodes.ts";
import { escapeHtml, isSafeString, markSafe, SafeString } from "./safety.ts";
import {
  applyFilters,
  evaluateCondition,
  resolveFilteredExpression,
  resolveValue,
} from "./expressions.ts";
import { getCachedAst, setCachedAst } from "./cache.ts";
import { reverse } from "../../urls/resolver.ts";
import type { URLPattern } from "../../urls/types.ts";
import { conf, isSettingsConfigured } from "../../conf.ts";
import { getStorage, isStorageInitialized } from "../../storage/setup.ts";
import { isTemplateDebug } from "../debug.ts";

export { escapeHtml, isSafeString, markSafe, SafeString };

// =============================================================================
// Context & Options
// =============================================================================

/** A plain-object context passed to template rendering */
export type TemplateContext = Record<string, unknown>;

/**
 * Interface for resolving template names to source strings.
 * Implemented differently on server (filesystem) and in SW (registry).
 */
export interface TemplateLoader {
  load(templateName: string): Promise<string>;
}

/**
 * Optional settings controlling template compilation and rendering.
 */
export interface RenderOptions {
  /**
   * Whether to use the compiled AST cache for this render.
   * Defaults to `!isTemplateDebug()`.
   */
  useCache?: boolean;
  /**
   * Whether HTML auto-escaping is enabled by default.
   * Defaults to `true`.
   */
  autoescape?: boolean;
}

// =============================================================================
// Compiled Template Loading (with AST Cache)
// =============================================================================

/**
 * Load and compile a template into its AST, using the compiled AST cache when
 * enabled (default: enabled when `DEBUG` is `false`).
 */
export async function compileTemplate(
  templateName: string,
  loader: TemplateLoader,
  useCache?: boolean,
): Promise<ASTNode[]> {
  const shouldCache = useCache ?? !isTemplateDebug();
  if (shouldCache) {
    const cached = getCachedAst(loader, templateName);
    if (cached) {
      return cached;
    }
  }

  const source = await loader.load(templateName);
  const nodes = parse(source);

  if (shouldCache) {
    setCachedAst(loader, templateName, nodes);
  }

  return nodes;
}

// =============================================================================
// Renderer
// =============================================================================

/**
 * Render a template by name using the provided loader and context.
 *
 * Variables (`{{ var }}`) are HTML-escaped by default unless marked safe via
 * {@link markSafe}, the `| safe` filter, or inside `{% autoescape off %}`.
 */
export async function render(
  templateName: string,
  context: TemplateContext,
  loader: TemplateLoader,
  options: RenderOptions = {},
): Promise<string> {
  const useCache = options.useCache ?? !isTemplateDebug();
  const autoescape = options.autoescape ?? true;
  const nodes = await compileTemplate(templateName, loader, useCache);
  // Shallow-copy top-level context so `{% url ... as x %}` / `{% static ... as x %}`
  // never mutate the caller's object.
  const rootCtx: TemplateContext = { ...context };
  return renderNodes(nodes, rootCtx, loader, new Map(), autoescape, useCache);
}

// ---------------------------------------------------------------------------
// Internal rendering
// ---------------------------------------------------------------------------

async function renderNodes(
  nodes: ASTNode[],
  ctx: TemplateContext,
  loader: TemplateLoader,
  blocks: Map<string, BlockNode>,
  autoescape: boolean,
  useCache: boolean,
): Promise<string> {
  // Check if the first real node is {% extends %}
  const firstSignificant = nodes.find(
    (n) =>
      n.type !== "text" || (n as { content: string }).content.trim() !== "",
  );

  if (firstSignificant?.type === "extends") {
    return renderExtends(
      firstSignificant as ExtendsNode,
      nodes,
      ctx,
      loader,
      blocks,
      autoescape,
      useCache,
    );
  }

  const parts: string[] = [];
  for (const node of nodes) {
    parts.push(
      await renderNode(node, ctx, loader, blocks, autoescape, useCache),
    );
  }
  return parts.join("");
}

async function renderNode(
  node: ASTNode,
  ctx: TemplateContext,
  loader: TemplateLoader,
  blocks: Map<string, BlockNode>,
  autoescape: boolean,
  useCache: boolean,
): Promise<string> {
  switch (node.type) {
    case "text":
      return node.content;

    case "comment":
    case "load":
      return "";

    case "variable":
      return renderVariable(node as VariableNode, ctx, autoescape);

    case "autoescape":
      return renderNodes(
        (node as AutoescapeNode).body,
        ctx,
        loader,
        blocks,
        (node as AutoescapeNode).enabled,
        useCache,
      );

    case "csrf_token":
      return renderCsrfToken(ctx);

    case "url":
      return renderUrl(node as UrlNode, ctx, autoescape);

    case "static":
      return await renderStatic(node as StaticNode, ctx, autoescape);

    case "with":
      return renderWith(
        node as WithNode,
        ctx,
        loader,
        blocks,
        autoescape,
        useCache,
      );

    case "block": {
      // If a child template overrode this block, use the override
      const override = blocks.get(node.name);
      const bodyToRender = override ? override.body : node.body;
      return renderNodes(
        bodyToRender,
        ctx,
        loader,
        blocks,
        autoescape,
        useCache,
      );
    }

    case "for":
      return renderFor(
        node as ForNode,
        ctx,
        loader,
        blocks,
        autoescape,
        useCache,
      );

    case "if":
      return renderIf(
        node as IfNode,
        ctx,
        loader,
        blocks,
        autoescape,
        useCache,
      );

    case "include": {
      const partialNodes = await compileTemplate(
        node.templateName,
        loader,
        useCache,
      );
      return renderNodes(
        partialNodes,
        ctx,
        loader,
        blocks,
        autoescape,
        useCache,
      );
    }

    case "extends":
      throw new TemplateParseError(
        "{% extends %} must be the first tag in a template",
      );

    default:
      return "";
  }
}

/**
 * Render a `{{ var }}` node with full DTL filter pipeline and default HTML
 * auto-escaping.
 */
function renderVariable(
  node: VariableNode,
  ctx: TemplateContext,
  autoescape: boolean,
): string {
  let value: unknown = resolveValue(node.path, ctx);

  // Run filters even when value is null/undefined (e.g. `| default:"N/A"`, `| default_if_none:"-"`)
  if (node.filters && node.filters.length > 0) {
    value = applyFilters(value, node.filters, ctx, autoescape);
  }

  if (value === null || value === undefined) return "";

  const isSafe = isSafeString(value);
  const output = String(value);

  if (autoescape && !isSafe) {
    return escapeHtml(output);
  }
  return output;
}

// ---------------------------------------------------------------------------
// {% csrf_token %}
// ---------------------------------------------------------------------------

function renderCsrfToken(ctx: TemplateContext): string {
  let token = ctx["csrf_token"] ?? ctx["csrfToken"];

  if (
    (typeof token !== "string" || token.length === 0) &&
    ctx["request"] &&
    typeof ctx["request"] === "object"
  ) {
    const reqToken = (ctx["request"] as Record<string, unknown>)["csrfToken"];
    if (typeof reqToken === "string" && reqToken.length > 0) {
      token = reqToken;
    }
  }

  if (typeof token === "string" && token.length > 0) {
    return `<input type="hidden" name="csrfmiddlewaretoken" value="${
      escapeHtml(token)
    }">`;
  }
  return "";
}

// ---------------------------------------------------------------------------
// {% url %}
// ---------------------------------------------------------------------------

function renderUrl(
  node: UrlNode,
  ctx: TemplateContext,
  autoescape: boolean,
): string {
  const routeName = resolveValue(node.routeName, ctx);
  if (typeof routeName !== "string" || routeName.length === 0) {
    throw new Error(`{% url %} route name resolved to empty value`);
  }

  const urlpatterns = Array.isArray(ctx["__urlpatterns"])
    ? (ctx["__urlpatterns"] as URLPattern[])
    : undefined;

  let resolvedUrl: string;
  if (node.args.length > 0 && node.kwargs.length === 0) {
    const positional = node.args.map((argExpr) => {
      const val = resolveFilteredExpression(argExpr, ctx, false);
      return typeof val === "number" ? val : String(val ?? "");
    });
    resolvedUrl = reverse(routeName, positional, urlpatterns);
  } else {
    const params: Record<string, string | number> = {};
    for (const { key, value } of node.kwargs) {
      const val = resolveFilteredExpression(value, ctx, false);
      params[key] = typeof val === "number" ? val : String(val ?? "");
    }
    resolvedUrl = reverse(routeName, params, urlpatterns);
  }

  if (node.asVar) {
    ctx[node.asVar] = resolvedUrl;
    return "";
  }

  return autoescape ? escapeHtml(resolvedUrl) : resolvedUrl;
}

// ---------------------------------------------------------------------------
// {% static %}
// ---------------------------------------------------------------------------

async function resolveStaticUrl(assetPath: string): Promise<string> {
  const cleanPath = assetPath.replace(/^\/+/, "");

  // 1. Prefer Django 4.2+ STORAGES.staticfiles if configured
  if (isStorageInitialized("staticfiles")) {
    return await getStorage("staticfiles").url(cleanPath);
  }

  // 2. Fall back to settings.STATIC_URL (default "/static/")
  let staticUrl = "/static/";
  if (isSettingsConfigured()) {
    const configured = conf.STATIC_URL;
    if (typeof configured === "string" && configured.length > 0) {
      staticUrl = configured;
    }
  }

  const normalizedPrefix = staticUrl.endsWith("/")
    ? staticUrl
    : `${staticUrl}/`;
  return `${normalizedPrefix}${cleanPath}`;
}

async function renderStatic(
  node: StaticNode,
  ctx: TemplateContext,
  autoescape: boolean,
): Promise<string> {
  const resolvedPath = resolveValue(node.path, ctx);
  const pathStr = resolvedPath === null || resolvedPath === undefined
    ? ""
    : String(resolvedPath);

  const url = await resolveStaticUrl(pathStr);

  if (node.asVar) {
    ctx[node.asVar] = url;
    return "";
  }

  return autoescape ? escapeHtml(url) : url;
}

// ---------------------------------------------------------------------------
// {% with %}
// ---------------------------------------------------------------------------

async function renderWith(
  node: WithNode,
  ctx: TemplateContext,
  loader: TemplateLoader,
  blocks: Map<string, BlockNode>,
  autoescape: boolean,
  useCache: boolean,
): Promise<string> {
  const scopedCtx: TemplateContext = { ...ctx };
  for (const { name, expression } of node.assignments) {
    scopedCtx[name] = resolveFilteredExpression(expression, ctx, autoescape);
  }
  return renderNodes(
    node.body,
    scopedCtx,
    loader,
    blocks,
    autoescape,
    useCache,
  );
}

// ---------------------------------------------------------------------------
// {% extends %}
// ---------------------------------------------------------------------------

async function renderExtends(
  extendsNode: ExtendsNode,
  childNodes: ASTNode[],
  ctx: TemplateContext,
  loader: TemplateLoader,
  inheritedBlocks: Map<string, BlockNode>,
  autoescape: boolean,
  useCache: boolean,
): Promise<string> {
  // Collect block definitions from the child template.
  // Blocks defined in the child override blocks with the same name in parent.
  const childBlocks = new Map<string, BlockNode>(inheritedBlocks);
  for (const node of childNodes) {
    if (node.type === "block") {
      // Child block overrides parent — but only if not already set by a
      // grandchild (deeper inheritance keeps the deepest override).
      if (!childBlocks.has(node.name)) {
        childBlocks.set(node.name, node);
      }
    }
  }

  // Load and compile (with cache) the parent template
  const parentNodes = await compileTemplate(
    extendsNode.templateName,
    loader,
    useCache,
  );

  // Render the parent with the child's block overrides
  return renderNodes(
    parentNodes,
    ctx,
    loader,
    childBlocks,
    autoescape,
    useCache,
  );
}

// ---------------------------------------------------------------------------
// {% for %}
// ---------------------------------------------------------------------------

async function renderFor(
  node: ForNode,
  ctx: TemplateContext,
  loader: TemplateLoader,
  blocks: Map<string, BlockNode>,
  autoescape: boolean,
  useCache: boolean,
): Promise<string> {
  const rawIterable = resolveFilteredExpression(node.iterable, ctx, false);
  let items: unknown[];
  if (Array.isArray(rawIterable)) {
    items = rawIterable;
  } else if (
    rawIterable !== null &&
    typeof rawIterable === "object" &&
    Symbol.iterator in rawIterable
  ) {
    items = Array.from(rawIterable as Iterable<unknown>);
  } else {
    items = [];
  }

  if (items.length === 0) {
    // Render {% empty %} body if present
    if (node.emptyBody.length > 0) {
      return renderNodes(
        node.emptyBody,
        ctx,
        loader,
        blocks,
        autoescape,
        useCache,
      );
    }
    return "";
  }

  const parts: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const loopCtx: TemplateContext = {
      ...ctx,
      [node.variable]: items[i],
      forloop: {
        counter: i + 1,
        counter0: i,
        revcounter: items.length - i,
        revcounter0: items.length - i - 1,
        first: i === 0,
        last: i === items.length - 1,
        parentloop: ctx["forloop"],
      },
    };
    parts.push(
      await renderNodes(
        node.body,
        loopCtx,
        loader,
        blocks,
        autoescape,
        useCache,
      ),
    );
  }
  return parts.join("");
}

// ---------------------------------------------------------------------------
// {% if %}
// ---------------------------------------------------------------------------

async function renderIf(
  node: IfNode,
  ctx: TemplateContext,
  loader: TemplateLoader,
  blocks: Map<string, BlockNode>,
  autoescape: boolean,
  useCache: boolean,
): Promise<string> {
  for (const branch of node.branches) {
    // `else` branch has condition === null
    if (branch.condition === null || evaluateCondition(branch.condition, ctx)) {
      return renderNodes(
        branch.body,
        ctx,
        loader,
        blocks,
        autoescape,
        useCache,
      );
    }
  }
  return "";
}
