/**
 * Alexi Views - Template Context Processors
 *
 * Implements Django-style `TEMPLATES[0].OPTIONS.contextProcessors` support
 * along with standard built-in context processors (`request`, `debug`, `csrf`,
 * `auth`, `static`, `media`).
 *
 * Pure TypeScript — works in Deno, Deno Deploy, and Service Workers.
 *
 * @module @alexi/core/views/context_processors
 */

import type { ContextProcessor } from "../apps/mod.ts";
import { conf, isSettingsConfigured } from "../conf.ts";
import { getRequestContext } from "../context.ts";
import { getCsrfToken } from "../middleware/csrf.ts";
import { isTemplateDebug } from "./debug.ts";
import type { TemplateContext } from "./engine/mod.ts";

export type { ContextProcessor };

// =============================================================================
// Global Context Processor Registry
// =============================================================================

let _registeredProcessors: ContextProcessor[] = [];

/**
 * Register a global context processor function.
 */
export function registerContextProcessor(processor: ContextProcessor): void {
  if (!_registeredProcessors.includes(processor)) {
    _registeredProcessors.push(processor);
  }
}

/**
 * Replace the global list of explicitly registered context processors.
 */
export function setContextProcessors(processors: ContextProcessor[]): void {
  _registeredProcessors = [...processors];
}

/**
 * Clear all explicitly registered context processors (useful in tests).
 */
export function clearContextProcessors(): void {
  _registeredProcessors = [];
}

/**
 * Return the active list of context processors:
 * 1. Processors configured via `settings.TEMPLATES[0].OPTIONS.contextProcessors`
 * 2. Any processors registered programmatically via {@link registerContextProcessor}
 *
 * Duplicates (by function reference) are deduplicated while preserving order.
 */
export function getContextProcessors(): ContextProcessor[] {
  const result: ContextProcessor[] = [];

  if (isSettingsConfigured()) {
    const templates = conf.TEMPLATES;
    if (Array.isArray(templates)) {
      for (const tplConfig of templates) {
        const configured = tplConfig?.OPTIONS?.contextProcessors;
        if (Array.isArray(configured)) {
          for (const proc of configured) {
            if (typeof proc === "function" && !result.includes(proc)) {
              result.push(proc);
            }
          }
        }
      }
    }
  }

  for (const proc of _registeredProcessors) {
    if (!result.includes(proc)) {
      result.push(proc);
    }
  }

  return result;
}

/**
 * Execute all active context processors (plus any `extraProcessors`) against
 * `request` and merge the resulting dictionaries underneath `viewContext`.
 *
 * View-supplied context keys take precedence over context processor keys
 * (matching Django's `RequestContext` layering).
 */
export async function applyContextProcessors(
  request: Request | undefined,
  viewContext: TemplateContext,
  extraProcessors?: ContextProcessor[],
): Promise<TemplateContext> {
  if (!request) {
    return { ...viewContext };
  }

  const processors = getContextProcessors();
  if (extraProcessors && extraProcessors.length > 0) {
    for (const proc of extraProcessors) {
      if (!processors.includes(proc)) {
        processors.push(proc);
      }
    }
  }

  if (processors.length === 0) {
    return { ...viewContext };
  }

  const merged: TemplateContext = {};
  for (const processor of processors) {
    const data = await processor(request);
    if (data && typeof data === "object") {
      Object.assign(merged, data);
    }
  }

  return { ...merged, ...viewContext };
}

/**
 * Resolve the configured `TEMPLATES[0].OPTIONS.autoescape` setting (defaults to `true`).
 */
export function getTemplateAutoescape(): boolean {
  if (isSettingsConfigured()) {
    const opt = conf.TEMPLATES?.[0]?.OPTIONS?.autoescape;
    if (typeof opt === "boolean") {
      return opt;
    }
  }
  return true;
}

// =============================================================================
// Built-in Django-Style Context Processors
// =============================================================================

/**
 * Adds `{ request }` to the template context.
 * Mirrors `django.template.context_processors.request`.
 */
export function requestContextProcessor(
  request: Request,
): Record<string, unknown> {
  return { request };
}

/**
 * Adds `{ debug }` to the template context based on active debug configuration.
 * Mirrors `django.template.context_processors.debug`.
 */
export function debugContextProcessor(
  _request: Request,
): Record<string, unknown> {
  return { debug: isTemplateDebug() };
}

/**
 * Adds `{ csrf_token }` to the template context from the request's CSRF cookie
 * or newly generated token.
 * Mirrors `django.template.context_processors.csrf`.
 */
export function csrfContextProcessor(
  request: Request,
): Record<string, unknown> {
  return { csrf_token: getCsrfToken(request) };
}

/**
 * Adds `{ user }` to the template context from the unified `RequestContext`
 * (`userInstance` when available, otherwise `user` payload, otherwise `null`).
 * Mirrors `django.contrib.auth.context_processors.auth`.
 */
export function authContextProcessor(
  request: Request,
): Record<string, unknown> {
  const reqCtx = getRequestContext(request);
  return { user: reqCtx.userInstance ?? reqCtx.user ?? null };
}

/**
 * Adds `{ STATIC_URL }` to the template context.
 * Mirrors `django.template.context_processors.static`.
 */
export function staticContextProcessor(
  _request: Request,
): Record<string, unknown> {
  const staticUrl = isSettingsConfigured() && conf.STATIC_URL
    ? conf.STATIC_URL
    : "/static/";
  return { STATIC_URL: staticUrl };
}

/**
 * Adds `{ MEDIA_URL }` to the template context.
 * Mirrors `django.template.context_processors.media`.
 */
export function mediaContextProcessor(
  _request: Request,
): Record<string, unknown> {
  const mediaUrl = isSettingsConfigured() && conf.MEDIA_URL
    ? conf.MEDIA_URL
    : "/media/";
  return { MEDIA_URL: mediaUrl };
}

export { messagesContextProcessor } from "../messages/context_processor.ts";
