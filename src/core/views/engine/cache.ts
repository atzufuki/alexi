/**
 * Alexi Template Engine - Compiled AST Cache
 *
 * Caches parsed template ASTs per `(TemplateLoader, templateName)` using a
 * `WeakMap` so short-lived loaders are garbage-collected automatically while
 * long-lived loaders avoid repeated disk reads and re-parsing.
 *
 * No Deno-specific APIs — compatible with Service Workers and browsers.
 *
 * @module @alexi/core/views/engine/cache
 */

import type { ASTNode } from "./nodes.ts";

/**
 * Minimal loader shape required by the AST cache.
 */
export interface AstCacheLoader {
  load(templateName: string): Promise<string>;
}

/**
 * WeakMap keyed by loader instance -> Map<templateName, compiled AST>.
 * Reassigned on `clearAstCache()` for O(1) global invalidation without leaks.
 */
let _astCache = new WeakMap<AstCacheLoader, Map<string, ASTNode[]>>();

/**
 * Look up a cached AST for `(loader, templateName)`.
 */
export function getCachedAst(
  loader: AstCacheLoader,
  templateName: string,
): ASTNode[] | undefined {
  return _astCache.get(loader)?.get(templateName);
}

/**
 * Store a compiled AST for `(loader, templateName)`.
 */
export function setCachedAst(
  loader: AstCacheLoader,
  templateName: string,
  nodes: ASTNode[],
): void {
  let loaderMap = _astCache.get(loader);
  if (!loaderMap) {
    loaderMap = new Map<string, ASTNode[]>();
    _astCache.set(loader, loaderMap);
  }
  loaderMap.set(templateName, nodes);
}

/**
 * Invalidate cached AST(s) for a specific loader (optionally a single template
 * name). If `templateName` is omitted, clears all cached templates for `loader`.
 */
export function invalidateAstCache(
  loader: AstCacheLoader,
  templateName?: string,
): void {
  const loaderMap = _astCache.get(loader);
  if (!loaderMap) return;
  if (templateName !== undefined) {
    loaderMap.delete(templateName);
  } else {
    loaderMap.clear();
  }
}

/**
 * Clear all compiled template ASTs across all loaders.
 */
export function clearAstCache(): void {
  _astCache = new WeakMap<AstCacheLoader, Map<string, ASTNode[]>>();
}
