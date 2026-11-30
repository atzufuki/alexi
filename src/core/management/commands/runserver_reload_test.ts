/**
 * End-to-end integration tests for `runserver` backend auto-reload,
 * template/CSS live-reload (`/hmr` SSE), and dev-only HTML script injection.
 *
 * Spawns real `runserver` child processes against temporary mini Alexi apps,
 * modifies backend `.ts`, template `.html`, and stylesheet `.css` files,
 * verifies live behavior over real HTTP + SSE connections, and tears down
 * cleanly with zero orphan processes.
 *
 * @module @alexi/core/management/commands/runserver_reload_test
 */

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import { toFileUrl } from "@std/path";

// =============================================================================
// Helpers
// =============================================================================

function getFreePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;
  listener.close();
  return port;
}

async function waitForHttp(
  url: string,
  predicate: (status: number, body: string) => boolean,
  timeoutMs = 15_000,
): Promise<{ status: number; body: string; headers: Headers }> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      const body = await res.text();
      if (predicate(res.status, body)) {
        return { status: res.status, body, headers: res.headers };
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `Timed out waiting for ${url} after ${timeoutMs}ms (last error: ${lastErr})`,
  );
}

async function stopProcess(child: Deno.ChildProcess): Promise<void> {
  try {
    child.kill("SIGTERM");
  } catch {
    // Already exited.
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const exited = await Promise.race([
      child.status.then(() => true).catch(() => true),
      new Promise<boolean>((resolve) => {
        timeoutId = setTimeout(() => resolve(false), 5_000);
      }),
    ]);

    if (!exited) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      await child.status.catch(() => {});
    }
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (acc: string) => boolean,
  timeoutMs = 10_000,
): Promise<string> {
  const decoder = new TextDecoder();
  let acc = "";
  const deadline = Date.now() + timeoutMs;

  while (!predicate(acc)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `Timed out waiting for SSE data. Accumulated:\n${acc}`,
      );
    }

    let timerId: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timerId = setTimeout(
            () => reject(new Error("SSE read timed out")),
            remaining,
          );
        }),
      ]);
      if (result.done) {
        throw new Error(`SSE stream closed early. Accumulated:\n${acc}`);
      }
      if (result.value) {
        acc += decoder.decode(result.value, { stream: true });
      }
    } finally {
      if (timerId !== undefined) clearTimeout(timerId);
    }
  }

  return acc;
}

function extractBootId(ssePayload: string): string {
  const match = ssePayload.match(/"bootId":"([^"]+)"/);
  assert(match && match[1], `Expected bootId in SSE payload:\n${ssePayload}`);
  return match[1];
}

interface TempMiniApp {
  dir: string;
  viewsPath: string;
  templatePath: string;
  cssPath: string;
  settingsPath: string;
}

