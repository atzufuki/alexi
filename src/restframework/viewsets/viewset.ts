/**
 * Base ViewSet and ViewSetMixin classes for Alexi REST Framework.
 *
 * ViewSets combine the logic for handling multiple related views into a single
 * class on top of {@link APIView}.
 *
 * @module @alexi/restframework/viewsets/viewset
 */

import type { View } from "@alexi/core/urls";
import { MethodNotAllowed } from "../exceptions.ts";
import {
  type ActionType,
  APIView,
  type HttpMethod,
  setViewMetadata,
  type ViewSetContext,
} from "../views/api_view.ts";

export type {
  ActionType,
  HttpMethod,
  ViewSetContext,
} from "../views/api_view.ts";

// ============================================================================
// Types
// ============================================================================

/**
 * Action decorator options.
 */
export interface ActionOptions {
  /** Whether this action applies to a single object (detail) or collection */
  detail: boolean;

  /** HTTP methods this action responds to */
  methods?: HttpMethod[];

  /** URL path suffix (defaults to action name) */
  urlPath?: string;

  /** URL name suffix (defaults to action name) */
  urlName?: string;
}

/**
 * Registered action metadata.
 */
export interface ActionMetadata extends ActionOptions {
  /** The action method name */
  name: string;
}

/**
 * Structural type matching any ViewSet constructor (including `ViewSet`,
 * `GenericViewSet`, `ModelViewSet`, `ReadOnlyModelViewSet`, and custom
 * mixin-composed ViewSets).
 */
export interface ViewSetClass {
  /** Construct a new viewset instance. */
  new (): APIView;
  /** Create a URL-mountable view function for the given HTTP method -> action mapping. */
  asView(actions?: Partial<Record<HttpMethod, ActionType>>): View;
  /** Return the default basename for URL naming. */
  getBasename(): string;
}

// ============================================================================
// Action Registry (for @action decorator)
// ============================================================================

/**
 * Symbol key used to store action metadata on class metadata objects.
 * Uses TC39 decorator metadata (Symbol.metadata) for reliable class-level storage.
 */
const ACTIONS_KEY: unique symbol = Symbol("alexi:actions");

interface ActionDecoratorMetadata {
  [ACTIONS_KEY]?: Map<string, ActionMetadata>;
}

/**
 * Register a custom action on a ViewSet method.
 *
 * Uses TC39 stage 3 decorators (the default in Deno 2.x / TypeScript 5.x).
 * Action metadata is stored via `context.metadata` and inherited through
 * the prototype chain.
 *
 * @example
 * ```ts
 * class AssetViewSet extends ModelViewSet {
 *   @action({ detail: true, methods: ["POST"] })
 *   async duplicate(context: ViewSetContext): Promise<Response> {
 *     const asset = await this.getObject(context);
 *     return Response.json(asset, { status: 201 });
 *   }
 * }
 * ```
 */
export function action(
  options: ActionOptions,
  // deno-lint-ignore no-explicit-any
): (
  _value: (...args: any[]) => any,
  context: ClassMethodDecoratorContext,
) => void {
  return function (
    // deno-lint-ignore no-explicit-any
    _value: (...args: any[]) => any,
    context: ClassMethodDecoratorContext,
  ): void {
    const propertyKey = String(context.name);
    const meta = context.metadata as ActionDecoratorMetadata;

    if (!meta[ACTIONS_KEY]) {
      meta[ACTIONS_KEY] = new Map();
    }

    meta[ACTIONS_KEY].set(propertyKey, {
      ...options,
      name: propertyKey,
      methods: options.methods ?? ["GET"],
    });
  };
}

/**
 * Get registered `@action` methods for a ViewSet instance.
 *
 * Walks the constructor's prototype chain so subclass actions merge with and
 * override inherited ones.
 */
export function getActions(instance: object): Map<string, ActionMetadata> {
  const result = new Map<string, ActionMetadata>();

  // deno-lint-ignore no-explicit-any
  let ctor = instance.constructor as any;
  const chain: Map<string, ActionMetadata>[] = [];

  while (ctor) {
    const meta = ctor[Symbol.metadata] as ActionDecoratorMetadata | undefined;
    if (meta?.[ACTIONS_KEY]) {
      chain.unshift(meta[ACTIONS_KEY]);
    }
    ctor = Object.getPrototypeOf(ctor);
  }

  for (const actionMap of chain) {
    for (const [key, value] of actionMap) {
      result.set(key, value);
    }
  }

  return result;
}

// ============================================================================
// ViewSetMixin
// ============================================================================

