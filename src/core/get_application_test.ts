/**
 * getWorkerApplication / DEFAULT_FILE_STORAGE tests
 *
 * Verifies that `getWorkerApplication()` wires a `DEFAULT_FILE_STORAGE`
 * backend into `setStorage()` so that `getStorage()` is available after
 * application startup.
 *
 * @module @alexi/core/get_application_test
 */

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import {
  getStorage,
  isStorageInitialized,
  resetStorage,
} from "./storage/mod.ts";
import { MemoryStorage } from "./storage/backends/memory.ts";
import { getHttpApplication, getWorkerApplication } from "./get_application.ts";
import { conf, isSettingsConfigured, resetSettings } from "./conf.ts";

Deno.test({
  name: "getWorkerApplication: wires DEFAULT_FILE_STORAGE on startup",
  async fn() {
    resetStorage();

    const storage = new MemoryStorage();
    await getWorkerApplication({
      DEFAULT_FILE_STORAGE: storage,
    });

    assertEquals(isStorageInitialized(), true);
    assertEquals(getStorage(), storage);

    // Cleanup
    resetStorage();
  },
});

Deno.test({
  name:
    "getWorkerApplication: skips storage setup when DEFAULT_FILE_STORAGE is absent",
  async fn() {
    resetStorage();

    await getWorkerApplication({});

    assertEquals(isStorageInitialized(), false);

    // Cleanup
    resetStorage();
  },
});

Deno.test({
  name:
    "getHttpApplication: bootstraps from ALEXI_SETTINGS_MODULE when conf is not configured",
  async fn() {
    const prevEnv = Deno.env.get("ALEXI_SETTINGS_MODULE");
    const tmpDir = await Deno.makeTempDir();
    const settingsPath = `${tmpDir}/settings.ts`;

    await Deno.writeTextFile(
      settingsPath,
      `
export const DEBUG = true;
export const SECRET_KEY = "env-bootstrapped-secret";
export const ROOT_URLCONF = [
  {
    pattern: "ping/",
    view: () => new Response("pong"),
  },
];
`,
    );

    resetSettings();
    Deno.env.set("ALEXI_SETTINGS_MODULE", settingsPath);

    try {
      const app = await getHttpApplication();
      assertEquals(isSettingsConfigured(), true);
      assertEquals(conf.SECRET_KEY, "env-bootstrapped-secret");

      const res = await app.handler(new Request("http://localhost/ping/"));
      assertEquals(res.status, 200);
      assertEquals(await res.text(), "pong");
    } finally {
      resetSettings();
      if (prevEnv !== undefined) {
        Deno.env.set("ALEXI_SETTINGS_MODULE", prevEnv);
      } else {
        Deno.env.delete("ALEXI_SETTINGS_MODULE");
      }
      await Deno.remove(tmpDir, { recursive: true });
    }
  },
});

Deno.test({
  name: "getHttpApplication: accepts explicit settings object directly",
  async fn() {
    resetSettings();

    try {
      const app = await getHttpApplication({
        DEBUG: false,
        SECRET_KEY: "explicit-secret",
        ROOT_URLCONF: [
          {
            pattern: "health/",
            view: () => new Response("ok"),
          },
        ],
      });

      assertEquals(isSettingsConfigured(), true);
      assertEquals(conf.SECRET_KEY, "explicit-secret");

      const res = await app.handler(new Request("http://localhost/health/"));
      assertEquals(res.status, 200);
      assertEquals(await res.text(), "ok");
    } finally {
      resetSettings();
    }
  },
});

Deno.test({
  name:
    "getHttpApplication: throws actionable error when unconfigured and ALEXI_SETTINGS_MODULE is unset",
  async fn() {
    const prevEnv = Deno.env.get("ALEXI_SETTINGS_MODULE");
    resetSettings();
    Deno.env.delete("ALEXI_SETTINGS_MODULE");

    try {
      const err = await assertRejects(
        () => getHttpApplication(),
        Error,
      );
      assertStringIncludes(err.message, "ALEXI_SETTINGS_MODULE");
    } finally {
      resetSettings();
      if (prevEnv !== undefined) {
        Deno.env.set("ALEXI_SETTINGS_MODULE", prevEnv);
      }
    }
  },
});