async function createMiniApp(
  options: { debug: boolean },
): Promise<TempMiniApp> {
  const dir = await Deno.makeTempDir({ prefix: "alexi_runserver_reload_" });
  const repoRoot = toFileUrl(Deno.cwd()).href.replace(/\/$/, "");

  await Deno.mkdir(`${dir}/project`, { recursive: true });
  await Deno.mkdir(`${dir}/src/demo/templates/demo`, { recursive: true });
  await Deno.mkdir(`${dir}/src/demo/static/demo`, { recursive: true });

  // Local deno.json pointing directly to this repo's @alexi/core sources
  await Deno.writeTextFile(
    `${dir}/deno.json`,
    JSON.stringify(
      {
        imports: {
          "@alexi/core": `${repoRoot}/src/core/mod.ts`,
          "@alexi/core/management": `${repoRoot}/src/core/management/mod.ts`,
          "@alexi/core/urls": `${repoRoot}/src/core/urls/mod.ts`,
          "@alexi/core/views": `${repoRoot}/src/core/views/mod.ts`,
          "@alexi/core/apps": `${repoRoot}/src/core/apps/mod.ts`,
          "@std/path": "jsr:@std/path@1",
        },
      },
      null,
      2,
    ),
  );

  // manage.ts
  await Deno.writeTextFile(
    `${dir}/manage.ts`,
    `import { alexiManagementCommands, getCliApplication } from "@alexi/core/management";
const cli = await getCliApplication({
  programName: "manage.ts",
  commands: alexiManagementCommands,
});
const code = await cli.execute(Deno.args);
Deno.exit(code);
`,
  );

  const templatePath = `${dir}/src/demo/templates/demo/index.html`;
  await Deno.writeTextFile(
    templatePath,
    `<!DOCTYPE html><html><head><title>Demo</title></head><body><h1>Template v1</h1></body></html>`,
  );

  const cssPath = `${dir}/src/demo/static/demo/styles.css`;
  await Deno.writeTextFile(cssPath, `body { color: black; }\n`);

  const viewsPath = `${dir}/src/demo/views.ts`;
  await Deno.writeTextFile(
    viewsPath,
    `import { templateView } from "@alexi/core/views";

export const homeView = templateView({
  templateName: "demo/index.html",
});

export function versionView(): Response {
  return Response.json({ version: 1 });
}
`,
  );

  await Deno.writeTextFile(
    `${dir}/src/demo/mod.ts`,
    `import type { AppConfig } from "@alexi/core/apps";

export const DemoConfig: AppConfig = {
  name: "demo",
  appPath: "./src/demo",
};
`,
  );

  await Deno.writeTextFile(
    `${dir}/project/urls.ts`,
    `import { path } from "@alexi/core/urls";
import { homeView, versionView } from "../src/demo/views.ts";

export const urlpatterns = [
  path("", homeView, { name: "home" }),
  path("api/version/", versionView, { name: "version" }),
];
`,
  );

  const settingsPath = `${dir}/project/settings.ts`;
  await Deno.writeTextFile(
    settingsPath,
    `import { DemoConfig } from "../src/demo/mod.ts";

export const DEBUG = ${options.debug ? "true" : "false"};
export const INSTALLED_APPS = [DemoConfig];
export const TEMPLATES = [{ APP_DIRS: true }];
export const ROOT_URLCONF = () => import("./urls.ts");
`,
  );

  return { dir, viewsPath, templatePath, cssPath, settingsPath };
}

// =============================================================================
// E2E Integration Tests
// =============================================================================

Deno.test({
  name:
    "runserver E2E: backend auto-reload, template/CSS live-reload, /hmr SSE, and HTML injection",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const app = await createMiniApp({ debug: true });
    const port = getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;

    const env = { ...Deno.env.toObject() };
    delete env.ALEXI_RUNSERVER_CHILD;

    const proc = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "manage.ts",
        "runserver",
        "--settings",
        "./project/settings.ts",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ],
      cwd: app.dir,
      env,
      stdout: "null",
      stderr: "null",
    }).spawn();

    try {
      // 1. Wait for server to come up and serve initial version
      const initialApi = await waitForHttp(
        `${baseUrl}/api/version/`,
        (status, body) => status === 200 && body.includes('"version":1'),
      );
      assertEquals(JSON.parse(initialApi.body), { version: 1 });

      // 2. Verify dev HTML injection on full HTML response
      const htmlRes = await fetch(`${baseUrl}/`);
      assertEquals(htmlRes.status, 200);
      const htmlBody = await htmlRes.text();
      assertStringIncludes(htmlBody, "<h1>Template v1</h1>");
      assertStringIncludes(htmlBody, "data-alexi-live-reload");
      assert(
        htmlBody.indexOf("data-alexi-live-reload") <
          htmlBody.indexOf("</body>"),
      );

      // 3. Verify HX-Request: true skips script injection
      const htmxRes = await fetch(`${baseUrl}/`, {
        headers: { "HX-Request": "true" },
      });
      const htmxBody = await htmxRes.text();
      assertStringIncludes(htmxBody, "<h1>Template v1</h1>");
      assertEquals(htmxBody.includes("data-alexi-live-reload"), false);

      // 4. Connect to /hmr SSE and verify bootId
      const sseController = new AbortController();
      const hmrRes = await fetch(`${baseUrl}/hmr`, {
        signal: sseController.signal,
      });
      assertEquals(hmrRes.status, 200);
      assertStringIncludes(
        hmrRes.headers.get("Content-Type") ?? "",
        "text/event-stream",
      );
      const sseReader = hmrRes.body!.getReader();
      const connectedChunk = await readSseUntil(
        sseReader,
        (s) => s.includes("event: connected") && s.includes("bootId"),
      );
      const bootId1 = extractBootId(connectedChunk);

      // 5. Modify .html template -> instant reload broadcast + updated HTML, SAME bootId
      await Deno.writeTextFile(
        app.templatePath,
        `<!DOCTYPE html><html><head><title>Demo</title></head><body><h1>Template v2</h1></body></html>`,
      );
      const templateReloadChunk = await readSseUntil(
        sseReader,
        (s) => s.includes("data: reload"),
      );
      assertStringIncludes(templateReloadChunk, "data: reload\n\n");

      const updatedHtmlRes = await fetch(`${baseUrl}/`);
      const updatedHtml = await updatedHtmlRes.text();
      assertStringIncludes(updatedHtml, "<h1>Template v2</h1>");

      // 6. Modify .css file -> instant reload broadcast, NO backend restart
      await Deno.writeTextFile(app.cssPath, `body { color: navy; }\n`);
      const cssReloadChunk = await readSseUntil(
        sseReader,
        (s) => s.includes("data: reload"),
      );
      assertStringIncludes(cssReloadChunk, "data: reload\n\n");

      // Close first SSE connection cleanly before backend restart
      sseController.abort();
      await sseReader.cancel().catch(() => {});

      // 7. Modify backend .ts view -> parent restarts child process with updated module & new bootId
      await Deno.writeTextFile(
        app.viewsPath,
        `import { templateView } from "@alexi/core/views";

export const homeView = templateView({
  templateName: "demo/index.html",
});

export function versionView(): Response {
  return Response.json({ version: 2 });
}
`,
      );

      const restartedApi = await waitForHttp(
        `${baseUrl}/api/version/`,
        (status, body) => status === 200 && body.includes('"version":2'),
      );
      assertEquals(JSON.parse(restartedApi.body), { version: 2 });

      // 8. Reconnect to /hmr and verify a NEW bootId was assigned after restart
      const sseController2 = new AbortController();
      const hmrRes2 = await fetch(`${baseUrl}/hmr`, {
        signal: sseController2.signal,
      });
      const sseReader2 = hmrRes2.body!.getReader();
      const connectedChunk2 = await readSseUntil(
        sseReader2,
        (s) => s.includes("event: connected") && s.includes("bootId"),
      );
      const bootId2 = extractBootId(connectedChunk2);
      assertNotEquals(
        bootId2,
        bootId1,
        "Restarted child server must emit a new bootId",
      );

      sseController2.abort();
      await sseReader2.cancel().catch(() => {});
    } finally {
      await stopProcess(proc);
      await Deno.remove(app.dir, { recursive: true }).catch(() => {});
    }

    // 9. Verify TCP port was cleanly released (no orphan child process holding it)
    const verifyPort = Deno.listen({ hostname: "127.0.0.1", port });
    verifyPort.close();
  },
});

