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
  path("", HomeView.as_view(), { name: "home" }),
  path("posts/", PostListView.as_view(), { name: "post-list" }),
  path("posts/new/", PostCreateView.as_view(), { name: "post-create" }),
  path("posts/:id/", PostDetailView.as_view(), { name: "post-detail" }),
  path("posts/:id/publish/", PostPublishView.as_view(), { name: "post-publish" }),
  path("posts/:id/delete/", PostDeleteView.as_view(), { name: "post-delete" }),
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
