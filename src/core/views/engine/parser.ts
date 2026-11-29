/**
 * Alexi Template Engine - Parser
 *
 * Converts a flat token stream (from the lexer) into an AST.
 *
 * No Deno-specific APIs — compatible with Service Workers and browsers.
 */

import { tokenize } from "./lexer.ts";
import type { Token } from "./lexer.ts";
import { splitFilterExpression } from "./filters.ts";
import type {
  ASTNode,
  AutoescapeNode,
  BlockNode,
  ExtendsNode,
  ForNode,
  IfNode,
  IncludeNode,
  LoadNode,
  StaticNode,
  UrlNode,
  VariableNode,
  WithNode,
} from "./nodes.ts";

// =============================================================================
// Parse Error
// =============================================================================

export class TemplateParseError extends Error {
  constructor(message: string) {
    super(`TemplateParseError: ${message}`);
    this.name = "TemplateParseError";
  }
}

// =============================================================================
// Parser
// =============================================================================

/**
 * Parse a template source string into an AST node list.
 */
export function parse(source: string): ASTNode[] {
  const tokens = tokenize(source);
  const iter = new TokenIterator(tokens);
  return parseBody(iter, null);
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

class TokenIterator {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  next(): Token | undefined {
    return this.tokens[this.pos++];
  }

  hasMore(): boolean {
    return this.pos < this.tokens.length;
  }
}

/**
 * Parse tokens into AST nodes until one of the `stopTags` is encountered
 * (e.g. `endblock`, `endfor`, `endif`, `endwith`, `else`, `elif`, `empty`).
 *
 * @param iter    - Token stream
 * @param stopAt  - Set of block tag names that terminate this body, or null
 * @returns Parsed nodes (the stop tag token is NOT consumed)
 */
function parseBody(
  iter: TokenIterator,
  stopAt: Set<string> | null,
): ASTNode[] {
  const nodes: ASTNode[] = [];

  while (iter.hasMore()) {
    const tok = iter.peek()!;

    if (tok.type === "text") {
      iter.next();
      nodes.push({ type: "text", content: tok.value });
      continue;
    }

    if (tok.type === "comment") {
      iter.next();
      nodes.push({ type: "comment" });
      continue;
    }

    if (tok.type === "variable") {
      iter.next();
      nodes.push(parseVariable(tok.value));
      continue;
    }

    // block_start
    if (tok.type === "block_start") {
      const tagName = firstWord(tok.value);

      // Check if this is a stop tag
      if (stopAt && stopAt.has(tagName)) {
        // Leave the token in the stream for the caller to consume
        return nodes;
      }

      iter.next(); // consume the tag

      switch (tagName) {
        case "extends":
          nodes.push(parseExtends(tok.value));
          break;
        case "block":
          nodes.push(parseBlock(tok.value, iter));
          break;
        case "for":
          nodes.push(parseFor(tok.value, iter));
          break;
        case "if":
          nodes.push(parseIf(tok.value, iter));
          break;
        case "include":
          nodes.push(parseInclude(tok.value));
          break;
        case "autoescape":
          nodes.push(parseAutoescape(tok.value, iter));
          break;
        case "csrf_token":
          nodes.push({ type: "csrf_token" });
          break;
        case "url":
          nodes.push(parseUrl(tok.value));
          break;
        case "static":
          nodes.push(parseStatic(tok.value));
          break;
        case "with":
          nodes.push(parseWith(tok.value, iter));
          break;
        case "load":
          nodes.push(parseLoad(tok.value));
          break;
        case "endblock":
        case "endfor":
        case "endif":
        case "endautoescape":
        case "endwith":
          throw new TemplateParseError(
            `Unexpected tag "${tagName}" with no matching opening tag`,
          );
        default:
          // Unknown tags → emit as-is so they don't silently disappear
          nodes.push({ type: "text", content: tok.raw });
      }
      continue;
    }

    // Should never reach here
    iter.next();
  }

  return nodes;
}

// ---------------------------------------------------------------------------
// Tag argument tokenizer (quote-aware)
// ---------------------------------------------------------------------------

/**
 * Split tag arguments on whitespace while keeping quoted strings (and
 * `key="quoted val"` pairs) intact.
 */
function splitTagArgs(rest: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: string | null = null;

  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (quote !== null) {
      current += ch;
      if (ch === "\\" && i + 1 < rest.length) {
        current += rest[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }

  if (current.length > 0) {
    args.push(current);
  }

  return args;
}

// ---------------------------------------------------------------------------
// Tag parsers
// ---------------------------------------------------------------------------

function parseExtends(tagContent: string): ExtendsNode {
  // {% extends "base.html" %} or {% extends 'base.html' %}
  const m = tagContent.match(/^extends\s+["'](.+?)["']$/);
  if (!m) {
    throw new TemplateParseError(
      `Invalid extends tag: {% ${tagContent} %}`,
    );
  }
  return { type: "extends", templateName: m[1] };
}

function parseBlock(tagContent: string, iter: TokenIterator): BlockNode {
  // {% block name %}
  const m = tagContent.match(/^block\s+(\w+)$/);
  if (!m) {
    throw new TemplateParseError(`Invalid block tag: {% ${tagContent} %}`);
  }
  const name = m[1];
  const body = parseBody(iter, new Set(["endblock"]));
  consumeTag(iter, "endblock");
  return { type: "block", name, body };
}

function parseFor(tagContent: string, iter: TokenIterator): ForNode {
  // {% for item in items %} or {% for item in items|dictsort:"name" %}
  const m = tagContent.match(/^for\s+(\w+)\s+in\s+(.+)$/);
  if (!m) {
    throw new TemplateParseError(`Invalid for tag: {% ${tagContent} %}`);
  }
  const variable = m[1];
  const iterable = m[2].trim();

  const body = parseBody(iter, new Set(["endfor", "empty"]));

  // Check for optional {% empty %}
  let emptyBody: ASTNode[] = [];
  const next = iter.peek();
  if (
    next && next.type === "block_start" && firstWord(next.value) === "empty"
  ) {
    iter.next(); // consume {% empty %}
    emptyBody = parseBody(iter, new Set(["endfor"]));
  }

  consumeTag(iter, "endfor");
  return { type: "for", variable, iterable, body, emptyBody };
}

function parseIf(tagContent: string, iter: TokenIterator): IfNode {
  // {% if condition %}
  const condition = tagContent.replace(/^if\s+/, "").trim();
  if (!condition) {
    throw new TemplateParseError(`Empty if condition: {% ${tagContent} %}`);
  }

  const branches: IfNode["branches"] = [];

  let currentCondition: string | null = condition;
  let currentBody = parseBody(
    iter,
    new Set(["elif", "else", "endif"]),
  );
  branches.push({ condition: currentCondition, body: currentBody });

  while (iter.hasMore()) {
    const tok = iter.peek()!;
    if (tok.type !== "block_start") break;
    const tag = firstWord(tok.value);
    if (tag === "endif") {
      iter.next(); // consume {% endif %}
      break;
    }
    if (tag === "elif") {
      iter.next();
      currentCondition = tok.value.replace(/^elif\s+/, "").trim();
      currentBody = parseBody(iter, new Set(["elif", "else", "endif"]));
      branches.push({ condition: currentCondition, body: currentBody });
    } else if (tag === "else") {
      iter.next();
      currentBody = parseBody(iter, new Set(["endif"]));
      branches.push({ condition: null, body: currentBody });
    } else {
      break;
    }
  }

  return { type: "if", branches };
}

function parseVariable(rawExpr: string): VariableNode {
  const { expression, filters } = splitFilterExpression(rawExpr);
  if (filters.length > 0) {
    return { type: "variable", path: expression, filters };
  }
  return { type: "variable", path: expression };
}

function parseAutoescape(
  tagContent: string,
  iter: TokenIterator,
): AutoescapeNode {
  const m = tagContent.match(/^autoescape\s+(on|off)$/);
  if (!m) {
    throw new TemplateParseError(
      `Invalid autoescape tag (expected "on" or "off"): {% ${tagContent} %}`,
    );
  }
  const enabled = m[1] === "on";
  const body = parseBody(iter, new Set(["endautoescape"]));
  consumeTag(iter, "endautoescape");
  return { type: "autoescape", enabled, body };
}

function parseInclude(tagContent: string): IncludeNode {
  // {% include "partial.html" %} or {% include 'partial.html' %}
  const m = tagContent.match(/^include\s+["'](.+?)["']$/);
  if (!m) {
    throw new TemplateParseError(`Invalid include tag: {% ${tagContent} %}`);
  }
  return { type: "include", templateName: m[1] };
}

function parseUrl(tagContent: string): UrlNode {
  // {% url "name" [arg ...] [key=val ...] [as varname] %}
  const rest = tagContent.replace(/^url\b/, "").trim();
  const parts = splitTagArgs(rest);
  if (parts.length === 0) {
    throw new TemplateParseError(
      `Invalid url tag (missing route name): {% ${tagContent} %}`,
    );
  }

  let asVar: string | undefined;
  if (parts.length >= 3 && parts[parts.length - 2] === "as") {
    asVar = parts[parts.length - 1];
    parts.splice(parts.length - 2, 2);
  }

  const routeName = parts[0];
  const args: string[] = [];
  const kwargs: Array<{ key: string; value: string }> = [];

  for (let i = 1; i < parts.length; i++) {
    const token = parts[i];
    const eqMatch = token.match(/^([a-zA-Z_][a-zA-Z0-9_]*)=(.+)$/);
    if (eqMatch) {
      kwargs.push({ key: eqMatch[1], value: eqMatch[2] });
    } else {
      args.push(token);
    }
  }

  return asVar
    ? { type: "url", routeName, args, kwargs, asVar }
    : { type: "url", routeName, args, kwargs };
}

function parseStatic(tagContent: string): StaticNode {
  // {% static "css/app.css" [as varname] %}
  const rest = tagContent.replace(/^static\b/, "").trim();
  const parts = splitTagArgs(rest);
  if (parts.length === 0) {
    throw new TemplateParseError(
      `Invalid static tag (missing path): {% ${tagContent} %}`,
    );
  }

  let asVar: string | undefined;
  if (parts.length === 3 && parts[1] === "as") {
    asVar = parts[2];
  } else if (parts.length !== 1) {
    throw new TemplateParseError(`Invalid static tag: {% ${tagContent} %}`);
  }

  return asVar
    ? { type: "static", path: parts[0], asVar }
    : { type: "static", path: parts[0] };
}

function parseWith(tagContent: string, iter: TokenIterator): WithNode {
  // {% with a=expr1 b=expr2 %}...{% endwith %}
  // or legacy {% with expr as a %}...{% endwith %}
  const rest = tagContent.replace(/^with\b/, "").trim();
  if (!rest) {
    throw new TemplateParseError(
      `Invalid with tag (missing assignments): {% ${tagContent} %}`,
    );
  }

  const assignments: Array<{ name: string; expression: string }> = [];

  // Check legacy syntax: `expr as varname` (when no top-level `key=val`)
  const legacyMatch = rest.match(/^(.+?)\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*)$/);
  const tokens = splitTagArgs(rest);
  const allKwargs = tokens.length > 0 &&
    tokens.every((t) => /^[a-zA-Z_][a-zA-Z0-9_]*=.+$/.test(t));

  if (allKwargs) {
    for (const token of tokens) {
      const eqIdx = token.indexOf("=");
      assignments.push({
        name: token.slice(0, eqIdx),
        expression: token.slice(eqIdx + 1),
      });
    }
  } else if (legacyMatch) {
    assignments.push({
      name: legacyMatch[2],
      expression: legacyMatch[1].trim(),
    });
  } else {
    // Support spaces around pipes inside key=val expressions, e.g. `x=name | upper`
    const parsed = parseSpacedWithAssignments(rest);
    if (parsed.length === 0) {
      throw new TemplateParseError(`Invalid with tag: {% ${tagContent} %}`);
    }
    assignments.push(...parsed);
  }

  const body = parseBody(iter, new Set(["endwith"]));
  consumeTag(iter, "endwith");
  return { type: "with", assignments, body };
}

/**
 * Parse `{% with a=x | upper b=y | default:"hi" %}` where expressions may
 * contain spaces around `|` or `:`.
 */
function parseSpacedWithAssignments(
  rest: string,
): Array<{ name: string; expression: string }> {
  const assignments: Array<{ name: string; expression: string }> = [];
  // Find all `identifier=` boundaries outside quotes
  const matches: Array<{ name: string; start: number; exprStart: number }> = [];
  let quote: string | null = null;
  let i = 0;

  while (i < rest.length) {
    const ch = rest[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < rest.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    // At start or after whitespace, check for `ident=`
    if (i === 0 || /\s/.test(rest[i - 1])) {
      const m = rest.slice(i).match(/^([a-zA-Z_][a-zA-Z0-9_]*)=/);
      if (m) {
        matches.push({
          name: m[1],
          start: i,
          exprStart: i + m[0].length,
        });
        i += m[0].length;
        continue;
      }
    }
    i++;
  }

  for (let k = 0; k < matches.length; k++) {
    const cur = matches[k];
    const end = k + 1 < matches.length ? matches[k + 1].start : rest.length;
    const expression = rest.slice(cur.exprStart, end).trim();
    if (!expression) return [];
    assignments.push({ name: cur.name, expression });
  }

  return assignments;
}

function parseLoad(tagContent: string): LoadNode {
  const rest = tagContent.replace(/^load\b/, "").trim();
  const libraries = rest ? rest.split(/\s+/).filter(Boolean) : [];
  return { type: "load", libraries };
}

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

function firstWord(s: string): string {
  return s.trimStart().split(/\s+/)[0] ?? "";
}

function consumeTag(iter: TokenIterator, expectedTag: string): void {
  const tok = iter.next();
  if (
    !tok || tok.type !== "block_start" || firstWord(tok.value) !== expectedTag
  ) {
    throw new TemplateParseError(
      `Expected {%% ${expectedTag} %%} but got ${
        tok?.raw ?? "end of template"
      }`,
    );
  }
}
