/**
 * Class-based API views and model mixins for Alexi REST Framework.
 *
 * @module @alexi/restframework/views
 */

export { APIView } from "./api_view.ts";
export type {
  ActionType,
  APIViewContext,
  HttpMethod,
  ViewSetContext,
} from "./api_view.ts";

export { GenericAPIView } from "./generic_api_view.ts";
export type { ModelWithManager, SerializerClass } from "./generic_api_view.ts";

export {
  CreateAPIView,
  CreateModelMixin,
  DestroyAPIView,
  DestroyModelMixin,
  ListAPIView,
  ListCreateAPIView,
  ListModelMixin,
  RetrieveAPIView,
  RetrieveDestroyAPIView,
  RetrieveModelMixin,
  RetrieveUpdateAPIView,
  RetrieveUpdateDestroyAPIView,
  UpdateAPIView,
  UpdateModelMixin,
} from "./mixins.ts";

export type {
  CreateMixin,
  DestroyMixin,
  GenericViewConstructor,
  ListMixin,
  MixinConstructor,
  RetrieveMixin,
  UpdateMixin,
} from "./mixins.ts";
