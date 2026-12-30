/**
 * Scaffold Tests for @alexi/create
 *
 * Tests that project scaffolding creates the correct directory structure
 * and files for the unified app layout. These tests run without starting
 * servers or browser.
 *
 * @module @alexi/create/tests/scaffold_test
 */

import { assertEquals, assertExists } from "jsr:@std/assert@1";
import { generateDenoJsonc } from "../templates/root/deno_jsonc.ts";
import { generateManageTs } from "../templates/root/manage_ts.ts";
import { VERSION } from "../version.ts";
import {
  cleanupTempDir,
  cleanupTestProject,
  createTempDir,
  createTestProject,
  generateProjectName,
  type ScaffoldedProject,
  TEST_OPTIONS,
} from "./e2e_utils.ts";

// =============================================================================
// Scaffold Test Suite
// =============================================================================

Deno.test({
  name: "Scaffold Tests (--template posts)",
  ...TEST_OPTIONS,
  async fn(t) {
    let tempDir: string;
    let project: ScaffoldedProject;

    // Setup: Create temp directory and project
    await t.step("setup: create temp directory", async () => {
      tempDir = await createTempDir();
      assertExists(tempDir, "Temp directory should be created");
    });

    await t.step(
      "create project with @alexi/create --template posts",
      async () => {
        const projectName = generateProjectName();
        project = await createTestProject(projectName, tempDir, {
          template: "posts",
        });

        assertExists(project.path, "Project path should exist");
        assertEquals(project.name, projectName, "Project name should match");
      },
    );

    // ==========================================================================
    // Directory Structure Tests
    // ==========================================================================

    await t.step("creates root directory structure", async () => {
      const expectedDirs = [
        ".zed",
        "project",
        "src",
        `src/${project.name}`,
        `src/${project.name}/tests`,
        `src/${project.name}/migrations`,
        `src/${project.name}/static/${project.name}`,
        `src/${project.name}/assets/${project.name}`,
        `src/${project.name}/workers/${project.name}`,
        `src/${project.name}/templates/${project.name}`,
      ];

      for (const dir of expectedDirs) {
        const fullPath = `${project.path}/${dir}`;
        try {
          const stat = await Deno.stat(fullPath);
          assertEquals(stat.isDirectory, true, `${dir} should be a directory`);
        } catch {
          throw new Error(`Directory ${dir} does not exist`);
        }
      }
    });

    // ==========================================================================
    // Root Files Tests
    // ==========================================================================

    await t.step("creates root files", async () => {
      const expectedFiles = [
        "deno.jsonc",
        "manage.ts",
        ".gitignore",
        ".zed/settings.json",
        "README.md",
        "project/http.ts",
        "project/urls.ts",
      ];

      for (const file of expectedFiles) {
        const fullPath = `${project.path}/${file}`;
        try {
          const stat = await Deno.stat(fullPath);
          assertEquals(stat.isFile, true, `${file} should be a file`);
        } catch {
          throw new Error(`File ${file} does not exist`);
        }
      }

      for (const dropped of ["project/webui.ts", "project/capacitor.ts"]) {
        await assertPathNotFound(
          `${project.path}/${dropped}`,
          `Posts template must NOT create ${dropped}`,
        );
      }
    });

    await t.step(
      "generates valid .zed/settings.json for Deno LSP",
      async () => {
        await assertValidZedSettings(project.path);
      },
    );

    await t.step("deno.jsonc contains project name", async () => {
      const content = await Deno.readTextFile(`${project.path}/deno.jsonc`);
      assertEquals(
        content.includes(project.name),
        true,
        "deno.jsonc should contain project name",
      );
    });

    await t.step(
      "deno.jsonc has required tasks and drops webui/capacitor",
      async () => {
        const content = await Deno.readTextFile(`${project.path}/deno.jsonc`);
        const config = JSON.parse(content);
        const requiredTasks = [
          "dev",
          "serve",
          "test",
          "bundle",
          "collectstatic",
        ];

        for (const task of requiredTasks) {
          assertEquals(
            task in config.tasks,
            true,
            `deno.jsonc should have ${task} task`,
          );
        }

        for (
          const droppedTask of [
            "webui",
            "build:webui",
            "mobile:sync",
            "mobile:ios",
            "mobile:android",
          ]
        ) {
          assertEquals(
            droppedTask in config.tasks,
            false,
            `deno.jsonc must NOT define ${droppedTask} task`,
          );
        }

        assertEquals(
          "@alexi/webui" in config.imports,
          false,
          "deno.jsonc must NOT import @alexi/webui",
        );
        assertEquals(
          "@alexi/capacitor" in config.imports,
          false,
          "deno.jsonc must NOT import @alexi/capacitor",
        );
      },
    );

    await t.step("deno.jsonc has unified import map entries", async () => {
      const content = await Deno.readTextFile(`${project.path}/deno.jsonc`);
      const config = JSON.parse(content);

      // Check app import entries
      assertEquals(
        `@${project.name}/` in config.imports,
        true,
        `should have @${project.name}/ import`,
      );
      assertEquals(
        `@${project.name}/workers` in config.imports,
        true,
        `should have @${project.name}/workers import`,
      );
      assertEquals(
        `@${project.name}/workers/urls` in config.imports,
        true,
        `should have @${project.name}/workers/urls import`,
      );
    });

    // ==========================================================================
    // Project Settings Tests
    // ==========================================================================

    await t.step("creates single project settings file", async () => {
      const fullPath = `${project.path}/project/settings.ts`;
      try {
        const stat = await Deno.stat(fullPath);
        assertEquals(stat.isFile, true, "project/settings.ts should be a file");
      } catch {
        throw new Error("Settings file project/settings.ts does not exist");
      }
    });

    await t.step("settings.ts contains all required exports", async () => {
      const content = await Deno.readTextFile(
        `${project.path}/project/settings.ts`,
      );
      const requiredExports = [
        "DATABASES",
        "STORAGES",
        "INSTALLED_APPS",
        "ROOT_URLCONF",
        "DEFAULT_HOST",
        "DEFAULT_PORT",
        "STATIC_URL",
        "CORS_ORIGINS",
        "MIDDLEWARE",
        "ASSETFILES_DIRS",
        "STATICFILES_DIRS",
        "MEDIA_ROOT",
        "MEDIA_URL",
        "mediaFilesMiddleware",
      ];

      for (const exp of requiredExports) {
        assertEquals(
          content.includes(exp),
          true,
          `settings.ts should contain ${exp}`,
        );
      }
      assertEquals(
        content.includes('import("./urls.ts")'),
        true,
        "settings.ts ROOT_URLCONF should import ./urls.ts",
      );
    });

    await t.step(
      "project/urls.ts mounts admin and includes app urls",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/project/urls.ts`,
        );
        assertEquals(
          content.includes('path("admin/", include(adminSite.urls))'),
          true,
          "project/urls.ts should mount adminSite.urls at admin/",
        );
        assertEquals(
          content.includes(`@${project.name}/urls.ts`),
          true,
          "project/urls.ts should include app urls",
        );
      },
    );

    await t.step(
      "manage.ts uses alexiManagementCommands and dynamic VERSION",
      async () => {
        const content = await Deno.readTextFile(`${project.path}/manage.ts`);
        assertEquals(
          content.includes("alexiManagementCommands"),
          true,
          "manage.ts should use camelCase alexiManagementCommands",
        );
        assertEquals(
          content.includes("v0.8.0"),
          false,
          "manage.ts must NOT hardcode v0.8.0",
        );
        assertEquals(
          content.includes(`v${VERSION}`),
          true,
          `manage.ts should include dynamic version v${VERSION}`,
        );
        // Direct generator check with custom version
        const custom = generateManageTs("0.60.0");
        assertEquals(custom.includes("Alexi Framework v0.60.0"), true);
      },
    );

    await t.step(
      "project/http.ts statically imports defaultSettings for deno desktop / deno compile",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/project/http.ts`,
        );
        assertEquals(
          content.includes('import * as defaultSettings from "./settings.ts";'),
          true,
          "project/http.ts should statically import defaultSettings from ./settings.ts",
        );
        assertEquals(
          content.includes('await import("./settings.ts")'),
          false,
          "project/http.ts must NOT dynamically import ./settings.ts",
        );
        assertEquals(
          content.includes("isSettingsConfigured()"),
          true,
          "project/http.ts should still respect isSettingsConfigured()",
        );
        assertEquals(
          content.includes('Deno.env.get("ALEXI_SETTINGS_MODULE")'),
          true,
          "project/http.ts should still respect ALEXI_SETTINGS_MODULE",
        );
        assertEquals(
          content.includes("getHttpApplication(defaultSettings)"),
          true,
          "project/http.ts should pass defaultSettings to getHttpApplication()",
        );
      },
    );

    await t.step("creates production.ts settings file", async () => {
      const fullPath = `${project.path}/project/production.ts`;
      try {
        const stat = await Deno.stat(fullPath);
        assertEquals(
          stat.isFile,
          true,
          "project/production.ts should be a file",
        );
      } catch {
        throw new Error("Settings file project/production.ts does not exist");
      }
    });

    await t.step("production.ts contains required exports", async () => {
      const content = await Deno.readTextFile(
        `${project.path}/project/production.ts`,
      );
      const requiredExports = [
        "DEBUG",
        "SECRET_KEY",
        "DATABASES",
        "DENO_KV_URL",
      ];

      for (const exp of requiredExports) {
        assertEquals(
          content.includes(exp),
          true,
          `production.ts should contain ${exp}`,
        );
      }
    });

    await t.step("does NOT create old settings files", async () => {
      const oldFiles = [
        "project/web.settings.ts",
        "project/ui.settings.ts",
        "project/desktop.settings.ts",
      ];

      for (const file of oldFiles) {
        const fullPath = `${project.path}/${file}`;
        try {
          await Deno.stat(fullPath);
          throw new Error(`Old settings file ${file} should NOT exist`);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) {
            throw error;
          }
          // NotFound is expected — file correctly does not exist
        }
      }
    });

    await t.step("generateDenoJsonc produces correct Alexi versions", () => {
      // Test the template generator directly (before e2e patching replaces
      // JSR specifiers with file:// URLs)
      for (const template of ["minimal", "api", "posts"] as const) {
        const raw = generateDenoJsonc("test-app", "1.2.3", template);
        const config = JSON.parse(raw);

        // Should not contain old hardcoded 0.18
        assertEquals(
          raw.includes("@^0.18"),
          false,
          `(${template}) should not contain old hardcoded @^0.18 versions`,
        );

        // All @alexi/* imports should use ^1.2.3
        const alexiImports = Object.entries(config.imports).filter(
          ([key]) => key.startsWith("@alexi/"),
        );
        assertEquals(
          alexiImports.length > 0,
          true,
          `(${template}) should have @alexi/* imports`,
        );

        for (const [key, value] of alexiImports) {
          assertEquals(
            (value as string).includes("@^1.2.3"),
            true,
            `(${template}) ${key} should use version @^1.2.3, got ${value}`,
          );
        }
      }
    });

    await t.step("deno.jsonc has @alexi/core/management import", async () => {
      const content = await Deno.readTextFile(`${project.path}/deno.jsonc`);
      const config = JSON.parse(content);

      assertEquals(
        "@alexi/core/management" in config.imports,
        true,
        "should have @alexi/core/management import",
      );
    });

    await t.step(
      "deno.jsonc tasks use --settings ./project/settings.ts",
      async () => {
        const content = await Deno.readTextFile(`${project.path}/deno.jsonc`);

        assertEquals(
          content.includes("--settings ./project/settings.ts"),
          true,
          "tasks should use --settings ./project/settings.ts",
        );
        assertEquals(
          content.includes("--settings web"),
          false,
          "tasks should not use old --settings web convention",
        );
      },
    );

    await t.step(
      "deno.jsonc serve task references project/http.ts",
      async () => {
        const content = await Deno.readTextFile(`${project.path}/deno.jsonc`);
        assertEquals(
          content.includes("project/http.ts"),
          true,
          "serve task should reference project/http.ts",
        );
      },
    );

    await t.step(
      "project/http.ts auto-bootstraps settings for deno serve",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/project/http.ts`,
        );
        assertEquals(
          content.includes("getHttpApplication"),
          true,
          "project/http.ts should call getHttpApplication",
        );
        assertEquals(
          content.includes("ALEXI_SETTINGS_MODULE"),
          true,
          "project/http.ts should respect ALEXI_SETTINGS_MODULE",
        );
        assertEquals(
          content.includes("./settings.ts"),
          true,
          "project/http.ts should fall back to ./settings.ts for zero-config deno serve",
        );
      },
    );

    await t.step("http.ts is NOT generated at project root", async () => {
      const fullPath = `${project.path}/http.ts`;
      try {
        await Deno.stat(fullPath);
        throw new Error("http.ts should NOT exist at project root");
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) {
          throw error;
        }
        // NotFound is expected — file correctly does not exist at root
      }
    });

    // ==========================================================================
    // Unified App — Server-side Files
    // ==========================================================================

    await t.step("creates unified app server-side files", async () => {
      const appFiles = [
        `src/${project.name}/mod.ts`,
        `src/${project.name}/models.ts`,
        `src/${project.name}/serializers.ts`,
        `src/${project.name}/viewsets.ts`,
        `src/${project.name}/urls.ts`,
        `src/${project.name}/views.ts`,
        `src/${project.name}/tests/post_test.ts`,
        `src/${project.name}/migrations/0001_init.ts`,
      ];

      for (const file of appFiles) {
        const fullPath = `${project.path}/${file}`;
        try {
          const stat = await Deno.stat(fullPath);
          assertEquals(stat.isFile, true, `${file} should be a file`);
        } catch {
          throw new Error(`App file ${file} does not exist`);
        }
      }
    });

    await t.step("models.ts defines PostModel", async () => {
      const content = await Deno.readTextFile(
        `${project.path}/src/${project.name}/models.ts`,
      );
      assertEquals(
        content.includes("PostModel"),
        true,
        "models.ts should define PostModel",
      );
      assertEquals(
        content.includes("class PostModel extends Model"),
        true,
        "PostModel should extend Model",
      );
    });

    await t.step("models.ts imports from @alexi/core/db", async () => {
      const content = await Deno.readTextFile(
        `${project.path}/src/${project.name}/models.ts`,
      );
      assertEquals(
        content.includes("@alexi/core/db"),
        true,
        "models.ts should import from @alexi/core/db",
      );
    });

    await t.step(
      "urls.ts includes root route with HomeView.asView()",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/src/${project.name}/urls.ts`,
        );
        assertEquals(
          content.includes("HomeView"),
          true,
          "urls.ts should import and use HomeView",
        );
        assertEquals(
          content.includes('path("", HomeView.asView())'),
          true,
          'urls.ts should have path("", HomeView.asView()) for the root route',
        );
        assertEquals(
          content.includes("as_view"),
          false,
          "urls.ts must use camelCase asView() instead of as_view()",
        );
        assertEquals(
          content.includes("uploadsView"),
          false,
          "urls.ts must NOT wire unsafe uploadsView (uses MediaFilesMiddleware instead)",
        );
      },
    );

    await t.step(
      "serializers.ts, viewsets.ts, and 0001_init.ts follow Alexi 0.60+ conventions",
      async () => {
        const serializers = await Deno.readTextFile(
          `${project.path}/src/${project.name}/serializers.ts`,
        );
        assertEquals(
          serializers.includes("static override meta ="),
          true,
          "serializers.ts should use camelCase static override meta",
        );

        const viewsets = await Deno.readTextFile(
          `${project.path}/src/${project.name}/viewsets.ts`,
        );
        assertEquals(
          viewsets.includes("serializerClass = PostSerializer"),
          true,
          "viewsets.ts should use camelCase serializerClass",
        );
        assertEquals(
          viewsets.includes("serializer_class"),
          false,
          "viewsets.ts must NOT use snake_case serializer_class",
        );

        const migration = await Deno.readTextFile(
          `${project.path}/src/${project.name}/migrations/0001_init.ts`,
        );
        assertEquals(
          migration.includes("extends Migration"),
          true,
          "0001_init.ts must be a valid Migration subclass",
        );
        assertEquals(
          migration.includes("@alexi/core/db/migrations"),
          true,
          "0001_init.ts must import Migration from @alexi/core/db/migrations",
        );
        assertEquals(
          migration.includes("async forwards("),
          true,
          "0001_init.ts must implement forwards()",
        );
        assertEquals(
          migration.includes("../models.ts"),
          false,
          "0001_init.ts must define snapshot models instead of importing live ../models.ts",
        );
        assertEquals(
          migration.includes("AbstractUser"),
          false,
          "0001_init.ts must be self-contained and not depend on live AbstractUser",
        );
        assertEquals(
          migration.includes("class UserModel extends Model"),
          true,
          "0001_init.ts must define a UserModel snapshot extending Model",
        );
        assertEquals(
          migration.includes("class PostModel extends Model"),
          true,
          "0001_init.ts must define a PostModel snapshot extending Model",
        );
      },
    );

    await t.step(
      "views.ts does NOT generate unsafe uploadsView",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/src/${project.name}/views.ts`,
        );
        assertEquals(
          content.includes("uploadsView"),
          false,
          "views.ts must NOT define unsafe uploadsView",
        );
      },
    );

    // ==========================================================================
    // Unified App — Static Files
    // ==========================================================================

    // ==========================================================================
    // Unified App — Assets (Frontend)
    // ==========================================================================

    await t.step("creates assets entry point", async () => {
      const filePath =
        `${project.path}/src/${project.name}/assets/${project.name}/${project.name}.ts`;
      const stat = await Deno.stat(filePath);
      assertEquals(
        stat.isFile,
        true,
        `assets/${project.name}.ts should be a file`,
      );
    });

    // ==========================================================================
    // Unified App — Workers (Service Worker)
    // ==========================================================================

    await t.step("creates worker files", async () => {
      const workerFiles = [
        `src/${project.name}/workers/${project.name}/worker.ts`,
        `src/${project.name}/workers/${project.name}/models.ts`,
        `src/${project.name}/workers/${project.name}/endpoints.ts`,
        `src/${project.name}/workers/${project.name}/settings.ts`,
        `src/${project.name}/workers/${project.name}/urls.ts`,
        `src/${project.name}/workers/${project.name}/views.ts`,
        `src/${project.name}/templates/${project.name}/base.html`,
        `src/${project.name}/templates/${project.name}/index.html`,
        `src/${project.name}/templates/${project.name}/post_list.html`,
        `src/${project.name}/templates/${project.name}/post_form.html`,
        `src/${project.name}/templates/${project.name}/post_detail.html`,
      ];

      for (const file of workerFiles) {
        const fullPath = `${project.path}/${file}`;
        try {
          const stat = await Deno.stat(fullPath);
          assertEquals(stat.isFile, true, `${file} should be a file`);
        } catch {
          throw new Error(`Worker file ${file} does not exist`);
        }
      }
    });

    await t.step(
      "settings.ts defines ASSETFILES_DIRS with worker and asset entry points",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/project/settings.ts`,
        );
        assertEquals(
          content.includes("ASSETFILES_DIRS"),
          true,
          "settings.ts should define ASSETFILES_DIRS",
        );
        assertEquals(
          content.includes("worker.ts"),
          true,
          "settings.ts ASSETFILES_DIRS should include worker.ts entry point",
        );
        assertEquals(
          content.includes(`${project.name}.ts`),
          true,
          `settings.ts ASSETFILES_DIRS should include ${project.name}.ts entry point`,
        );
      },
    );

    await t.step("worker.ts sets up Service Worker", async () => {
      const content = await Deno.readTextFile(
        `${project.path}/src/${project.name}/workers/${project.name}/worker.ts`,
      );
      assertEquals(
        content.includes("ServiceWorkerGlobalScope"),
        true,
        "worker.ts should declare ServiceWorkerGlobalScope",
      );
      assertEquals(
        content.includes("install"),
        true,
        "worker.ts should handle install event",
      );
      assertEquals(
        content.includes("fetch"),
        true,
        "worker.ts should handle fetch event",
      );
    });

    await t.step(
      "base.html uses {% static %} and registers Service Worker with root scope",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/src/${project.name}/templates/${project.name}/base.html`,
        );
        assertEquals(
          content.includes("{% load static %}"),
          true,
          "base.html should load static template tag library",
        );
        assertEquals(
          content.includes(`{% static '${project.name}/${project.name}.js' %}`),
          true,
          "base.html should reference frontend JS bundle via {% static %}",
        );
        assertEquals(
          content.includes(`{% static '${project.name}/worker.js' %}`),
          true,
          "base.html should reference worker.js via {% static %}",
        );
        assertEquals(
          content.includes('scope: "/"'),
          true,
          'base.html should register Service Worker with { scope: "/" }',
        );
      },
    );

    await t.step(
      "deno check passes on server, browser, and worker entrypoints (#565)",
      async () => {
        const entrypoints = [
          "manage.ts",
          "project/http.ts",
          "project/settings.ts",
          `src/${project.name}/assets/${project.name}/${project.name}.ts`,
          `src/${project.name}/workers/${project.name}/worker.ts`,
        ];

        const cmd = new Deno.Command(Deno.execPath(), {
          args: ["check", ...entrypoints],
          cwd: project.path,
          stdout: "piped",
          stderr: "piped",
        });
        const out = await cmd.output();
        const stderr = new TextDecoder().decode(out.stderr);
        const stdout = new TextDecoder().decode(out.stdout);
        assertEquals(
          out.success,
          true,
          `deno check failed on scaffolded posts project:\nstdout: ${stdout}\nstderr: ${stderr}`,
        );
      },
    );

    await t.step(
      "bundle + collectstatic renders hashed asset URL and serves assets in non-DEBUG mode with SW scope header (#565)",
      async () => {
        const runTask = async (task: string) => {
          const cmd = new Deno.Command(Deno.execPath(), {
            args: ["task", task],
            cwd: project.path,
            stdout: "piped",
            stderr: "piped",
          });
          const out = await cmd.output();
          const stdout = new TextDecoder().decode(out.stdout);
          const stderr = new TextDecoder().decode(out.stderr);
          assertEquals(
            out.success,
            true,
            `deno task ${task} failed:\nstdout: ${stdout}\nstderr: ${stderr}`,
          );
        };

        await runTask("bundle");
        await runTask("collectstatic");

        // Verify hashed bundle and staticfiles.json manifest were collected into ./static/
        const manifestRaw = await Deno.readTextFile(
          `${project.path}/static/staticfiles.json`,
        );
        const manifest = JSON.parse(manifestRaw) as {
          version: number;
          files: Record<string, string>;
        };
        const logicalAsset = `${project.name}/${project.name}.js`;
        const hashedAsset = manifest.files[logicalAsset];
        assertExists(
          hashedAsset,
          `staticfiles.json must contain mapping for ${logicalAsset}`,
        );
        assertEquals(
          hashedAsset !== logicalAsset &&
            hashedAsset.startsWith(`${project.name}/${project.name}-`) &&
            hashedAsset.endsWith(".js"),
          true,
          `Expected hashed asset filename, got: ${hashedAsset}`,
        );

        // Boot app with DEBUG=false (production staticfiles mode) and verify:
        // 1. GET / renders the hashed script URL from {% static %}
        // 2. StaticFilesMiddleware (debug: false) serves hashed JS, logical JS, and worker.js with 200
        // 3. worker.js includes Service-Worker-Allowed: /
        const verifyCmd = new Deno.Command(Deno.execPath(), {
          args: [
            "eval",
            "--unstable-kv",
            `
          import { getHttpApplication } from "@alexi/core";
          import { staticFilesMiddleware } from "@alexi/core/staticfiles";
          import * as settings from "./project/settings.ts";

          const app = await getHttpApplication({
            ...settings,
            DEBUG: false,
            MIDDLEWARE: [
              staticFilesMiddleware({
                installedApps: [],
                appPaths: {},
                staticRoot: settings.STATIC_ROOT,
                staticUrl: settings.STATIC_URL,
                debug: false,
              }),
              ...settings.MIDDLEWARE,
            ],
          });

          const homeRes = await app.handler(new Request("http://localhost:8000/"));
          const homeHtml = await homeRes.text();
          const hashedRes = await app.handler(
            new Request("http://localhost:8000/static/${hashedAsset}"),
          );
          const logicalRes = await app.handler(
            new Request("http://localhost:8000/static/${logicalAsset}"),
          );
          const workerRes = await app.handler(
            new Request("http://localhost:8000/static/${project.name}/worker.js"),
          );

          console.log(JSON.stringify({
            homeStatus: homeRes.status,
            hasHashedScript: homeHtml.includes("/static/${hashedAsset}"),
            hasWorkerRegister: homeHtml.includes("/static/${project.name}/worker.js") && homeHtml.includes('scope: "/"'),
            hashedStatus: hashedRes.status,
            logicalStatus: logicalRes.status,
            workerStatus: workerRes.status,
            workerAllowed: workerRes.headers.get("Service-Worker-Allowed"),
          }));
          Deno.exit(0);
          `,
          ],
          cwd: project.path,
          env: {
            ...Deno.env.toObject(),
            DEBUG: "false",
          },
          stdout: "piped",
          stderr: "piped",
        });

        const verifyOut = await verifyCmd.output();
        const verifyStderr = new TextDecoder().decode(verifyOut.stderr);
        assertEquals(
          verifyOut.success,
          true,
          `Verification eval failed: ${verifyStderr}`,
        );

        const verifyStdout = new TextDecoder().decode(verifyOut.stdout).trim();
        const result = JSON.parse(verifyStdout.split("\n").pop()!);
        assertEquals(result.homeStatus, 200);
        assertEquals(
          result.hasHashedScript,
          true,
          "Rendered HTML must reference hashed JS bundle",
        );
        assertEquals(
          result.hasWorkerRegister,
          true,
          "Rendered HTML must register worker.js with root scope",
        );
        assertEquals(result.hashedStatus, 200);
        assertEquals(result.logicalStatus, 200);
        assertEquals(result.workerStatus, 200);
        assertEquals(result.workerAllowed, "/");
      },
    );

    await t.step("worker endpoints.ts defines PostEndpoint", async () => {
      const content = await Deno.readTextFile(
        `${project.path}/src/${project.name}/workers/${project.name}/endpoints.ts`,
      );
      assertEquals(
        content.includes("PostEndpoint"),
        true,
        "endpoints.ts should define PostEndpoint",
      );
      assertEquals(
        content.includes("class PostEndpoint extends ModelEndpoint"),
        true,
        "PostEndpoint should extend ModelEndpoint",
      );
    });

    await t.step("worker models.ts re-exports PostModel", async () => {
      const content = await Deno.readTextFile(
        `${project.path}/src/${project.name}/workers/${project.name}/models.ts`,
      );
      assertEquals(
        content.includes("PostModel"),
        true,
        "worker models.ts should re-export PostModel",
      );
    });

    await t.step(
      "worker views.ts defines HomeView, PostListView, PostCreateView",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/src/${project.name}/workers/${project.name}/views.ts`,
        );
        assertEquals(
          content.includes("HomeView"),
          true,
          "views.ts should define HomeView",
        );
        assertEquals(
          content.includes("PostListView"),
          true,
          "views.ts should define PostListView",
        );
        assertEquals(
          content.includes("PostCreateView"),
          true,
          "views.ts should define PostCreateView",
        );
      },
    );

    await t.step("worker urls.ts includes posts routes", async () => {
      const content = await Deno.readTextFile(
        `${project.path}/src/${project.name}/workers/${project.name}/urls.ts`,
      );
      assertEquals(
        content.includes("posts/"),
        true,
        "urls.ts should include posts/ route",
      );
      assertEquals(
        content.includes("posts/new/"),
        true,
        "urls.ts should include posts/new/ route",
      );
    });

    await t.step("post_list.html extends base and lists posts", async () => {
      const content = await Deno.readTextFile(
        `${project.path}/src/${project.name}/templates/${project.name}/post_list.html`,
      );
      assertEquals(
        content.includes(`extends "${project.name}/base.html"`),
        true,
        "post_list.html should extend base.html",
      );
      assertEquals(
        content.includes("{% for post in posts %}"),
        true,
        "post_list.html should iterate posts",
      );
    });

    await t.step("post_form.html extends base and has form", async () => {
      const content = await Deno.readTextFile(
        `${project.path}/src/${project.name}/templates/${project.name}/post_form.html`,
      );
      assertEquals(
        content.includes(`extends "${project.name}/base.html"`),
        true,
        "post_form.html should extend base.html",
      );
      assertEquals(
        content.includes("<form"),
        true,
        "post_form.html should contain a form element",
      );
    });

    await t.step("post_detail.html extends base and shows post", async () => {
      const content = await Deno.readTextFile(
        `${project.path}/src/${project.name}/templates/${project.name}/post_detail.html`,
      );
      assertEquals(
        content.includes(`extends "${project.name}/base.html"`),
        true,
        "post_detail.html should extend base.html",
      );
      assertEquals(
        content.includes("{{ post.title }}"),
        true,
        "post_detail.html should render post title",
      );
      assertEquals(
        content.includes("{{ post.content }}"),
        true,
        "post_detail.html should render post content",
      );
    });

    await t.step(
      "worker views.ts defines PostDetailView, PostPublishView, PostDeleteView",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/src/${project.name}/workers/${project.name}/views.ts`,
        );
        assertEquals(
          content.includes("PostDetailView"),
          true,
          "views.ts should define PostDetailView",
        );
        assertEquals(
          content.includes("PostPublishView"),
          true,
          "views.ts should define PostPublishView",
        );
        assertEquals(
          content.includes("PostDeleteView"),
          true,
          "views.ts should define PostDeleteView",
        );
        assertEquals(
          content.includes('Response.redirect("/posts/"'),
          false,
          "worker views.ts must NOT pass relative URL to Response.redirect()",
        );
        assertEquals(
          content.includes('Response.redirect(new URL("/posts/", request.url)'),
          true,
          "worker views.ts should resolve absolute redirect URLs against request.url",
        );
      },
    );

    await t.step(
      "worker urls.ts includes detail/publish/delete routes",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/src/${project.name}/workers/${project.name}/urls.ts`,
        );
        assertEquals(
          content.includes("posts/:id/"),
          true,
          "urls.ts should include posts/:id/ route",
        );
        assertEquals(
          content.includes("posts/:id/publish/"),
          true,
          "urls.ts should include posts/:id/publish/ route",
        );
        assertEquals(
          content.includes("posts/:id/delete/"),
          true,
          "urls.ts should include posts/:id/delete/ route",
        );
      },
    );

    // ==========================================================================
    // No Old App Directories
    // ==========================================================================

    await t.step("does NOT create old app directories", async () => {
      const oldDirs = [
        `src/${project.name}-web`,
        `src/${project.name}-ui`,
        `src/${project.name}-desktop`,
      ];

      for (const dir of oldDirs) {
        const fullPath = `${project.path}/${dir}`;
        try {
          await Deno.stat(fullPath);
          throw new Error(`Old directory ${dir} should NOT exist`);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) {
            throw error;
          }
          // NotFound is expected
        }
      }
    });

    await t.step(
      "makemigrations detects model change and writes 0002 into src/<app>/migrations",
      async () => {
        const runManage = async (args: string[]) => {
          const cmd = new Deno.Command(Deno.execPath(), {
            args: ["run", "-A", "--unstable-kv", "manage.ts", ...args],
            cwd: project.path,
            stdout: "piped",
            stderr: "piped",
          });
          const out = await cmd.output();
          return {
            success: out.success,
            stdout: new TextDecoder().decode(out.stdout),
            stderr: new TextDecoder().decode(out.stderr),
          };
        };

        // Baseline: fresh scaffolded 0001_init.ts matches models.ts (0 changes)
        const checkBefore = await runManage(["makemigrations", "--check"]);
        assertEquals(
          checkBefore.success,
          true,
          `Expected 0 unmigrated changes on fresh scaffold.\nstdout: ${checkBefore.stdout}\nstderr: ${checkBefore.stderr}`,
        );

        // Modify src/<app>/models.ts by adding a new field to PostModel
        const modelsPath = `${project.path}/src/${project.name}/models.ts`;
        const originalModels = await Deno.readTextFile(modelsPath);
        const updatedModels = originalModels.replace(
          "  title = new CharField({ maxLength: 200 });",
          "  title = new CharField({ maxLength: 200 });\n  summary = new CharField({ maxLength: 300, blank: true });",
        );
        assertEquals(
          updatedModels !== originalModels,
          true,
          "Expected to add summary field to PostModel in models.ts",
        );
        await Deno.writeTextFile(modelsPath, updatedModels);

        // Run makemigrations <app> without --migrations-dir (default discovery)
        const genRes = await runManage(["makemigrations", project.name]);
        assertEquals(
          genRes.success,
          true,
          `makemigrations failed.\nstdout: ${genRes.stdout}\nstderr: ${genRes.stderr}`,
        );

        const migrationsDir = `${project.path}/src/${project.name}/migrations`;
        const files: string[] = [];
        for await (const entry of Deno.readDir(migrationsDir)) {
          if (entry.isFile && entry.name.endsWith(".ts")) {
            files.push(entry.name);
          }
        }
        files.sort();
        assertEquals(
          files.length,
          2,
          `Expected 0001_init.ts and 0002_*.ts in ${migrationsDir}, got: ${files}`,
        );
        assertEquals(files[0], "0001_init.ts");
        assertEquals(
          files[1].startsWith("0002_"),
          true,
          `Expected second migration to start with 0002_, got: ${files[1]}`,
        );

        const mig2Content = await Deno.readTextFile(
          `${migrationsDir}/${files[1]}`,
        );
        assertEquals(
          mig2Content.includes('["0001_init"]'),
          true,
          "0002 migration must depend on 0001_init",
        );
        assertEquals(
          mig2Content.includes(
            'await schema.addField(PostModel, "summary", new CharField({ maxLength: 300, blank: true }));',
          ),
          true,
          "0002 migration must add summary field to PostModel",
        );
        assertEquals(
          mig2Content.includes("createModel(UserModel)"),
          false,
          "0002 migration must not recreate UserModel",
        );
        assertEquals(
          mig2Content.includes("createModel(PostModel)"),
          false,
          "0002 migration must not recreate PostModel",
        );

        // Ensure no duplicate <project.name>/migrations dir was created at root
        await assertPathNotFound(
          `${project.path}/${project.name}`,
          `makemigrations must NOT create root ${project.name}/migrations directory`,
        );

        // After generating 0002, --check reports 0 changes again
        const checkAfter = await runManage(["makemigrations", "--check"]);
        assertEquals(
          checkAfter.success,
          true,
          `Expected 0 unmigrated changes after generating 0002.\nstdout: ${checkAfter.stdout}\nstderr: ${checkAfter.stderr}`,
        );
      },
    );

    // ==========================================================================
    // Cleanup
    // ==========================================================================

    await t.step("cleanup: remove test project", async () => {
      await cleanupTestProject(project);
    });

    await t.step("cleanup: remove temp directory", async () => {
      await cleanupTempDir(tempDir);
    });
  },
});

