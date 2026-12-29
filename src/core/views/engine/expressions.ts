/**
 * Alexi Template Engine - Expression & Condition Evaluator
 *
 * Provides:
 * - Context path & literal resolution (with zero-arg method invocation and
 *   filter chain evaluation)
 * - Django-style truthiness
 * - Recursive-descent boolean expression evaluator for `{% if %}` / `{% elif %}`
 *   supporting `or`, `and`, `not`, `in`, `not in`, `is`, `is not`,
 *   `==`, `!=`, `<`, `<=`, `>`, `>=`, parentheses, and filter chains.
 *
 * No Deno-specific APIs — compatible with Service Workers and browsers.
 *
 * @module @alexi/core/views/engine/expressions
 */

import {
  getFilter,
  type ParsedFilterCall,
  splitFilterExpression,
} from "./filters.ts";
import { isSafeString } from "./safety.ts";

export type TemplateContext = Record<string, unknown>;

// =============================================================================
// Value, Path & Filter Resolution
// =============================================================================

/**
 * Unescape a single- or double-quoted template string literal.
 */
export function unquoteString(token: string): string {
  const inner = token.slice(1, -1);
  return inner.replace(/\\(["'\\nrt])/g, (_, ch: string) => {
    switch (ch) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      default:
        return ch;
    }
  });
}

/**
 * Resolve a dot-notation path into a context object.
 *
 * Supports:
 * - Plain object keys (`user.profile.name`)
 * - Numeric array/string indices (`items.0`)
 * - Zero-argument methods (`form.asP`, `user.getFullName`) bound to their
 *   receiver object (mirrors Django DTL callable resolution)
 */
export function resolvePath(path: string, ctx: TemplateContext): unknown {
  const parts = path.split(".");
  let value: unknown = ctx;

  for (const part of parts) {
    if (value == null) return undefined;
    if (typeof value !== "object" && typeof value !== "function") {
      return undefined;
    }

    const parent = value;
    const next = (value as Record<string, unknown>)[part];

    if (typeof next === "function") {
      // Django DTL automatically calls zero-argument methods on objects
      // (unless flagged with `doNotCallInTemplates = true`).
      const fn = next as ((...args: unknown[]) => unknown) & {
        doNotCallInTemplates?: boolean;
      };
      if (!fn.doNotCallInTemplates && fn.length === 0) {
        try {
          value = fn.call(parent);
        } catch {
          value = undefined;
        }
      } else {
        value = next;
      }
    } else {
      value = next;
    }
  }

  return value;
}

/**
 * Resolve a single literal or context path (without filter evaluation).
 */
export function resolveValue(token: string, ctx: TemplateContext): unknown {
  const trimmed = token.trim();
  if (!trimmed) return undefined;

  // String literals
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return unquoteString(trimmed);
  }

  // Numeric literals
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }

  // Boolean / null literals (supports both JS and Django spellings)
  if (trimmed === "true" || trimmed === "True") return true;
  if (trimmed === "false" || trimmed === "False") return false;
  if (trimmed === "null" || trimmed === "None") return null;

  // Context path
  return resolvePath(trimmed, ctx);
}

/**
 * Apply a parsed list of DTL filter calls to a starting value.
 */
export function applyFilters(
  initialValue: unknown,
  filters: ParsedFilterCall[],
  ctx: TemplateContext,
  autoescape: boolean,
): unknown {
  let current = initialValue;

  for (const call of filters) {
    const fn = getFilter(call.name);
    if (!fn) {
      // Unknown filter: leave value unchanged (matches graceful degradation)
      continue;
    }
    const resolvedArg = call.arg !== undefined
      ? resolveValue(call.arg, ctx)
      : undefined;
    current = fn(current, resolvedArg, { autoescape });
  }

  return current;
}

/**
 * Resolve a value expression that may contain a filter chain, e.g.
 * `user.name | default:"Guest" | upper`.
 */
export function resolveFilteredExpression(
  rawExpr: string,
  ctx: TemplateContext,
  autoescape = true,
): unknown {
  const { expression, filters } = splitFilterExpression(rawExpr);
  const base = resolveValue(expression, ctx);
  if (filters.length === 0) {
    return base;
  }
  return applyFilters(base, filters, ctx, autoescape);
}

