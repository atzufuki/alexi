/**
 * Unified urls.ts template generator
 *
 * @module @alexi/create/templates/unified/urls_ts
 */

/**
 * Generate urls.ts content for the unified app
 */
export function generateUrlsTs(name: string): string {
  return `/**
 * ${toPascalCase(name)} URL Configuration
 *
 * @module ${name}/urls
 */

import { include, path } from "@alexi/core/urls";
import { DefaultRouter } from "@alexi/restframework";
import { PostViewSet } from "@${name}/viewsets.ts";
import {
  HomeView,
  PostCreateView,
  PostDeleteView,
  PostDetailView,
  PostListView,
  PostPublishView,
  healthView,
} from "@${name}/views.ts";

// Create router and register viewsets
const router = new DefaultRouter();
router.register("posts", PostViewSet);

// API patterns
const apiPatterns = [
  // Health check endpoint
  path("health/", healthView),
  // Post endpoints from router
  ...router.urls,
];

// Application URL patterns (included by project/urls.ts)
export const urlpatterns = [
  path("", HomeView.asView()),
  path("posts/", PostListView.asView()),
  path("posts/new/", PostCreateView.asView()),
  path("posts/:id/", PostDetailView.asView()),
  path("posts/:id/publish/", PostPublishView.asView()),
  path("posts/:id/delete/", PostDeleteView.asView()),
  path("api/", include(apiPatterns)),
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
