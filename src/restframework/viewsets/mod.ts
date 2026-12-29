/**
 * ViewSets module for Alexi REST Framework
 *
 * ViewSets combine the logic for handling multiple related views into a single class.
 *
 * @module @alexi/restframework/viewsets
 */

// ============================================================================
// Base ViewSet
// ============================================================================

export { action, getActions, ViewSet, ViewSetMixin } from "./viewset.ts";

export type {
  ActionMetadata,
  ActionOptions,
  ActionType,
  APIViewConstructor,
  HttpMethod,
  ViewSetClass,
  ViewSetContext,
  ViewSetMixinConstructor,
  ViewSetMixinStatic,
} from "./viewset.ts";

// ============================================================================
// Model ViewSet
// ============================================================================

export {
  // Mixins
  CreateModelMixin,
  DestroyModelMixin,
  // Base generic model viewset
  GenericViewSet,
  ListModelMixin,
  // Main class
  ModelViewSet,
  // Errors
  NotFoundError,
  // Utilities
  parseRequestData,
  // Read-only variant
  ReadOnlyModelViewSet,
  RetrieveModelMixin,
  UpdateModelMixin,
} from "./model_viewset.ts";

export type {
  CreateMixin,
  DestroyMixin,
  ListMixin,
  ModelWithManager,
  RetrieveMixin,
  SerializerClass,
  UpdateMixin,
} from "./model_viewset.ts";
