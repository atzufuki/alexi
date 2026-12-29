/**
 * Worker urls.ts template generator
 *
 * @module @alexi/create/templates/unified/workers/urls_ts
 */

/**
 * Generate workers/<name>/urls.ts content
 */
export function generateWorkerUrlsTs(name: string): string {
  return `/**
 * ${toPascalCase(name)} Worker URL Configuration
 *
 * URL patterns for the Service Worker context.
 *
 * @module ${name}/workers/${name}/urls
 */

import { path } from "@alexi/core/urls";
import {
  HomeView,
  PostListView,
  PostDetailView,
  PostCreateView,
  PostPublishView,
  PostDeleteView,
} from "./views.ts";

export const urlpatterns = [
  path("", HomeView.asView(), { name: "home" }),
  path("posts/", PostListView.asView(), { name: "post-list" }),
  path("posts/new/", PostCreateView.asView(), { name: "post-create" }),
  path("posts/:id/", PostDetailView.asView(), { name: "post-detail" }),
  path("posts/:id/publish/", PostPublishView.asView(), { name: "post-publish" }),
  path("posts/:id/delete/", PostDeleteView.asView(), { name: "post-delete" }),
];
`;
}

/**
 * Convert kebab-case to PascalCase
 */
function toPascalCase(str: string): string {
  return str
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
}
