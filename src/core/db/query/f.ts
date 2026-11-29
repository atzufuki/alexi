/**
 * `F` expressions for referencing model field values in queries and updates.
 *
 * Mirrors Django's `django.db.models.F`:
 * - `Article.objects.filter({ views__gt: new F("likes") })`
 * - `Article.objects.filter({ price__lte: F("cost").mul(2) })`
 * - `Article.objects.filter({ id: 1 }).update({ views: F("views").add(1) })`
 *
 * Works across SQL backends (compiled directly to SQL column expressions)
 * as well as NoSQL / in-memory backends (evaluated per-record).
 *
 * @module
 */

// ============================================================================
// Types
// ============================================================================

/** Arithmetic operators supported by combined `F` expressions. */
export type ArithmeticOperator = "+" | "-" | "*" | "/" | "%";

/** Operand accepted by arithmetic methods on `F` / `CombinedExpression`. */
export type ExpressionOperand =
  | FExpression
  | CombinedExpression
  | number
  | string;

/** Union of all field-reference expression nodes. */
export type ExpressionNode = FExpression | CombinedExpression;

// ============================================================================
// Expression Classes
// ============================================================================

/**
 * Reference to a model field in a query filter or `update()` expression.
 */
export class FExpression {
  readonly kind = "F" as const;
  /** Model field name or related field path (e.g. `"views"`, `"author__age"`). */
  readonly fieldName: string;

  constructor(fieldName: string) {
    if (!fieldName || typeof fieldName !== "string") {
      throw new Error("F() requires a non-empty field name string.");
    }
    this.fieldName = fieldName;
  }

  /** Return a combined expression `this + rhs`. */
  add(rhs: ExpressionOperand): CombinedExpression {
    return new CombinedExpression(this, "+", rhs);
  }

  /** Return a combined expression `this - rhs`. */
  sub(rhs: ExpressionOperand): CombinedExpression {
    return new CombinedExpression(this, "-", rhs);
  }

  /** Return a combined expression `this * rhs`. */
  mul(rhs: ExpressionOperand): CombinedExpression {
    return new CombinedExpression(this, "*", rhs);
  }

  /** Return a combined expression `this / rhs`. */
  div(rhs: ExpressionOperand): CombinedExpression {
    return new CombinedExpression(this, "/", rhs);
  }

  /** Return a combined expression `this % rhs`. */
  mod(rhs: ExpressionOperand): CombinedExpression {
    return new CombinedExpression(this, "%", rhs);
  }

  toString(): string {
    return `F(${this.fieldName})`;
  }
}

/**
 * Arithmetic combination of two expressions / literal values (e.g. `F("views").add(1)`).
 */
export class CombinedExpression {
  readonly kind = "CombinedExpression" as const;
  readonly lhs: ExpressionOperand;
  readonly operator: ArithmeticOperator;
  readonly rhs: ExpressionOperand;

  constructor(
    lhs: ExpressionOperand,
    operator: ArithmeticOperator,
    rhs: ExpressionOperand,
  ) {
    this.lhs = lhs;
    this.operator = operator;
    this.rhs = rhs;
  }

  /** Return `(this) + rhs`. */
  add(rhs: ExpressionOperand): CombinedExpression {
    return new CombinedExpression(this, "+", rhs);
  }

  /** Return `(this) - rhs`. */
  sub(rhs: ExpressionOperand): CombinedExpression {
    return new CombinedExpression(this, "-", rhs);
  }

  /** Return `(this) * rhs`. */
  mul(rhs: ExpressionOperand): CombinedExpression {
    return new CombinedExpression(this, "*", rhs);
  }

  /** Return `(this) / rhs`. */
  div(rhs: ExpressionOperand): CombinedExpression {
    return new CombinedExpression(this, "/", rhs);
  }

  /** Return `(this) % rhs`. */
  mod(rhs: ExpressionOperand): CombinedExpression {
    return new CombinedExpression(this, "%", rhs);
  }

  toString(): string {
    return `(${String(this.lhs)} ${this.operator} ${String(this.rhs)})`;
  }
}

// ============================================================================
// Callable + Constructable F() Helper
// ============================================================================

/**
 * Type describing `F` as both a factory function `F("views")` and a constructor
 * `new F("views")`, matching Django ergonomics in TypeScript.
 */
export interface FFactory {
  (fieldName: string): FExpression;
  new (fieldName: string): FExpression;
  readonly prototype: FExpression;
}

function FImpl(fieldName: string): FExpression {
  return new FExpression(fieldName);
}

/**
 * Create a field reference expression (`F("views")` or `new F("views")`).
 *
 * @example
 * ```ts
 * import { F } from "@alexi/core/db";
 *
 * // Atomic SQL increment: UPDATE articles SET views = views + 1
 * await Article.objects.filter({ id: 1 }).update({ views: F("views").add(1) });
 *
 * // Field-to-field comparison: WHERE price > cost
 * const profitable = await Product.objects.filter({ price__gt: F("cost") }).fetch();
 * ```
 */
export const F: FFactory = new Proxy(FImpl as unknown as FFactory, {
  construct(_target, args: [string]) {
    return new FExpression(args[0]);
  },
  apply(_target, _thisArg, args: [string]) {
    return new FExpression(args[0]);
  },
});

/**
 * Lowercase alias for {@link F} (mirroring `q()` alongside `Q`).
 */
export function f(fieldName: string): FExpression {
  return new FExpression(fieldName);
}

// ============================================================================
// Type Guards & Evaluators
// ============================================================================

/**
 * Return `true` if `value` is an `FExpression` or `CombinedExpression`.
 */
export function isFExpression(value: unknown): value is ExpressionNode {
  return value instanceof FExpression || value instanceof CombinedExpression;
}

/**
 * Evaluate an `F` / `CombinedExpression` node against a plain database record
 * (used by NoSQL backends and in-memory `QuerySet` filtering).
 */
export function evaluateExpression(
  expr: ExpressionOperand,
  getFieldValue: (fieldName: string) => unknown,
): unknown {
  if (expr instanceof FExpression) {
    return getFieldValue(expr.fieldName);
  }

  if (expr instanceof CombinedExpression) {
    const left = evaluateExpression(expr.lhs, getFieldValue);
    const right = evaluateExpression(expr.rhs, getFieldValue);

    if (
      left === null || left === undefined || right === null ||
      right === undefined
    ) {
      return null;
    }

    switch (expr.operator) {
      case "+":
        if (typeof left === "string" || typeof right === "string") {
          return String(left) + String(right);
        }
        return Number(left) + Number(right);
      case "-":
        return Number(left) - Number(right);
      case "*":
        return Number(left) * Number(right);
      case "/": {
        const denom = Number(right);
        if (denom === 0) return null;
        return Number(left) / denom;
      }
      case "%": {
        const denom = Number(right);
        if (denom === 0) return null;
        return Number(left) % denom;
      }
    }
  }

  return expr;
}

/**
 * Compile an `F` / `CombinedExpression` into a SQL snippet using callbacks
 * provided by the SQL query builder.
 */
export function compileExpressionToSQL(
  expr: ExpressionOperand,
  resolveColumn: (fieldName: string) => string,
  addParam: (value: unknown) => string,
): string {
  if (expr instanceof FExpression) {
    return resolveColumn(expr.fieldName);
  }

  if (expr instanceof CombinedExpression) {
    const left = compileExpressionToSQL(expr.lhs, resolveColumn, addParam);
    const right = compileExpressionToSQL(expr.rhs, resolveColumn, addParam);
    return `(${left} ${expr.operator} ${right})`;
  }

  return addParam(expr);
}
