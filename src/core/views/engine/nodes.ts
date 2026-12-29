/**
 * Alexi Template Engine - AST Node Types
 *
 * Abstract Syntax Tree nodes produced by the parser and consumed
 * by the renderer.
 *
 * No Deno-specific APIs — compatible with Service Workers and browsers.
 */

import type { ParsedFilterCall } from "./filters.ts";

// =============================================================================
// AST Nodes
// =============================================================================

export type ASTNode =
  | TextNode
  | VariableNode
  | BlockNode
  | ForNode
  | IfNode
  | ExtendsNode
  | IncludeNode
  | CommentNode
  | AutoescapeNode
  | CsrfTokenNode
  | UrlNode
  | StaticNode
  | WithNode
  | LoadNode;

/** Raw text / HTML output */
export interface TextNode {
  type: "text";
  content: string;
}

/** `{{ expression }}` — dot-notation path or literal with optional filters */
export interface VariableNode {
  type: "variable";
  /** Base expression (e.g. `"user.profile.name"` or `'"hello"'`) */
  path: string;
  /** Optional filter chain (e.g. `[{ name: "default", arg: '"N/A"' }, { name: "upper" }]`) */
  filters?: ParsedFilterCall[];
}

/** `{% block name %}...{% endblock %}` */
export interface BlockNode {
  type: "block";
  name: string;
  body: ASTNode[];
}

/** `{% for item in items %}...{% endfor %}` */
export interface ForNode {
  type: "for";
  /** Loop variable name */
  variable: string;
  /** Context path (optionally filtered) for iterable */
  iterable: string;
  body: ASTNode[];
  /** Optional `{% empty %}` body */
  emptyBody: ASTNode[];
}

/** `{% if cond %}...{% elif cond %}...{% else %}...{% endif %}` */
export interface IfNode {
  type: "if";
  branches: Array<{
    /** null means the `else` branch */
    condition: string | null;
    body: ASTNode[];
  }>;
}

/** `{% extends "base.html" %}` — must be first node in template */
export interface ExtendsNode {
  type: "extends";
  templateName: string;
}

/** `{% include "partial.html" %}` */
export interface IncludeNode {
  type: "include";
  templateName: string;
}

/** `{# comment #}` — no output */
export interface CommentNode {
  type: "comment";
}

/** `{% autoescape on|off %}...{% endautoescape %}` */
export interface AutoescapeNode {
  type: "autoescape";
  enabled: boolean;
  body: ASTNode[];
}

/** `{% csrf_token %}` — renders a hidden CSRF input field */
export interface CsrfTokenNode {
  type: "csrf_token";
}

/**
 * `{% url "route_name" arg1 key=val [as varname] %}` — resolves a named URL
 * via `@alexi/core/urls` `reverse()`.
 */
export interface UrlNode {
  type: "url";
  /** Raw route name expression (quoted literal or context variable). */
  routeName: string;
  /** Positional argument expressions (evaluated at render time). */
  args: string[];
  /** Keyword argument expressions (`key=expr`, evaluated at render time). */
  kwargs: Array<{ key: string; value: string }>;
  /** Optional `as <varName>` context binding (suppresses output). */
  asVar?: string;
}

/**
 * `{% static "path/to/asset.css" [as varname] %}` — resolves a static asset URL
 * via `STORAGES.staticfiles` or `STATIC_URL`.
 */
export interface StaticNode {
  type: "static";
  /** Raw path expression (quoted literal or context variable). */
  path: string;
  /** Optional `as <varName>` context binding (suppresses output). */
  asVar?: string;
}

/**
 * `{% with a=expr1 b=expr2 %}...{% endwith %}` (or legacy `{% with expr as a %}`)
 * — binds scoped variables for the body block.
 */
export interface WithNode {
  type: "with";
  /** Scoped variable assignments evaluated before rendering `body`. */
  assignments: Array<{ name: string; expression: string }>;
  body: ASTNode[];
}

/**
 * `{% load static %}` — Django template library load tag (no-op for built-in tags).
 */
export interface LoadNode {
  type: "load";
  libraries: string[];
}