// =============================================================================
// Invalid Project Name Tests
// =============================================================================

Deno.test({
  name: "Scaffold: rejects invalid project names",
  ...TEST_OPTIONS,
  async fn(t) {
    let tempDir: string;

    await t.step("setup", async () => {
      tempDir = await createTempDir();
    });

    await t.step("rejects project name starting with number", async () => {
      try {
        await createTestProject("123project", tempDir);
        throw new Error("Should have rejected invalid name");
      } catch (error) {
        if (error instanceof Error) {
          assertEquals(
            error.message.includes("Invalid project name") ||
              error.message.includes("Failed to create project"),
            true,
            "Should reject project name starting with number",
          );
        }
      }
    });

    await t.step("rejects project name with uppercase", async () => {
      try {
        await createTestProject("MyProject", tempDir);
        throw new Error("Should have rejected invalid name");
      } catch (error) {
        if (error instanceof Error) {
          assertEquals(
            error.message.includes("Invalid project name") ||
              error.message.includes("Failed to create project"),
            true,
            "Should reject project name with uppercase",
          );
        }
      }
    });

    await t.step("rejects project name with spaces", async () => {
      try {
        await createTestProject("my project", tempDir);
        throw new Error("Should have rejected invalid name");
      } catch (error) {
        if (error instanceof Error) {
          assertEquals(
            error.message.includes("Invalid project name") ||
              error.message.includes("Failed to create project"),
            true,
            "Should reject project name with spaces",
          );
        }
      }
    });

    await t.step("cleanup", async () => {
      await cleanupTempDir(tempDir);
    });
  },
});