// =============================================================================
// Truthiness
// =============================================================================

/**
 * Django-style truthiness: `false` for `false`, `0`, `""`, `null`,
 * `undefined`, `NaN`, and empty arrays/maps/sets/plain objects.
 */
export function isTruthy(value: unknown): boolean {
  if (value === false || value === null || value === undefined) return false;
  if (value === 0 || value === "" || Number.isNaN(value)) return false;
  if (isSafeString(value)) return String(value).length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Date) return true;
  if (value instanceof Map || value instanceof Set) return value.size > 0;
  if (typeof value === "object") {
    if (Symbol.iterator in value) {
      const len = (value as unknown as { length?: unknown }).length;
      if (typeof len === "number") {
        return len > 0;
      }
    }
    return Object.keys(value as object).length > 0;
  }
  return true;
}

// =============================================================================
// Boolean & Comparison Expression Parser for {% if %} / {% elif %}
// =============================================================================

type ExprTokenKind =
  | "lparen"
  | "rparen"
  | "op"
  | "keyword"
  | "value";

interface ExprToken {
  kind: ExprTokenKind;
  text: string;
}

const KEYWORDS = new Set(["and", "or", "not", "in", "is"]);

/**
 * Tokenize an `{% if ... %}` condition string.
 *
 * Preserves filter chains (including spaces around `|` and `:`) as single
 * `"value"` tokens so `items | length > 0` or `name | lower == "alice"` work
 * seamlessly alongside `and`, `or`, `not`, `in`, `not in`, `is`, `is not`,
 * parentheses, and comparison operators.
 */
function tokenizeCondition(expr: string): ExprToken[] {
  const rawTokens: ExprToken[] = [];
  let i = 0;
  const len = expr.length;

  const isWordChar = (ch: string) => /[^\s()=<>!|:]/.test(ch);

  while (i < len) {
    // Skip whitespace
    while (i < len && /\s/.test(expr[i])) i++;
    if (i >= len) break;

    const ch = expr[i];

    // Parentheses
    if (ch === "(") {
      rawTokens.push({ kind: "lparen", text: "(" });
      i++;
      continue;
    }
    if (ch === ")") {
      rawTokens.push({ kind: "rparen", text: ")" });
      i++;
      continue;
    }

    // Two-character comparison operators
    const two = expr.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === ">=" || two === "<=") {
      rawTokens.push({ kind: "op", text: two });
      i += 2;
      continue;
    }

    // Single-character comparison operators
    if (ch === ">" || ch === "<") {
      rawTokens.push({ kind: "op", text: ch });
      i++;
      continue;
    }

    // Pipe or colon (part of a filter expression attached to previous value)
    if (ch === "|" || ch === ":") {
      rawTokens.push({ kind: "op", text: ch });
      i++;
      continue;
    }

    // Quoted string literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (expr[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (expr[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      rawTokens.push({ kind: "value", text: expr.slice(i, j) });
      i = j;
      continue;
    }

    // Word / identifier / number / dotted path
    let j = i;
    while (j < len && isWordChar(expr[j])) j++;
    const word = expr.slice(i, j);
    i = j;

    if (KEYWORDS.has(word)) {
      rawTokens.push({ kind: "keyword", text: word });
    } else {
      rawTokens.push({ kind: "value", text: word });
    }
  }

  // Merge filter chains (`value | filterName` and `: arg`) back into single
  // `"value"` tokens so `items | length > 0` becomes `[value("items|length"), op(">"), value("0")]`.
  const merged: ExprToken[] = [];
  for (let k = 0; k < rawTokens.length; k++) {
    const tok = rawTokens[k];
    if (
      (tok.kind === "op" && (tok.text === "|" || tok.text === ":")) &&
      merged.length > 0 &&
      merged[merged.length - 1].kind === "value" &&
      k + 1 < rawTokens.length
    ) {
      const nextTok = rawTokens[++k];
      merged[merged.length - 1] = {
        kind: "value",
        text: `${merged[merged.length - 1].text}${tok.text}${nextTok.text}`,
      };
    } else {
      merged.push(tok);
    }
  }

  return merged;
}

