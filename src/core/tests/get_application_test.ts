/**
 * Tests for _buildApplication() INSTALLED_APPS processing
 *
 * @module @alexi/core/tests/get_application
 */

import {
  assertEquals,
  assertExists,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { getWorkerApplication } from "../get_application.ts";
import { apps } from "../apps/mod.ts";
import { globalAppDirectoriesFinder } from "../staticfiles/finders.ts";
import {
  globalChainLoader,
  globalFilesystemLoader,
  templateRegistry,
} from "../views/mod.ts";
import type { AppConfig } from "../apps/mod.ts";

// =============================================================================
// Helpers
// =============================================================================

/** Drain the globalFilesystemLoader dirs after each test by replacing with empty. */
function clearFilesystemLoaderDirs(): void {
  // Access internal dirs via type cast for test isolation
  (globalFilesystemLoader as unknown as { dirs: string[] }).dirs.length = 0;
}

// =============================================================================
// Tests
// =============================================================================

Deno.test("getWorkerApplication: returns Application with no INSTALLED_APPS", async () => {
  const app = await getWorkerApplication({});
  assertExists(app);
  assertExists(app.handler);
});

Deno.test(
  "getWorkerApplication: calls ready() on each installed app",
  async () => {
    apps.clear();
    const called: string[] = [];

    const appA: AppConfig = {
      name: "test-app-a",
      ready() {
        called.push("a");
      },
    };
    const appB: AppConfig = {
      name: "test-app-b",
      async ready() {
        called.push("b");
      },
    };

    await getWorkerApplication({ INSTALLED_APPS: [appA, appB] });

    assertEquals(called, ["a", "b"]);
    apps.clear();
  },
);

Deno.test(
  "getWorkerApplication: registers template dirs when APP_DIRS is true",
  async () => {
    apps.clear();
    clearFilesystemLoaderDirs();

    const app: AppConfig = {
      name: "test-app-template",
      appPath: "/fake/path/to/my-app",
    };

    await getWorkerApplication({
      INSTALLED_APPS: [app],
      TEMPLATES: [{ APP_DIRS: true }],
    });

    const dirs = (globalFilesystemLoader as unknown as { dirs: string[] }).dirs;
    assertEquals(
      dirs.some((d) => d.endsWith("my-app/templates")),
      true,
    );

    clearFilesystemLoaderDirs();
    apps.clear();
  },
);

Deno.test(
  "getWorkerApplication: registers TEMPLATES[0].DIRS entries",
  async () => {
    apps.clear();
    clearFilesystemLoaderDirs();

    await getWorkerApplication({
      INSTALLED_APPS: [],
      TEMPLATES: [{ DIRS: ["/custom/templates"] }],
    });

    const dirs = (globalFilesystemLoader as unknown as { dirs: string[] }).dirs;
    assertEquals(dirs.includes("/custom/templates"), true);

    clearFilesystemLoaderDirs();
    apps.clear();
  },
);

Deno.test(
  "getWorkerApplication: skips template dir registration when APP_DIRS is false",
  async () => {
    apps.clear();
    clearFilesystemLoaderDirs();

    const app: AppConfig = {
      name: "test-app-no-dirs",
      appPath: "/some/path",
    };

    await getWorkerApplication({
      INSTALLED_APPS: [app],
      TEMPLATES: [{ APP_DIRS: false }],
    });

    const dirs = (globalFilesystemLoader as unknown as { dirs: string[] }).dirs;
    assertEquals(dirs.length, 0);

    clearFilesystemLoaderDirs();
    apps.clear();
  },
);

Deno.test(
  "getWorkerApplication: registers installed apps in AppRegistry and globalAppDirectoriesFinder",
  async () => {
    apps.clear();
    const app: AppConfig = {
      name: "registry-test-app",
      appPath: "/registry/path",
    };

    await getWorkerApplication({ INSTALLED_APPS: [app] });

    assertEquals(apps.isInstalled("registry-test-app"), true);
    assertEquals(
      apps.getAppConfig("registry-test-app")?.appPath,
      "/registry/path",
    );
    assertEquals(apps.ready, true);
    assertExists(globalAppDirectoriesFinder);
    apps.clear();
  },
);

Deno.test(
  "getWorkerApplication: resolves file:// appPath for template dir registration",
  async () => {
    apps.clear();
    clearFilesystemLoaderDirs();

    const appPath = new URL("./", import.meta.url).href; // file:// URL

    const app: AppConfig = {
      name: "fileurl-app",
      appPath,
    };

    await getWorkerApplication({
      INSTALLED_APPS: [app],
      TEMPLATES: [{ APP_DIRS: true }],
    });

    const dirs = (globalFilesystemLoader as unknown as { dirs: string[] }).dirs;
    assertEquals(
      dirs.some((d) => d.endsWith("/templates")),
      true,
    );
    // Should NOT contain "file://" in the path
    assertEquals(dirs.every((d) => !d.startsWith("file://")), true);

    clearFilesystemLoaderDirs();
    apps.clear();
  },
);