// =============================================================================
// Minimal Default Template Scaffold Tests
// =============================================================================

async function assertPathNotFound(
  fullPath: string,
  message: string,
): Promise<void> {
  try {
    await Deno.stat(fullPath);
    throw new Error(message);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }
}

async function assertValidZedSettings(projectPath: string): Promise<void> {
  const raw = await Deno.readTextFile(`${projectPath}/.zed/settings.json`);
  const config = JSON.parse(raw);

  assertEquals(config.lsp?.deno?.settings?.deno?.enable, true);

  for (const language of ["JavaScript", "TypeScript", "TSX"]) {
    assertEquals(config.languages?.[language], {
      language_servers: [
        "deno",
        "!typescript-language-server",
        "!vtsls",
        "!eslint",
      ],
      formatter: "language_server",
    });
  }

  const gitignore = await Deno.readTextFile(`${projectPath}/.gitignore`);
  assertEquals(
    gitignore.includes(".zed"),
    false,
    ".gitignore must not ignore .zed/settings.json",
  );
}

Deno.test({
  name: "Scaffold Tests (default / --template minimal)",
  ...TEST_OPTIONS,
  async fn(t) {
    let tempDir: string;
    let project: ScaffoldedProject;
    let runtimeProject: ScaffoldedProject;

    await t.step(
      "setup: create temp directory and default project",
      async () => {
        tempDir = await createTempDir();
        const projectName = generateProjectName();
        // Omit --template to verify minimal is the default; skip local patching
        // so we can assert the exact generated deno.jsonc imports.
        project = await createTestProject(projectName, tempDir, {
          patchForLocalAlexi: false,
        });
        assertExists(project.path);
      },
    );

    await t.step("creates only essential minimal files", async () => {
      const expectedFiles = [
        "deno.jsonc",
        "manage.ts",
        ".gitignore",
        ".zed/settings.json",
        "README.md",
        "project/settings.ts",
        "project/production.ts",
        "project/urls.ts",
        "project/http.ts",
      ];

      for (const file of expectedFiles) {
        const stat = await Deno.stat(`${project.path}/${file}`);
        assertEquals(stat.isFile, true, `${file} should exist`);
      }

      await assertValidZedSettings(project.path);

      // Must NOT create Posts, Service Worker, WebUI, or Capacitor files
      const forbiddenPaths = [
        "src",
        "project/webui.ts",
        "project/capacitor.ts",
      ];
      for (const rel of forbiddenPaths) {
        await assertPathNotFound(
          `${project.path}/${rel}`,
          `Minimal template must NOT create ${rel}`,
        );
      }
    });

    await t.step(
      "deno.jsonc imports only @alexi/core and @alexi/core/management with minimal tasks",
      async () => {
        const raw = await Deno.readTextFile(`${project.path}/deno.jsonc`);
        const config = JSON.parse(raw);

        assertEquals(
          Object.keys(config.imports).sort(),
          ["@alexi/core", "@alexi/core/management"],
          "Minimal deno.jsonc must import only @alexi/core and @alexi/core/management",
        );

        assertEquals(
          Object.keys(config.tasks).sort(),
          ["collectstatic", "dev", "serve", "test"],
          "Minimal deno.jsonc must only define dev, serve, test, collectstatic tasks",
        );

        assertEquals(
          config.tasks.test.includes("--permit-no-files"),
          true,
          "Minimal deno.jsonc test task must include --permit-no-files",
        );
      },
    );

    await t.step(
      "deno task test succeeds on fresh minimal scaffold without test files",
      async () => {
        const readme = await Deno.readTextFile(`${project.path}/README.md`);
        assertEquals(
          readme.includes("--permit-no-files"),
          true,
          "Minimal README.md should note --permit-no-files behavior",
        );

        const cmd = new Deno.Command(Deno.execPath(), {
          args: ["task", "test"],
          cwd: project.path,
          stdout: "piped",
          stderr: "piped",
        });
        const output = await cmd.output();
        const stderr = new TextDecoder().decode(output.stderr);
        const stdout = new TextDecoder().decode(output.stdout);
        assertEquals(
          output.success,
          true,
          `deno task test failed on fresh minimal scaffold.\nstdout: ${stdout}\nstderr: ${stderr}`,
        );
      },
    );

    await t.step(
      "project/settings.ts matches Django-style minimal config",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/project/settings.ts`,
        );
        assertEquals(content.includes("export const DEBUG = true;"), true);
        assertEquals(content.includes("DenoKVBackend"), true);
        assertEquals(content.includes("STORAGES"), true);
        assertEquals(content.includes("StaticfilesConfig"), true);
        assertEquals(content.includes("DbConfig"), true);
        assertEquals(content.includes("AuthConfig"), true);
        assertEquals(content.includes("AdminConfig"), true);
        assertEquals(content.includes('import("./urls.ts")'), true);
        assertEquals(content.includes("BundlerConfig"), false);
        assertEquals(content.includes("ASSETFILES_DIRS"), false);
        assertEquals(content.includes("PostModel"), false);
      },
    );

    await t.step(
      "project/urls.ts mounts admin.site.urls with no root route",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/project/urls.ts`,
        );
        assertEquals(
          content.includes('path("admin/", include(admin.site.urls))'),
          true,
          "Minimal project/urls.ts should mount admin.site.urls at admin/",
        );
        assertEquals(
          content.includes('path("",'),
          false,
          "Minimal project/urls.ts should not define a root route so welcome page serves",
        );
      },
    );

    await t.step(
      "minimal project boots and serves debug welcome page on GET /",
      async () => {
        const runtimeName = generateProjectName();
        runtimeProject = await createTestProject(runtimeName, tempDir, {
          template: "minimal",
          patchForLocalAlexi: true,
        });

        const cmd = new Deno.Command(Deno.execPath(), {
          args: [
            "eval",
            "--unstable-kv",
            `
          const mod = await import("./project/http.ts");
          const app = mod.default;
          const rootRes = await app.handler(new Request("http://localhost:8000/"));
          const rootHtml = await rootRes.text();
          const missingRes = await app.handler(new Request("http://localhost:8000/missing/"));
          console.log(JSON.stringify({
            rootStatus: rootRes.status,
            rootContentType: rootRes.headers.get("content-type"),
            hasWelcome: rootHtml.includes("Congratulations") && rootHtml.includes("startapp"),
            missingStatus: missingRes.status,
          }));
          Deno.exit(0);
          `,
          ],
          cwd: runtimeProject.path,
          stdout: "piped",
          stderr: "piped",
        });

        const output = await cmd.output();
        const stderr = new TextDecoder().decode(output.stderr);
        assertEquals(
          output.success,
          true,
          `Minimal app failed to boot: ${stderr}`,
        );

        const stdout = new TextDecoder().decode(output.stdout).trim();
        const lastLine = stdout.split("\n").pop()!;
        const result = JSON.parse(lastLine);
        assertEquals(result.rootStatus, 200);
        assertEquals(result.rootContentType.includes("text/html"), true);
        assertEquals(result.hasWelcome, true);
        assertEquals(result.missingStatus, 404);
      },
    );

    await t.step(
      "project/http.ts still respects ALEXI_SETTINGS_MODULE override with static defaultSettings import",
      async () => {
        await Deno.writeTextFile(
          `${runtimeProject.path}/project/override_settings.ts`,
          `
import * as base from "./settings.ts";
export const DEBUG = false;
export const SECRET_KEY = base.SECRET_KEY;
export const DATABASES = base.DATABASES;
export const STORAGES = base.STORAGES;
export const INSTALLED_APPS = base.INSTALLED_APPS;
export const ROOT_URLCONF = base.ROOT_URLCONF;
export const TEMPLATES = base.TEMPLATES;
export const MIDDLEWARE = base.MIDDLEWARE;
`,
        );

        const cmd = new Deno.Command(Deno.execPath(), {
          args: [
            "eval",
            "--unstable-kv",
            `
          const mod = await import("./project/http.ts");
          const app = mod.default;
          const rootRes = await app.handler(new Request("http://localhost:8000/"));
          console.log(JSON.stringify({
            rootStatus: rootRes.status,
          }));
          Deno.exit(0);
          `,
          ],
          cwd: runtimeProject.path,
          env: {
            ...Deno.env.toObject(),
            ALEXI_SETTINGS_MODULE: "./project/override_settings.ts",
          },
          stdout: "piped",
          stderr: "piped",
        });

        const output = await cmd.output();
        const stderr = new TextDecoder().decode(output.stderr);
        assertEquals(
          output.success,
          true,
          `Minimal app failed to boot with ALEXI_SETTINGS_MODULE: ${stderr}`,
        );

        const stdout = new TextDecoder().decode(output.stdout).trim();
        const lastLine = stdout.split("\n").pop()!;
        const result = JSON.parse(lastLine);
        // DEBUG = false disables the debug welcome page so GET / returns 404
        assertEquals(result.rootStatus, 404);
      },
    );

    await t.step("cleanup", async () => {
      if (project) await cleanupTestProject(project);
      if (runtimeProject) await cleanupTestProject(runtimeProject);
      if (tempDir) await cleanupTempDir(tempDir);
    });
  },
});

