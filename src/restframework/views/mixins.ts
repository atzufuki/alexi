/**
 * Composable model mixins and concrete generic API views for Alexi REST Framework.
 *
 * Mirrors Django REST Framework's `rest_framework.mixins` and
 * `rest_framework.generics`.
 *
 * Each mixin works in two ways:
 * 1. As a TypeScript class-mixin factory applied to {@link GenericAPIView} or
 *    {@link GenericViewSet}:
 *    ```ts
 *    class PostViewSet extends CreateModelMixin(ListModelMixin(GenericViewSet)) {
 *      override model = PostModel;
 *      override serializerClass = PostSerializer;
 *    }
 *    ```
 * 2. As a method container (`ListModelMixin.list.call(this, context)`, etc.)
 *    for imperative delegation.
 *
 * @module @alexi/restframework/views/mixins
 */

import type { Model } from "@alexi/core/db";
import { getBackend, isInitialized } from "@alexi/core/db";
import type { ModelSerializer } from "../serializers/model_serializer.ts";
import type { Serializer } from "../serializers/serializer.ts";
import {
  HTTP_200_OK,
  HTTP_201_CREATED,
  HTTP_204_NO_CONTENT,
} from "../status.ts";
import type { ViewSetContext } from "./api_view.ts";
import { GenericAPIView } from "./generic_api_view.ts";

// ============================================================================
// Mixin Constructor Helper Type
// ============================================================================

/**
 * Generic constructor type constrained to {@link GenericAPIView} subclasses,
 * supporting both concrete and abstract base classes.
 */
// deno-lint-ignore no-explicit-any
export type GenericViewConstructor<T extends GenericAPIView = GenericAPIView> =
  abstract new (...args: any[]) => T;

/**
 * Constructor type returned by a composable model mixin factory.
 *
 * Preserves all static properties of `TBase` while intersecting `TMixin` onto
 * the constructed instance type.
 */
export type MixinConstructor<
  TBase extends GenericViewConstructor,
  TMixin,
> =
  // deno-lint-ignore no-explicit-any
  & (abstract new (...args: any[]) => InstanceType<TBase> & TMixin)
  & { [K in keyof TBase]: TBase[K] };

// ============================================================================
// Structural Mixin Interfaces
// ============================================================================

/** Structural type for views/viewsets implementing `list()`. */
export interface ListMixin {
  /** Handle a list request and return a collection response. */
  list(context: ViewSetContext): Promise<Response>;
}

/** Structural type for views/viewsets implementing `create()`. */
export interface CreateMixin {
  /** Handle a create request and return the created resource response. */
  create(context: ViewSetContext): Promise<Response>;
  /** Persist the validated serializer during creation. */
  performCreate(
    serializer: Serializer | ModelSerializer,
    context?: ViewSetContext,
  ): Promise<Model>;
}

/** Structural type for views/viewsets implementing `retrieve()`. */
export interface RetrieveMixin {
  /** Handle a detail request and return one serialized resource. */
  retrieve(context: ViewSetContext): Promise<Response>;
}

/** Structural type for views/viewsets implementing `update()` and `partialUpdate()`. */
export interface UpdateMixin {
  /** Replace an existing resource with the request body. */
  update(context: ViewSetContext): Promise<Response>;
  /** Partially update an existing resource with the request body. */
  partialUpdate(context: ViewSetContext): Promise<Response>;
  /** Persist the validated serializer during update. */
  performUpdate(
    serializer: Serializer | ModelSerializer,
    instance: Model,
    context?: ViewSetContext,
  ): Promise<Model>;
}

/** Structural type for views/viewsets implementing `destroy()`. */
export interface DestroyMixin {
  /** Delete a single resource and return a 204 response. */
  destroy(context: ViewSetContext): Promise<Response>;
  /** Delete the model instance from storage. */
  performDestroy(instance: Model, context?: ViewSetContext): Promise<void>;
}

// ============================================================================
// Standalone Action Implementations
// ============================================================================

async function listAction(
  this: GenericAPIView,
  context: ViewSetContext,
): Promise<Response> {
  this.resetPaginator();

  const baseQueryset = await this.getQueryset(context);
  const filteredQueryset = this.filterQueryset(baseQueryset, context);
  const paginatedQueryset = await this.paginateQueryset(
    filteredQueryset,
    context,
  );

  const qs = await paginatedQueryset.fetch();
  const instances = qs.array();

  const serializer = this.getSerializer({
    instance: instances,
    many: true,
  });

  const data = await Promise.all(
    instances.map((inst) => serializer.toRepresentation(inst)),
  );

  const paginatedResponse = await this.getPaginatedResponse(data, context);
  if (paginatedResponse) {
    return Response.json(paginatedResponse, { status: HTTP_200_OK });
  }

  return Response.json(data, { status: HTTP_200_OK });
}