/**
 * Evaluate a Django-style `{% if %}` / `{% elif %}` condition expression
 * against `ctx`.
 *
 * Operator precedence (lowest to highest, matching Django):
 * 1. `or`
 * 2. `and`
 * 3. `not`
 * 4. Comparisons: `==`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not in`, `is`, `is not`
 * 5. Primary: `( expr )`, literals, variable paths (with optional filters)
 */
export function evaluateCondition(expr: string, ctx: TemplateContext): boolean {
  const tokens = tokenizeCondition(expr.trim());
  if (tokens.length === 0) return false;

  let pos = 0;

  const peek = (): ExprToken | undefined => tokens[pos];
  const consume = (): ExprToken | undefined => tokens[pos++];

  const parseOr = (): unknown => {
    let left = parseAnd();
    while (peek()?.kind === "keyword" && peek()?.text === "or") {
      consume();
      const right = parseAnd();
      left = isTruthy(left) ? left : right;
    }
    return left;
  };

  const parseAnd = (): unknown => {
    let left = parseNot();
    while (peek()?.kind === "keyword" && peek()?.text === "and") {
      consume();
      const right = parseNot();
      left = isTruthy(left) ? right : left;
    }
    return left;
  };

  const parseNot = (): unknown => {
    if (peek()?.kind === "keyword" && peek()?.text === "not") {
      consume();
      return !isTruthy(parseNot());
    }
    return parseComparison();
  };

  const parseComparison = (): unknown => {
    const left = parsePrimary();
    const tok = peek();
    if (!tok) return left;

    // `==`, `!=`, `<`, `<=`, `>`, `>=`
    if (tok.kind === "op") {
      consume();
      const right = parsePrimary();
      return applyComparison(tok.text, left, right);
    }

    // `in`
    if (tok.kind === "keyword" && tok.text === "in") {
      consume();
      const right = parsePrimary();
      return checkIn(left, right);
    }

    // `not in`
    if (
      tok.kind === "keyword" &&
      tok.text === "not" &&
      tokens[pos + 1]?.kind === "keyword" &&
      tokens[pos + 1]?.text === "in"
    ) {
      consume(); // not
      consume(); // in
      const right = parsePrimary();
      return !checkIn(left, right);
    }

    // `is` / `is not`
    if (tok.kind === "keyword" && tok.text === "is") {
      consume();
      let negated = false;
      if (peek()?.kind === "keyword" && peek()?.text === "not") {
        consume();
        negated = true;
      }
      const right = parsePrimary();
      const eq = checkIs(left, right);
      return negated ? !eq : eq;
    }

    return left;
  };

  const parsePrimary = (): unknown => {
    const tok = peek();
    if (!tok) return undefined;

    if (tok.kind === "lparen") {
      consume();
      const val = parseOr();
      if (peek()?.kind === "rparen") {
        consume();
      }
      return val;
    }

    consume();
    return resolveFilteredExpression(tok.text, ctx, false);
  };

  return isTruthy(parseOr());
}

function applyComparison(op: string, left: unknown, right: unknown): boolean {
  switch (op) {
    case "==":
      return left == right; // intentional loose equality matching existing tests
    case "!=":
      return left != right;
    case ">":
      return (left as number) > (right as number);
    case ">=":
      return (left as number) >= (right as number);
    case "<":
      return (left as number) < (right as number);
    case "<=":
      return (left as number) <= (right as number);
    default:
      return false;
  }
}

function checkIn(needle: unknown, haystack: unknown): boolean {
  if (Array.isArray(haystack)) {
    return haystack.includes(needle);
  }
  if (typeof haystack === "string") {
    if (needle === null || needle === undefined) return false;
    return haystack.includes(String(needle));
  }
  if (haystack instanceof Set) {
    return haystack.has(needle);
  }
  if (haystack instanceof Map) {
    return haystack.has(needle);
  }
  if (haystack !== null && typeof haystack === "object") {
    return String(needle) in (haystack as Record<string, unknown>);
  }
  return false;
}

function checkIs(left: unknown, right: unknown): boolean {
  if (right === null) {
    return left === null || left === undefined;
  }
  return left === right;
}
