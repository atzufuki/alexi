/**
 * Schema metadata decorators inspired by `drf-spectacular`'s `@extend_schema`.
 *
 * Uses TC39 Stage 3 decorators (`Symbol.metadata`) matching Alexi's `@action`
 * decorator so metadata inherits cleanly across subclasses without mutating
 * parent classes.
 *
 * @module @alexi/restframework/schema/decorators
 */

import type { ExtendSchemaOptions } from "./types.ts";

// ============================================================================
// Metadata Storage Keys
// ============================================================================

const CLASS_SCHEMA_KEY: unique symbol = Symbol(
  "alexi:restframework:classSchema",
);
const METHOD_SCHEMA_KEY: unique symbol = Symbol(
  "alexi:restframework:methodSchema",
);

interface SchemaDecoratorMetadata {
  [CLASS_SCHEMA_KEY]?: ExtendSchemaOptions;
  [METHOD_SCHEMA_KEY]?: Map<string, ExtendSchemaOptions>;
}

// ============================================================================
// @extendSchema Decorator
// ============================================================================

/**
 * Attach OpenAPI 3.1 schema metadata overrides to a View/ViewSet class or an
 * individual action / HTTP handler method.
 *
 * Mirrors `drf-spectacular`'s `@extend_schema`. Can be applied to:
 * - A `ViewSet` or `APIView` class (applies defaults such as `tags`,
 *   `deprecated`, or `exclude` to all operations on that view).
 * - A ViewSet action method (`list`, `create`, `retrieve`, `update`,
 *   `partialUpdate`, `destroy`, or custom `@action`) or `APIView` handler
 *   (`get`, `post`, `put`, `patch`, `delete`).
 *
 * @example Customizing a ViewSet `@action`
 * ```ts
 * class ArticleViewSet extends ModelViewSet {
 *   @action({ detail: true, methods: ["POST"] })
 *   @extendSchema({
 *     summary: "Publish an article",
 *     description: "Marks the article as publicly visible.",
 *     request: null,
 *     responses: { 200: ArticleSerializer },
 *   })
 *   async publish(context: ViewSetContext): Promise<Response> {
 *     // ...
 *   }
 * }
 * ```
 *
 * @example Tagging or excluding an entire ViewSet
 * ```ts
 * @extendSchema({ tags: ["Articles"] })
 * class ArticleViewSet extends ModelViewSet { ... }
 * ```
 */
export function extendSchema(
  options: ExtendSchemaOptions,
): (
  // deno-lint-ignore no-explicit-any
  _value: any,
  context: ClassDecoratorContext | ClassMethodDecoratorContext,
) => void {
  return function (
    // deno-lint-ignore no-explicit-any
    _value: any,
    context: ClassDecoratorContext | ClassMethodDecoratorContext,
  ): void {
    const meta = context.metadata as SchemaDecoratorMetadata;

    if (context.kind === "class") {
      const existing = Object.hasOwn(meta, CLASS_SCHEMA_KEY)
        ? meta[CLASS_SCHEMA_KEY]
        : undefined;
      meta[CLASS_SCHEMA_KEY] = existing
        ? { ...existing, ...options }
        : { ...options };
      return;
    }

    if (context.kind === "method") {
      const methodName = String(context.name);
      // Clone or allocate own Map on this class's metadata so subclasses never
      // mutate a superclass's metadata map.
      if (!Object.hasOwn(meta, METHOD_SCHEMA_KEY) || !meta[METHOD_SCHEMA_KEY]) {
        meta[METHOD_SCHEMA_KEY] = new Map<string, ExtendSchemaOptions>();
      }
      const existing = meta[METHOD_SCHEMA_KEY].get(methodName);
      meta[METHOD_SCHEMA_KEY].set(
        methodName,
        existing ? { ...existing, ...options } : { ...options },
      );
    }
  };
}

// ============================================================================
// Metadata Lookup Helpers
// ============================================================================

/**
 * Retrieve class-level `@extendSchema` metadata for a view or viewset instance,
 * merging inherited metadata along the prototype chain.
 */
export function getClassSchemaMetadata(
  instance: object,
): ExtendSchemaOptions | undefined {
  // deno-lint-ignore no-explicit-any
  let ctor = instance.constructor as any;
  const chain: ExtendSchemaOptions[] = [];

  while (ctor) {
    const meta = ctor[Symbol.metadata] as SchemaDecoratorMetadata | undefined;
    if (
      meta && Object.hasOwn(meta, CLASS_SCHEMA_KEY) && meta[CLASS_SCHEMA_KEY]
    ) {
      chain.unshift(meta[CLASS_SCHEMA_KEY]);
    }
    ctor = Object.getPrototypeOf(ctor);
  }

  if (chain.length === 0) {
    return undefined;
  }

  return Object.assign({}, ...chain);
}

/**
 * Retrieve method-level `@extendSchema` metadata for a specific action or HTTP
 * method name on a view/viewset instance, merging inherited metadata along the
 * prototype chain.
 */
export function getMethodSchemaMetadata(
  instance: object,
  methodName: string,
): ExtendSchemaOptions | undefined {
  // deno-lint-ignore no-explicit-any
  let ctor = instance.constructor as any;
  const chain: ExtendSchemaOptions[] = [];

  while (ctor) {
    const meta = ctor[Symbol.metadata] as SchemaDecoratorMetadata | undefined;
    if (
      meta &&
      Object.hasOwn(meta, METHOD_SCHEMA_KEY) &&
      meta[METHOD_SCHEMA_KEY]?.has(methodName)
    ) {
      chain.unshift(meta[METHOD_SCHEMA_KEY].get(methodName)!);
    }
    ctor = Object.getPrototypeOf(ctor);
  }

  if (chain.length === 0) {
    return undefined;
  }

  return Object.assign({}, ...chain);
}

/**
 * Merge class-level and method-level `@extendSchema` metadata for a given
 * view instance and handler method name. Method-level options override
 * class-level options.
 */
export function getOperationSchemaMetadata(
  instance: object,
  methodName: string,
): ExtendSchemaOptions | undefined {
  const classMeta = getClassSchemaMetadata(instance);
  const methodMeta = getMethodSchemaMetadata(instance, methodName);

  if (!classMeta && !methodMeta) {
    return undefined;
  }

  return {
    ...classMeta,
    ...methodMeta,
    parameters: [
      ...(classMeta?.parameters ?? []),
      ...(methodMeta?.parameters ?? []),
    ],
    responses: classMeta?.responses || methodMeta?.responses
      ? {
        ...(classMeta?.responses ?? {}),
        ...(methodMeta?.responses ?? {}),
      }
      : undefined,
  };
}