async function performCreateAction(
  this: GenericAPIView,
  serializer: Serializer | ModelSerializer,
  _context?: ViewSetContext,
): Promise<Model> {
  return await serializer.save() as Model;
}

async function createAction(
  this: GenericAPIView & {
    performCreate?: (
      serializer: Serializer | ModelSerializer,
      context?: ViewSetContext,
    ) => Promise<Model>;
  },
  context: ViewSetContext,
): Promise<Response> {
  const data = await this.parseRequest(context.request);
  const serializer = this.getSerializer({ data });

  await serializer.isValidAsync(true);

  const instance = this.performCreate
    ? await this.performCreate(serializer, context)
    : await performCreateAction.call(this, serializer, context);

  const responseSerializer = this.getSerializer({ instance });
  const responseData = await responseSerializer.toRepresentation(instance);
  return Response.json(responseData, { status: HTTP_201_CREATED });
}

async function retrieveAction(
  this: GenericAPIView,
  context: ViewSetContext,
): Promise<Response> {
  const instance = await this.getObject(context);
  const serializer = this.getSerializer({ instance });
  const data = await serializer.toRepresentation(instance);
  return Response.json(data, { status: HTTP_200_OK });
}

async function performUpdateAction(
  this: GenericAPIView,
  serializer: Serializer | ModelSerializer,
  _instance: Model,
  _context?: ViewSetContext,
): Promise<Model> {
  return await serializer.save() as Model;
}

async function runUpdateAction(
  this: GenericAPIView & {
    performUpdate?: (
      serializer: Serializer | ModelSerializer,
      instance: Model,
      context?: ViewSetContext,
    ) => Promise<Model>;
  },
  context: ViewSetContext,
  partial: boolean,
): Promise<Response> {
  const instance = await this.getObject(context);
  const data = await this.parseRequest(context.request);

  const serializer = this.getSerializer({
    instance,
    data,
    partial,
  });

  await serializer.isValidAsync(true);

  const updatedInstance = this.performUpdate
    ? await this.performUpdate(serializer, instance, context)
    : await performUpdateAction.call(this, serializer, instance, context);

  const responseSerializer = this.getSerializer({ instance: updatedInstance });
  const responseData = await responseSerializer.toRepresentation(
    updatedInstance,
  );
  return Response.json(responseData, { status: HTTP_200_OK });
}

async function updateAction(
  this: GenericAPIView,
  context: ViewSetContext,
): Promise<Response> {
  return await runUpdateAction.call(this, context, false);
}

async function partialUpdateAction(
  this: GenericAPIView,
  context: ViewSetContext,
): Promise<Response> {
  return await runUpdateAction.call(this, context, true);
}

async function performDestroyAction(
  this: GenericAPIView,
  instance: Model,
  _context?: ViewSetContext,
): Promise<void> {
  const backend = this.backend ?? (isInitialized() ? getBackend() : null);
  if (typeof instance.delete === "function") {
    await instance.delete(backend ? { using: backend } : undefined);
    return;
  }
  if (backend) {
    await backend.delete(instance);
    return;
  }
  throw new Error("Cannot delete without a database backend");
}

async function destroyAction(
  this: GenericAPIView & {
    performDestroy?: (
      instance: Model,
      context?: ViewSetContext,
    ) => Promise<void>;
  },
  context: ViewSetContext,
): Promise<Response> {
  const instance = await this.getObject(context);
  if (this.performDestroy) {
    await this.performDestroy(instance, context);
  } else {
    await performDestroyAction.call(this, instance, context);
  }
  return new Response(null, { status: HTTP_204_NO_CONTENT });
}

// ============================================================================
// Composable Mixin Factories (also exposing direct method properties)
// ============================================================================

/**
 * Mixin that provides `list()` for listing a queryset.
 */
function listModelMixinFactory<TBase extends GenericViewConstructor>(
  Base: TBase,
): MixinConstructor<TBase, ListMixin> {
  abstract class ListModelMixinClass extends Base implements ListMixin {
    async list(context: ViewSetContext): Promise<Response> {
      return await listAction.call(this, context);
    }
  }
  return ListModelMixinClass as unknown as MixinConstructor<TBase, ListMixin>;
}

export const ListModelMixin: typeof listModelMixinFactory & {
  list: typeof listAction;
} = Object.assign(listModelMixinFactory, {
  list: listAction,
});

