/**
 * Alexi's template engine and Django-style view layer.
 *
 * `@alexi/core/views` combines two related pieces of functionality: a
 * Django-aligned HTML template engine (DTL filters, tags, inheritance,
 * auto-escaping, compiled AST caching, and `TEMPLATES.OPTIONS.contextProcessors`)
 * and class-based views (`TemplateView`, `ListView`, `DetailView`,
 * `RedirectView`, `FormView`, `CreateView`, `UpdateView`, `DeleteView`).
 *
 * @module @alexi/core/views
 */

// ============================================================================
// App Configuration
// ============================================================================

export { ViewsConfig } from "./app.ts";

// ============================================================================
// Template Engine
// ============================================================================

export {
  // Filters & expressions
  builtinFilters,
  // Loaders / Registry
  ChainTemplateLoader,
  // AST Cache
  clearAstCache,
  compileTemplate,
  // HTML escaping / SafeString
  escapeHtml,
  evaluateCondition,
  FilesystemTemplateLoader,
  getCachedAst,
  getFilter,
  globalChainLoader,
  globalFilesystemLoader,
  invalidateAstCache,
  isSafeString,
  isTruthy,
  markSafe,
  MemoryTemplateLoader,
  parse,
  registerFilter,
  // Registration helper
  registerTemplateDir,
  // Renderer
  render,
  SafeString,
  setCachedAst,
  splitFilterExpression,
  // Errors
  TemplateNotFoundError,
  TemplateParseError,
  templateRegistry,
  tokenize,
  unregisterFilter,
} from "./engine/mod.ts";

export { isTemplateDebug, setTemplateDebug } from "./debug.ts";

export type {
  ASTNode,
  AutoescapeNode,
  BlockNode,
  CommentNode,
  CsrfTokenNode,
  ExtendsNode,
  FilterExecutionContext,
  ForNode,
  IfNode,
  IncludeNode,
  LoadNode,
  ParsedFilterCall,
  RenderOptions,
  StaticNode,
  TemplateContext,
  TemplateFilterFn,
  TemplateLoader,
  TextNode,
  Token,
  TokenType,
  UrlNode,
  VariableNode,
  WithNode,
} from "./engine/mod.ts";

// ============================================================================
// Context Processors
// ============================================================================

export {
  applyContextProcessors,
  authContextProcessor,
  clearContextProcessors,
  csrfContextProcessor,
  debugContextProcessor,
  getContextProcessors,
  getTemplateAutoescape,
  mediaContextProcessor,
  messagesContextProcessor,
  registerContextProcessor,
  requestContextProcessor,
  setContextProcessors,
  staticContextProcessor,
} from "./context_processors.ts";

export type { ContextProcessor } from "./context_processors.ts";

// ============================================================================
// Template Views
// ============================================================================

export {
  clearTemplateCache,
  invalidateTemplate,
  templateView,
} from "./template.ts";

export type { ContextFunction, TemplateViewOptions } from "./template.ts";

// ============================================================================
// Class-Based Views
// ============================================================================

export {
  ContextMixin,
  CreateView,
  DeleteView,
  DetailView,
  FormMixin,
  FormView,
  ListView,
  ModelFormMixin,
  MultipleObjectMixin,
  RedirectView,
  SingleObjectMixin,
  TemplateResponseMixin,
  TemplateView,
  UpdateView,
  View,
  WebSocketView,
} from "./views/mod.ts";

export type {
  FormClass,
  ModelFormClass,
  Page,
  PaginatorInfo,
  ViewFunction,
  WebSocketContext,
  WebSocketUpgradeOptions,
  WebSocketUpgradeResult,
} from "./views/mod.ts";

// Re-export Http404 convenience
export { Http404 } from "../exceptions/mod.ts";