// =============================================================================
// API Template Scaffold Tests
// =============================================================================

Deno.test({
  name: "Scaffold Tests (--template api)",
  ...TEST_OPTIONS,
  async fn(t) {
    let tempDir: string;
    let project: ScaffoldedProject;
    let runtimeProject: ScaffoldedProject;

    await t.step("setup: create temp directory and api project", async () => {
      tempDir = await createTempDir();
      const projectName = generateProjectName();
      project = await createTestProject(projectName, tempDir, {
        template: "api",
        patchForLocalAlexi: false,
      });
      assertExists(project.path);
    });

    await t.step(
      "creates api starter files without SW/WebUI/Capacitor",
      async () => {
        const expectedFiles = [
          "deno.jsonc",
          "manage.ts",
          ".gitignore",
          ".zed/settings.json",
          "README.md",
          "project/settings.ts",
          "project/production.ts",
          "project/urls.ts",
          "project/http.ts",
        ];

        for (const file of expectedFiles) {
          const stat = await Deno.stat(`${project.path}/${file}`);
          assertEquals(stat.isFile, true, `${file} should exist`);
        }

        await assertValidZedSettings(project.path);

        for (const rel of ["src", "project/webui.ts", "project/capacitor.ts"]) {
          await assertPathNotFound(
            `${project.path}/${rel}`,
            `API template must NOT create ${rel}`,
          );
        }
      },
    );

    await t.step(
      "deno.jsonc imports @alexi/core, @alexi/core/management, and @alexi/restframework only",
      async () => {
        const raw = await Deno.readTextFile(`${project.path}/deno.jsonc`);
        const config = JSON.parse(raw);

        assertEquals(
          Object.keys(config.imports).sort(),
          ["@alexi/core", "@alexi/core/management", "@alexi/restframework"],
        );
        assertEquals(
          Object.keys(config.tasks).sort(),
          ["collectstatic", "dev", "serve", "test"],
        );
        assertEquals(
          config.tasks.test.includes("--permit-no-files"),
          true,
          "API deno.jsonc test task must include --permit-no-files",
        );
      },
    );

    await t.step(
      "deno task test succeeds on fresh api scaffold without test files",
      async () => {
        const readme = await Deno.readTextFile(`${project.path}/README.md`);
        assertEquals(
          readme.includes("--permit-no-files"),
          true,
          "API README.md should note --permit-no-files behavior",
        );

        const cmd = new Deno.Command(Deno.execPath(), {
          args: ["task", "test"],
          cwd: project.path,
          stdout: "piped",
          stderr: "piped",
        });
        const output = await cmd.output();
        const stderr = new TextDecoder().decode(output.stderr);
        const stdout = new TextDecoder().decode(output.stdout);
        assertEquals(
          output.success,
          true,
          `deno task test failed on fresh api scaffold.\nstdout: ${stdout}\nstderr: ${stderr}`,
        );
      },
    );

    await t.step(
      "project/urls.ts wires admin, DefaultRouter, and /api/health/",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/project/urls.ts`,
        );
        assertEquals(content.includes("DefaultRouter"), true);
        assertEquals(
          content.includes('path("admin/", include(admin.site.urls))'),
          true,
        );
        assertEquals(content.includes('path("health/"'), true);
        assertEquals(
          content.includes('path("api/", include(apiPatterns))'),
          true,
        );
      },
    );

    await t.step(
      "project/settings.ts includes RestFrameworkConfig and DEBUG = true",
      async () => {
        const content = await Deno.readTextFile(
          `${project.path}/project/settings.ts`,
        );
        assertEquals(content.includes("export const DEBUG = true;"), true);
        assertEquals(content.includes("RestFrameworkConfig"), true);
        assertEquals(content.includes("BundlerConfig"), false);
        assertEquals(content.includes("ASSETFILES_DIRS"), false);
      },
    );

    await t.step(
      "api project boots and serves /api/health/ and debug welcome page",
      async () => {
        const runtimeName = generateProjectName();
        runtimeProject = await createTestProject(runtimeName, tempDir, {
          template: "api",
          patchForLocalAlexi: true,
        });

        const cmd = new Deno.Command(Deno.execPath(), {
          args: [
            "eval",
            "--unstable-kv",
            `
          const mod = await import("./project/http.ts");
          const app = mod.default;
          const healthRes = await app.handler(new Request("http://localhost:8000/api/health/"));
          const healthJson = await healthRes.json();
          const rootRes = await app.handler(new Request("http://localhost:8000/"));
          console.log(JSON.stringify({
            healthStatus: healthRes.status,
            healthOk: healthJson.status,
            rootStatus: rootRes.status,
          }));
          Deno.exit(0);
          `,
          ],
          cwd: runtimeProject.path,
          stdout: "piped",
          stderr: "piped",
        });

        const output = await cmd.output();
        const stderr = new TextDecoder().decode(output.stderr);
        assertEquals(output.success, true, `API app failed to boot: ${stderr}`);

        const stdout = new TextDecoder().decode(output.stdout).trim();
        const lastLine = stdout.split("\n").pop()!;
        const result = JSON.parse(lastLine);
        assertEquals(result.healthStatus, 200);
        assertEquals(result.healthOk, "ok");
        assertEquals(result.rootStatus, 200);
      },
    );

    await t.step("cleanup", async () => {
      if (project) await cleanupTestProject(project);
      if (runtimeProject) await cleanupTestProject(runtimeProject);
      if (tempDir) await cleanupTempDir(tempDir);
    });
  },
});

// =============================================================================
// Invalid Template CLI Tests
// =============================================================================

Deno.test({
  name: "Scaffold: rejects unknown --template names with helpful error",
  ...TEST_OPTIONS,
  async fn() {
    const tempDir = await createTempDir();
    try {
      const createMainPath = new URL("../main.ts", import.meta.url).pathname;
      const normalizedPath = Deno.build.os === "windows"
        ? createMainPath.replace(/^\//, "")
        : createMainPath;

      const cmd = new Deno.Command(Deno.execPath(), {
        args: ["run", "-A", normalizedPath, "my-app", "--template", "unknown"],
        cwd: tempDir,
        stdout: "piped",
        stderr: "piped",
      });
      const result = await cmd.output();
      assertEquals(result.success, false, "CLI must fail on unknown template");
      const stderr = new TextDecoder().decode(result.stderr);
      assertEquals(stderr.includes('Unknown template "unknown"'), true);
      assertEquals(stderr.includes("minimal"), true);
      assertEquals(stderr.includes("posts"), true);
      assertEquals(stderr.includes("api"), true);
    } finally {
      await cleanupTempDir(tempDir);
    }
  },
});
