/**
 * Unit tests for backend auto-reloader file classification, debouncing,
 * watch-path resolution, and child command construction.
 *
 * @module @alexi/core/management/reloader_test
 */

import { assertEquals } from "jsr:@std/assert@1";
import {
  buildChildCommand,
  classifyFileChange,
  collectBackendWatchPaths,
  collectLiveReloadWatchPaths,
  DebouncedBatcher,
  extractAssetDirFilters,
  isActionableFsEventKind,
} from "./reloader.ts";

// =============================================================================
// File Change Classification Tests
// =============================================================================

Deno.test("classifyFileChange: classifies backend .ts/.tsx/.json/.jsonc files as 'backend'", () => {
  const opts = { projectRoot: "/workspace/myapp" };

  assertEquals(
    classifyFileChange("/workspace/myapp/src/blog/views.ts", opts),
    "backend",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/src/blog/page.tsx", opts),
    "backend",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/project/settings.ts", opts),
    "backend",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/deno.json", opts),
    "backend",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/deno.jsonc", opts),
    "backend",
  );
});

Deno.test("classifyFileChange: classifies .html templates and .css stylesheets as 'live_reload'", () => {
  const opts = { projectRoot: "/workspace/myapp" };

  assertEquals(
    classifyFileChange(
      "/workspace/myapp/src/blog/templates/blog/index.html",
      opts,
    ),
    "live_reload",
  );
  assertEquals(
    classifyFileChange(
      "/workspace/myapp/src/blog/static/blog/styles.css",
      opts,
    ),
    "live_reload",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/static/main.css", opts),
    "live_reload",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/src/blog/styles.css", opts),
    "live_reload",
  );
});

Deno.test("classifyFileChange: ignores static/ JS/TS/JSON, dist/, .git/, node_modules/, and bundle outputs", () => {
  const opts = {
    projectRoot: "/workspace/myapp",
    bundleOutputDirs: ["/workspace/myapp/src/blog/static/blog"],
    frontendSourceDirs: [
      "/workspace/myapp/src/blog/assets/blog",
      "/workspace/myapp/src/blog/workers/blog",
    ],
  };

  // static/ non-CSS files
  assertEquals(
    classifyFileChange("/workspace/myapp/static/app.js", opts),
    "ignore",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/src/blog/static/blog/worker.js", opts),
    "ignore",
  );
  assertEquals(
    classifyFileChange(
      "/workspace/myapp/src/blog/static/blog/staticfiles.json",
      opts,
    ),
    "ignore",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/src/blog/static/blog/helper.ts", opts),
    "ignore",
  );
  assertEquals(
    classifyFileChange(
      "/workspace/myapp/src/blog/static/blog/bundle.css",
      opts,
    ),
    "ignore",
  );

  // dist/, .git/, node_modules/
  assertEquals(
    classifyFileChange("/workspace/myapp/dist/server.ts", opts),
    "ignore",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/dist/styles.css", opts),
    "ignore",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/.git/HEAD", opts),
    "ignore",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/.git/config.json", opts),
    "ignore",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/node_modules/pkg/index.ts", opts),
    "ignore",
  );

  // Frontend-only source dirs handled by @alexi/bundler
  assertEquals(
    classifyFileChange("/workspace/myapp/src/blog/assets/blog/blog.ts", opts),
    "ignore",
  );
  assertEquals(
    classifyFileChange(
      "/workspace/myapp/src/blog/workers/blog/worker.ts",
      opts,
    ),
    "ignore",
  );

  // Lockfile and temporary editor files
  assertEquals(
    classifyFileChange("/workspace/myapp/deno.lock", opts),
    "ignore",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/src/blog/views.ts.swp", opts),
    "ignore",
  );
  assertEquals(
    classifyFileChange("/workspace/myapp/src/blog/views.ts~", opts),
    "ignore",
  );
});

Deno.test("classifyFileChange: does not falsely ignore files when ancestor path outside projectRoot contains 'dist' or 'static'", () => {
  const opts = { projectRoot: "/tmp/dist/static/my-app" };

  assertEquals(
    classifyFileChange("/tmp/dist/static/my-app/src/views.ts", opts),
    "backend",
  );
  assertEquals(
    classifyFileChange(
      "/tmp/dist/static/my-app/src/templates/index.html",
      opts,
    ),
    "live_reload",
  );
});

Deno.test("isActionableFsEventKind: filters out access/other events", () => {
  assertEquals(isActionableFsEventKind("modify"), true);
  assertEquals(isActionableFsEventKind("create"), true);
  assertEquals(isActionableFsEventKind("remove"), true);
  assertEquals(isActionableFsEventKind("rename"), true);
  assertEquals(isActionableFsEventKind("access"), false);
  assertEquals(isActionableFsEventKind("other"), false);
});

// =============================================================================
// DebouncedBatcher Tests
// =============================================================================