Deno.test({
  name: "runserver E2E: --no-reload disables /hmr and HTML script injection",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const app = await createMiniApp({ debug: true });
    const port = getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;

    const env = { ...Deno.env.toObject() };
    delete env.ALEXI_RUNSERVER_CHILD;

    const proc = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "manage.ts",
        "runserver",
        "--settings",
        "./project/settings.ts",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--no-reload",
      ],
      cwd: app.dir,
      env,
      stdout: "null",
      stderr: "null",
    }).spawn();

    try {
      await waitForHttp(
        `${baseUrl}/api/version/`,
        (status, body) => status === 200 && body.includes('"version":1'),
      );

      const htmlRes = await fetch(`${baseUrl}/`);
      const htmlBody = await htmlRes.text();
      assertEquals(htmlBody.includes("data-alexi-live-reload"), false);

      const hmrRes = await fetch(`${baseUrl}/hmr`);
      assertEquals(hmrRes.status, 404);
      await hmrRes.body?.cancel();
    } finally {
      await stopProcess(proc);
      await Deno.remove(app.dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "runserver E2E: DEBUG=false never injects live-reload script into HTML",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const app = await createMiniApp({ debug: false });
    const port = getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;

    const env = { ...Deno.env.toObject() };
    delete env.ALEXI_RUNSERVER_CHILD;

    const proc = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "manage.ts",
        "runserver",
        "--settings",
        "./project/settings.ts",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ],
      cwd: app.dir,
      env,
      stdout: "null",
      stderr: "null",
    }).spawn();

    try {
      await waitForHttp(
        `${baseUrl}/api/version/`,
        (status, body) => status === 200 && body.includes('"version":1'),
      );

      const htmlRes = await fetch(`${baseUrl}/`);
      const htmlBody = await htmlRes.text();
      assertStringIncludes(htmlBody, "<h1>Template v1</h1>");
      assertEquals(htmlBody.includes("data-alexi-live-reload"), false);
    } finally {
      await stopProcess(proc);
      await Deno.remove(app.dir, { recursive: true }).catch(() => {});
    }
  },
});
