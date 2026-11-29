/**
 * Alexi Template Engine - Public API
 *
 * Re-exports all public symbols from the template engine sub-modules.
 */

export { tokenize } from "./lexer.ts";
export type { Token, TokenType } from "./lexer.ts";

export type {
  ASTNode,
  AutoescapeNode,
  BlockNode,
  CommentNode,
  CsrfTokenNode,
  ExtendsNode,
  ForNode,
  IfNode,
  IncludeNode,
  LoadNode,
  StaticNode,
  TextNode,
  UrlNode,
  VariableNode,
  WithNode,
} from "./nodes.ts";

export { parse, TemplateParseError } from "./parser.ts";

export {
  builtinFilters,
  getFilter,
  registerFilter,
  splitFilterExpression,
  unregisterFilter,
} from "./filters.ts";
export type {
  FilterExecutionContext,
  ParsedFilterCall,
  TemplateFilterFn,
} from "./filters.ts";

export { evaluateCondition, isTruthy } from "./expressions.ts";

export {
  clearAstCache,
  getCachedAst,
  invalidateAstCache,
  setCachedAst,
} from "./cache.ts";

export {
  compileTemplate,
  escapeHtml,
  isSafeString,
  markSafe,
  render,
  SafeString,
} from "./renderer.ts";
export type {
  RenderOptions,
  TemplateContext,
  TemplateLoader,
} from "./renderer.ts";

export {
  ChainTemplateLoader,
  FilesystemTemplateLoader,
  globalChainLoader,
  globalFilesystemLoader,
  MemoryTemplateLoader,
  registerTemplateDir,
  TemplateNotFoundError,
  templateRegistry,
} from "./registry.ts";