/**
 * Mixin that provides `create()` and `performCreate()` for creating a model
 * instance.
 */
function createModelMixinFactory<TBase extends GenericViewConstructor>(
  Base: TBase,
): MixinConstructor<TBase, CreateMixin> {
  abstract class CreateModelMixinClass extends Base implements CreateMixin {
    async create(context: ViewSetContext): Promise<Response> {
      return await createAction.call(this, context);
    }

    async performCreate(
      serializer: Serializer | ModelSerializer,
      context?: ViewSetContext,
    ): Promise<Model> {
      return await performCreateAction.call(this, serializer, context);
    }
  }
  return CreateModelMixinClass as unknown as MixinConstructor<
    TBase,
    CreateMixin
  >;
}

export const CreateModelMixin: typeof createModelMixinFactory & {
  create: typeof createAction;
  performCreate: typeof performCreateAction;
} = Object.assign(createModelMixinFactory, {
  create: createAction,
  performCreate: performCreateAction,
});

/**
 * Mixin that provides `retrieve()` for retrieving a single model instance.
 */
function retrieveModelMixinFactory<TBase extends GenericViewConstructor>(
  Base: TBase,
): MixinConstructor<TBase, RetrieveMixin> {
  abstract class RetrieveModelMixinClass extends Base implements RetrieveMixin {
    async retrieve(context: ViewSetContext): Promise<Response> {
      return await retrieveAction.call(this, context);
    }
  }
  return RetrieveModelMixinClass as unknown as MixinConstructor<
    TBase,
    RetrieveMixin
  >;
}

export const RetrieveModelMixin: typeof retrieveModelMixinFactory & {
  retrieve: typeof retrieveAction;
} = Object.assign(retrieveModelMixinFactory, {
  retrieve: retrieveAction,
});

/**
 * Mixin that provides `update()`, `partialUpdate()`, and `performUpdate()`
 * for updating a model instance.
 */
function updateModelMixinFactory<TBase extends GenericViewConstructor>(
  Base: TBase,
): MixinConstructor<TBase, UpdateMixin> {
  abstract class UpdateModelMixinClass extends Base implements UpdateMixin {
    async update(context: ViewSetContext): Promise<Response> {
      return await updateAction.call(this, context);
    }

    async partialUpdate(context: ViewSetContext): Promise<Response> {
      return await partialUpdateAction.call(this, context);
    }

    async performUpdate(
      serializer: Serializer | ModelSerializer,
      instance: Model,
      context?: ViewSetContext,
    ): Promise<Model> {
      return await performUpdateAction.call(
        this,
        serializer,
        instance,
        context,
      );
    }
  }
  return UpdateModelMixinClass as unknown as MixinConstructor<
    TBase,
    UpdateMixin
  >;
}

export const UpdateModelMixin: typeof updateModelMixinFactory & {
  update: typeof updateAction;
  partialUpdate: typeof partialUpdateAction;
  performUpdate: typeof performUpdateAction;
} = Object.assign(updateModelMixinFactory, {
  update: updateAction,
  partialUpdate: partialUpdateAction,
  performUpdate: performUpdateAction,
});

/**
 * Mixin that provides `destroy()` and `performDestroy()` for deleting a model
 * instance.
 */
function destroyModelMixinFactory<TBase extends GenericViewConstructor>(
  Base: TBase,
): MixinConstructor<TBase, DestroyMixin> {
  abstract class DestroyModelMixinClass extends Base implements DestroyMixin {
    async destroy(context: ViewSetContext): Promise<Response> {
      return await destroyAction.call(this, context);
    }

    async performDestroy(
      instance: Model,
      context?: ViewSetContext,
    ): Promise<void> {
      return await performDestroyAction.call(this, instance, context);
    }
  }
  return DestroyModelMixinClass as unknown as MixinConstructor<
    TBase,
    DestroyMixin
  >;
}

export const DestroyModelMixin: typeof destroyModelMixinFactory & {
  destroy: typeof destroyAction;
  performDestroy: typeof performDestroyAction;
} = Object.assign(destroyModelMixinFactory, {
  destroy: destroyAction,
  performDestroy: performDestroyAction,
});

// ============================================================================
// Concrete Generic API Views (DRF rest_framework.generics equivalents)
// ============================================================================

const ListAPIViewBase: MixinConstructor<typeof GenericAPIView, ListMixin> =
  ListModelMixin(GenericAPIView);

/** Concrete view for listing a queryset (`GET`). */
export class ListAPIView extends ListAPIViewBase {
  override async get(context: ViewSetContext): Promise<Response> {
    return await this.list(context);
  }
}

