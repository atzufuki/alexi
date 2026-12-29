/**
 * Alexi Views - Class-Based Views
 *
 * Re-exports all class-based view classes and types.
 *
 * @module @alexi/core/views
 */

// Base infrastructure
export { ContextMixin, TemplateResponseMixin, View } from "./base.ts";
export type { ViewFunction } from "./base.ts";

// Display & redirect views
export { TemplateView } from "./template_view.ts";
export { RedirectView } from "./redirect_view.ts";
export { DetailView, SingleObjectMixin } from "./detail_view.ts";
export { ListView, MultipleObjectMixin } from "./list_view.ts";
export type { Page, PaginatorInfo } from "./list_view.ts";

// Editing views
export {
  CreateView,
  DeleteView,
  FormMixin,
  FormView,
  ModelFormMixin,
  UpdateView,
} from "./edit.ts";
export type { FormClass, ModelFormClass } from "./edit.ts";

// Real-time views
export { WebSocketView } from "./websocket_view.ts";
export type {
  WebSocketContext,
  WebSocketUpgradeOptions,
  WebSocketUpgradeResult,
} from "./websocket_view.ts";
