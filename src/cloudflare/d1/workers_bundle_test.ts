/**
 * Cloudflare Workers Pure-TS & Bundle Verification Tests
 *
 * Verifies that:
 * 1. `@alexi/cloudflare` and `@alexi/core/db/dialects/sqlite` contain zero
 *    `Deno.*` runtime calls, zero `@db/sqlite` FFI imports, zero `npm:`
 *    imports, and zero top-level `await` in non-test source files.
 * 2. `src/cloudflare/deno.jsonc` depends strictly downward on `@alexi/core`
 *    only (matching Alexi's package architecture invariant).
 * 3. Bundling a realistic Cloudflare Workers entrypoint importing
 *    `@alexi/core/db` + `@alexi/cloudflare/d1` with `esbuild` succeeds cleanly
 *    with zero `@db/sqlite` FFI, zero `Deno.*` calls, and zero leakage of
 *    `src/core/db/migrations/loader.ts` or `denokv`.
 *
 * @module
 */

import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { fromFileUrl, join } from "@std/path";
import * as esbuild from "esbuild";
import { denoPlugins } from "esbuild-deno-loader";

async function collectNonTestTsFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const full = join(dir, entry.name);
    if (entry.isDirectory) {
      files.push(...await collectNonTestTsFiles(full));
    } else if (
      entry.isFile &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith("_test.ts")
    ) {
      files.push(full);
    }
  }
  return files;
}

Deno.test("Cloudflare package manifest depends only on @alexi/core (zero FFI/npm deps)", async () => {
  const raw = await Deno.readTextFile(
    new URL("../deno.jsonc", import.meta.url),
  );
  const manifest = JSON.parse(raw) as {
    name: string;
    exports: Record<string, string>;
    imports: Record<string, string>;
  };

  assertEquals(manifest.name, "@alexi/cloudflare");
  assertEquals(Object.keys(manifest.imports), ["@alexi/core"]);
  assertEquals(manifest.exports, {
    ".": "./mod.ts",
    "./d1": "./d1/mod.ts",
    "./d1/schema": "./d1/migration_schema_editor.ts",
  });
});

Deno.test("Zero Deno.*, zero @db/sqlite, zero npm:, and zero top-level await in src/cloudflare/ and src/core/db/dialects/sqlite/", async () => {
  const cloudflareDir = fromFileUrl(new URL("../", import.meta.url));
  const dialectDir = fromFileUrl(
    new URL("../../core/db/dialects/sqlite/", import.meta.url),
  );

  const files = [
    ...await collectNonTestTsFiles(cloudflareDir),
    ...await collectNonTestTsFiles(dialectDir),
  ];

  assertEquals(files.length >= 9, true);

  for (const file of files) {
    const src = await Deno.readTextFile(file);
    // Strip block comments and line comments before checking runtime references
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");

    assertEquals(
      /\bDeno\./.test(codeOnly),
      false,
      `Found Deno.* runtime reference in ${file}`,
    );
    assertEquals(
      /@db\/sqlite/.test(codeOnly),
      false,
      `Found @db/sqlite FFI import in ${file}`,
    );
    assertEquals(
      /["']npm:/.test(codeOnly),
      false,
      `Found npm: import in ${file}`,
    );
    assertEquals(
      /^\s*(?:const|let|var|export\s+)?[^\n]*\bawait\b/m.test(
        codeOnly.replace(/async\s+[\s\S]*?\n\}/g, ""),
      ),
      false,
      `Found potential top-level await in ${file}`,
    );
  }
});

Deno.test("Workers bundle check: @alexi/core/db + @alexi/cloudflare/d1 bundles cleanly with zero Deno.*/FFI/loader leakage", async () => {
  const repoRoot = fromFileUrl(new URL("../../../", import.meta.url));
  const configPath = join(repoRoot, "deno.json");
  const entrySource = `
    import {
      atomic,
      AutoField,
      CharField,
      F,
      Manager,
      Model,
      Q,
      setBackend,
    } from "@alexi/core/db";
    import {
      D1Backend,
      D1SchemaEditor,
      D1TransactionError,
    } from "@alexi/cloudflare/d1";
    import type { D1Database } from "@alexi/cloudflare/d1";

    class Todo extends Model {
      id = new AutoField({ primaryKey: true });
      title = new CharField({ maxLength: 200 });
      static objects = new Manager(Todo);
      static override meta = { dbTable: "todos" };
    }

    export default {
      async fetch(_req: Request, env: { DB: D1Database }): Promise<Response> {
        const backend = new D1Backend({ database: env.DB });
        setBackend(backend);
        const editor = new D1SchemaEditor(env.DB);
        await editor.createTable(Todo);
        const rows = await Todo.objects
          .filter(new Q({ title__icontains: "edge" }))
          .fetch();
        return new Response(
          JSON.stringify({
            count: rows.array().length,
            hasAtomic: typeof atomic === "function",
            hasF: typeof F === "function",
            hasErr: typeof D1TransactionError === "function",
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    };
  `;

  // Write temporary entry inside the worktree (cleaned up in finally)
  const entryPath = join(
    repoRoot,
    "src/cloudflare/d1/.workers_bundle_entry_tmp.ts",
  );
  await Deno.writeTextFile(entryPath, entrySource);

  try {
    const result = await esbuild.build({
      entryPoints: [entryPath],
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      metafile: true,
      plugins: [
        ...denoPlugins({ configPath }),
      ],
    });

    assertEquals(result.errors.length, 0);
    assertEquals(result.outputFiles.length, 1);

    const bundledCode = result.outputFiles[0].text;
    assertStringIncludes(bundledCode, "D1Backend");
    assertStringIncludes(bundledCode, "D1SchemaEditor");

    // Verify zero FFI / Deno runtime leakage in bundle output
    assertEquals(
      bundledCode.includes("@db/sqlite"),
      false,
      "Bundle must not include @db/sqlite",
    );
    assertEquals(
      bundledCode.includes("Deno.openKv"),
      false,
      "Bundle must not include Deno.openKv",
    );
    assertEquals(
      bundledCode.includes("Deno.dlopen"),
      false,
      "Bundle must not include Deno.dlopen",
    );
    assertEquals(
      bundledCode.includes("Deno.readDir"),
      false,
      "Bundle must not include Deno.readDir (migrations/loader.ts leaked!)",
    );
    assertEquals(
      bundledCode.includes("Deno.realPathSync"),
      false,
      "Bundle must not include Deno.realPathSync (migrations/loader.ts leaked!)",
    );

    // Verify module graph does not include migrations/loader.ts or denokv
    const inputs = Object.keys(result.metafile?.inputs ?? {});
    assertEquals(
      inputs.some((p) => p.includes("migrations/loader.ts")),
      false,
      "migrations/loader.ts must stay isolated from runtime ORM imports",
    );
    assertEquals(
      inputs.some((p) => p.includes("backends/denokv")),
      false,
      "DenoKVBackend must not be pulled into Cloudflare Workers bundle",
    );
    assertEquals(
      inputs.some((p) => p.replaceAll("\\", "/").includes("src/sqlite/")),
      false,
      "src/sqlite must not be pulled into Cloudflare Workers bundle",
    );
  } finally {
    await Deno.remove(entryPath).catch(() => {});
    await esbuild.stop();
  }
});