/**
 * Constructor constraint for {@link ViewSetMixin}.
 */
export type APIViewConstructor<T extends APIView = APIView> =
  // deno-lint-ignore no-explicit-any
  (abstract new (...args: any[]) => T) & {
    asView(): View;
  };

/**
 * Static methods added by {@link ViewSetMixin}.
 */
export interface ViewSetMixinStatic {
  /**
   * Create a URL-mountable view function binding HTTP methods to ViewSet
   * action names (e.g. `{ GET: "list", POST: "create" }`).
   */
  asView(actions?: Partial<Record<HttpMethod, ActionType>>): View;
  /**
   * Derive the default URL basename from the ViewSet class name.
   */
  getBasename(): string;
}

/**
 * Constructor type returned by {@link ViewSetMixin}.
 */
export type ViewSetMixinConstructor<TBase extends APIViewConstructor> =
  // deno-lint-ignore no-explicit-any
  & (abstract new (...args: any[]) => InstanceType<TBase>)
  & Omit<TBase, "asView" | "getBasename">
  & ViewSetMixinStatic;

/**
 * Mixin that adds ViewSet action-mapping dispatch (`asView(actions)`) and
 * basename derivation (`getBasename()`) to any {@link APIView} subclass.
 *
 * Mirrors DRF's `rest_framework.viewsets.ViewSetMixin`.
 */
export function ViewSetMixin<TBase extends APIViewConstructor>(
  Base: TBase,
): ViewSetMixinConstructor<TBase> {
  abstract class ViewSetMixinClass extends Base {
    /**
     * Create a URL-mountable view function binding HTTP methods to ViewSet
     * action names (e.g. `{ GET: "list", POST: "create" }`).
     */
    static override asView(
      actions?: Partial<Record<HttpMethod, ActionType>>,
    ): View {
      if (!actions) {
        return super.asView();
      }

      // deno-lint-ignore no-explicit-any
      const ViewSetCtor = this as unknown as new () => APIView;

      const view: View = async (
        request: Request,
        params: Record<string, string>,
      ) => {
        const method = request.method.toUpperCase() as HttpMethod;
        const actionName = actions[method];
        const allowedMethods = Object.keys(actions);

        const viewset = new ViewSetCtor();

        const context: ViewSetContext = {
          request,
          params,
          action: actionName ?? method.toLowerCase(),
          allowedMethods,
        };

        if (!actionName) {
          viewset.initialize(context);
          return await viewset.handleException(
            new MethodNotAllowed(method, undefined, allowedMethods),
            context,
          );
        }

        return await viewset.dispatch(context, actionName);
      };

      setViewMetadata(view, {
        viewClass: ViewSetCtor,
        actions: { ...actions },
      });
      return view;
    }

    /**
     * Derive the default URL basename from the ViewSet class name.
     */
    static getBasename(): string {
      return this.name.replace(/ViewSet$/i, "").toLowerCase();
    }
  }

  return ViewSetMixinClass as unknown as ViewSetMixinConstructor<TBase>;
}

// ============================================================================
// Base ViewSet Class
// ============================================================================

const ViewSetBase: ViewSetMixinConstructor<typeof APIView> = ViewSetMixin(
  APIView,
);

/**
 * Base ViewSet class.
 *
 * Combines {@link ViewSetMixin} with {@link APIView}. ViewSets do not provide
 * any default CRUD actions; subclasses implement desired actions (`list`,
 * `create`, `retrieve`, `update`, `partialUpdate`, `destroy`) or custom
 * `@action` methods.
 *
 * @example
 * ```ts
 * class HealthViewSet extends ViewSet {
 *   override async list(_context: ViewSetContext): Promise<Response> {
 *     return Response.json({ status: "ok" });
 *   }
 * }
 * ```
 */
export class ViewSet extends ViewSetBase {
  // ==========================================================================
  // Optional action declarations (override in subclasses; erased at runtime)
  // ==========================================================================

  /** List all objects (GET /). */
  async list?(context: ViewSetContext): Promise<Response>;

  /** Create a new object (POST /). */
  async create?(context: ViewSetContext): Promise<Response>;

  /** Retrieve a single object (GET /:id/). */
  async retrieve?(context: ViewSetContext): Promise<Response>;

  /** Replace an object completely (PUT /:id/). */
  async update?(context: ViewSetContext): Promise<Response>;

  /** Partially update an object (PATCH /:id/). */
  async partialUpdate?(context: ViewSetContext): Promise<Response>;

  /** Delete an object (DELETE /:id/). */
  async destroy?(context: ViewSetContext): Promise<Response>;
}