const CreateAPIViewBase: MixinConstructor<typeof GenericAPIView, CreateMixin> =
  CreateModelMixin(GenericAPIView);

/** Concrete view for creating a model instance (`POST`). */
export class CreateAPIView extends CreateAPIViewBase {
  override async post(context: ViewSetContext): Promise<Response> {
    return await this.create(context);
  }
}

const RetrieveAPIViewBase: MixinConstructor<
  typeof GenericAPIView,
  RetrieveMixin
> = RetrieveModelMixin(GenericAPIView);

/** Concrete view for retrieving a single model instance (`GET`). */
export class RetrieveAPIView extends RetrieveAPIViewBase {
  override async get(context: ViewSetContext): Promise<Response> {
    return await this.retrieve(context);
  }
}

const UpdateAPIViewBase: MixinConstructor<typeof GenericAPIView, UpdateMixin> =
  UpdateModelMixin(GenericAPIView);

/** Concrete view for updating a model instance (`PUT`, `PATCH`). */
export class UpdateAPIView extends UpdateAPIViewBase {
  override async put(context: ViewSetContext): Promise<Response> {
    return await this.update(context);
  }

  override async patch(context: ViewSetContext): Promise<Response> {
    return await this.partialUpdate(context);
  }
}

const DestroyAPIViewBase: MixinConstructor<
  typeof GenericAPIView,
  DestroyMixin
> = DestroyModelMixin(GenericAPIView);

/** Concrete view for deleting a model instance (`DELETE`). */
export class DestroyAPIView extends DestroyAPIViewBase {
  override async delete(context: ViewSetContext): Promise<Response> {
    return await this.destroy(context);
  }
}

const ListCreateAPIViewBase: MixinConstructor<
  typeof GenericAPIView,
  ListMixin & CreateMixin
> = CreateModelMixin(ListModelMixin(GenericAPIView));

/** Concrete view for listing a queryset or creating a model instance (`GET`, `POST`). */
export class ListCreateAPIView extends ListCreateAPIViewBase {
  override async get(context: ViewSetContext): Promise<Response> {
    return await this.list(context);
  }

  override async post(context: ViewSetContext): Promise<Response> {
    return await this.create(context);
  }
}

const RetrieveUpdateAPIViewBase: MixinConstructor<
  typeof GenericAPIView,
  RetrieveMixin & UpdateMixin
> = UpdateModelMixin(RetrieveModelMixin(GenericAPIView));

/** Concrete view for retrieving or updating a model instance (`GET`, `PUT`, `PATCH`). */
export class RetrieveUpdateAPIView extends RetrieveUpdateAPIViewBase {
  override async get(context: ViewSetContext): Promise<Response> {
    return await this.retrieve(context);
  }

  override async put(context: ViewSetContext): Promise<Response> {
    return await this.update(context);
  }

  override async patch(context: ViewSetContext): Promise<Response> {
    return await this.partialUpdate(context);
  }
}

const RetrieveDestroyAPIViewBase: MixinConstructor<
  typeof GenericAPIView,
  RetrieveMixin & DestroyMixin
> = DestroyModelMixin(RetrieveModelMixin(GenericAPIView));

/** Concrete view for retrieving or deleting a model instance (`GET`, `DELETE`). */
export class RetrieveDestroyAPIView extends RetrieveDestroyAPIViewBase {
  override async get(context: ViewSetContext): Promise<Response> {
    return await this.retrieve(context);
  }

  override async delete(context: ViewSetContext): Promise<Response> {
    return await this.destroy(context);
  }
}

const RetrieveUpdateDestroyAPIViewBase: MixinConstructor<
  typeof GenericAPIView,
  RetrieveMixin & UpdateMixin & DestroyMixin
> = DestroyModelMixin(
  UpdateModelMixin(RetrieveModelMixin(GenericAPIView)),
);

/** Concrete view for retrieving, updating, or deleting a model instance (`GET`, `PUT`, `PATCH`, `DELETE`). */
export class RetrieveUpdateDestroyAPIView
  extends RetrieveUpdateDestroyAPIViewBase {
  override async get(context: ViewSetContext): Promise<Response> {
    return await this.retrieve(context);
  }

  override async put(context: ViewSetContext): Promise<Response> {
    return await this.update(context);
  }

  override async patch(context: ViewSetContext): Promise<Response> {
    return await this.partialUpdate(context);
  }

  override async delete(context: ViewSetContext): Promise<Response> {
    return await this.destroy(context);
  }
}