Deno.test("DebouncedBatcher: coalesces rapid events into one deduplicated flush", async () => {
  const batches: string[][] = [];
  const batcher = new DebouncedBatcher(40, (paths) => {
    batches.push(paths);
  });

  batcher.trigger(["/app/src/a.ts"]);
  await new Promise((r) => setTimeout(r, 15));
  batcher.trigger(["/app/src/b.ts", "/app/src/a.ts"]);
  await new Promise((r) => setTimeout(r, 15));
  batcher.trigger(["/app/src/c.ts"]);

  assertEquals(batches.length, 0);
  assertEquals(batcher.pendingCount, 3);

  await new Promise((r) => setTimeout(r, 70));

  assertEquals(batches.length, 1);
  assertEquals(batches[0].sort(), [
    "/app/src/a.ts",
    "/app/src/b.ts",
    "/app/src/c.ts",
  ]);
  assertEquals(batcher.pendingCount, 0);
});

Deno.test("DebouncedBatcher: cancel() prevents pending flush", async () => {
  let called = false;
  const batcher = new DebouncedBatcher(30, () => {
    called = true;
  });

  batcher.trigger(["/app/src/a.ts"]);
  batcher.cancel();

  await new Promise((r) => setTimeout(r, 60));
  assertEquals(called, false);
  assertEquals(batcher.pendingCount, 0);
});

// =============================================================================
// ASSETFILES_DIRS Extraction & Watch Paths Tests
// =============================================================================

Deno.test("extractAssetDirFilters: extracts outputDirs always and frontendSourceDirs only when bundlerActive", () => {
  const settings = {
    ASSETFILES_DIRS: [
      {
        path: "./src/posts/workers/posts",
        outputDir: "./src/posts/static/posts",
        entrypoints: ["worker.ts"],
      },
      {
        path: "./src/posts/assets/posts",
        outputDir: "./src/posts/static/posts",
        entrypoints: ["posts.ts"],
      },
    ],
  };

  const active = extractAssetDirFilters(settings, "/proj", true);
  assertEquals(active.bundleOutputDirs, [
    "/proj/src/posts/static/posts",
    "/proj/src/posts/static/posts",
  ]);
  assertEquals(active.frontendSourceDirs, [
    "/proj/src/posts/workers/posts",
    "/proj/src/posts/assets/posts",
  ]);

  const inactive = extractAssetDirFilters(settings, "/proj", false);
  assertEquals(inactive.bundleOutputDirs.length, 2);
  assertEquals(inactive.frontendSourceDirs, []);
});

Deno.test("collectBackendWatchPaths & collectLiveReloadWatchPaths: discover existing directories cleanly", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "alexi_watch_paths_" });
  try {
    await Deno.mkdir(`${tempDir}/src/app/templates`, { recursive: true });
    await Deno.mkdir(`${tempDir}/project`, { recursive: true });
    await Deno.mkdir(`${tempDir}/extra_static`, { recursive: true });
    await Deno.writeTextFile(`${tempDir}/deno.jsonc`, "{}");

    const backendPaths = collectBackendWatchPaths(
      tempDir,
      `${tempDir}/project/settings.ts`,
    );
    assertEquals(
      backendPaths.sort(),
      [
        `${tempDir}/deno.jsonc`,
        `${tempDir}/project`,
        `${tempDir}/src`,
      ].sort(),
    );

    const livePaths = collectLiveReloadWatchPaths(
      tempDir,
      [`${tempDir}/src/app/templates`],
      [`${tempDir}/extra_static`],
    );
    // src/app/templates is already covered by src/
    assertEquals(
      livePaths.sort(),
      [
        `${tempDir}/extra_static`,
        `${tempDir}/src`,
      ].sort(),
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

// =============================================================================
// Child Command Builder Tests
// =============================================================================

Deno.test("buildChildCommand: preserves exact deno run flags from cmdlineArgs", () => {
  const spec = buildChildCommand({
    execPath: "/usr/local/bin/deno",
    cmdlineArgs: [
      "/usr/local/bin/deno",
      "run",
      "-A",
      "--unstable-kv",
      "--unstable-bundle",
      "manage.ts",
      "runserver",
      "--settings",
      "./project/settings.ts",
      "--port",
      "9123",
    ],
  });

  assertEquals(spec.execPath, "/usr/local/bin/deno");
  assertEquals(spec.args, [
    "run",
    "-A",
    "--unstable-kv",
    "--unstable-bundle",
    "manage.ts",
    "runserver",
    "--settings",
    "./project/settings.ts",
    "--port",
    "9123",
  ]);
});

Deno.test("buildChildCommand: falls back to mainModule + cliArgs when cmdlineArgs unavailable", () => {
  const spec = buildChildCommand({
    execPath: "/usr/local/bin/deno",
    cmdlineArgs: null,
    mainModule: "file:///workspace/myapp/manage.ts",
    cliArgs: ["runserver", "--settings", "./project/settings.ts"],
    unstableFlags: ["--unstable-kv"],
  });

  assertEquals(spec.execPath, "/usr/local/bin/deno");
  assertEquals(spec.args, [
    "run",
    "-A",
    "--unstable-kv",
    "/workspace/myapp/manage.ts",
    "runserver",
    "--settings",
    "./project/settings.ts",
  ]);
});
