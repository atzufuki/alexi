/**
 * Django-style testing utilities for Alexi (`@alexi/core/test`).
 *
 * Provides an ergonomic in-process {@link TestClient} with persistent cookies,
 * automatic CSRF handling (with opt-in `enforceCsrfChecks`), redirect following,
 * authentication helpers (`forceLogin`, `forceAuthenticate`, `logout`),
 * temporary settings overrides ({@link overrideSettings}), and response
 * assertion helpers ({@link assertStatus}, {@link assertRedirects},
 * {@link assertContains}, {@link assertNotContains}).
 *
 * 100% pure TypeScript — zero FFI/npm dependencies, zero top-level `await`.
 *
 * @module @alexi/core/test
 *
 * @example Basic integration test
 * ```ts
 * import { Application } from "@alexi/core";
 * import { path } from "@alexi/core/urls";
 * import {
 *   assertContains,
 *   assertRedirects,
 *   assertStatus,
 *   overrideSettings,
 *   TestClient,
 * } from "@alexi/core/test";
 *
 * const app = new Application({
 *   urls: [
 *     path("hello/", () => new Response("Hello, Alexi!")),
 *     path("old/", () => Response.redirect("http://testserver/hello/", 302)),
 *   ],
 * });
 *
 * const client = new TestClient(app);
 * const res = await client.get("/hello/");
 * assertStatus(res, 200);
 * await assertContains(res, "Hello, Alexi!");
 *
 * const redir = await client.get("/old/");
 * assertRedirects(redir, "/hello/");
 * ```
 */

// Test client & response
export { TestClient, TestResponse } from "./client.ts";
export type {
  ForceLoginOptions,
  ForceLoginUser,
  FormFieldValue,
  MultipartFieldValue,
  QueryParamValue,
  TestClientOptions,
  TestClientTarget,
  TestRequestOptions,
} from "./client.ts";

// Cookie jar
export { CookieJar } from "./cookies.ts";
export type { SetCookieOptions, StoredCookie } from "./cookies.ts";

// Settings override helper
export { overrideSettings } from "./settings.ts";

// Response assertion helpers
export {
  assertContains,
  AssertionError,
  assertNotContains,
  assertRedirects,
  assertStatus,
} from "./assertions.ts";
export type { AssertContainsOptions, RedirectStep } from "./assertions.ts";
