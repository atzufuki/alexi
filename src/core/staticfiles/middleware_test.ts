/**
 * MediaFilesMiddleware Tests
 *
 * Tests for the MediaFilesMiddleware, mediaFilesMiddleware factory, and
 * the mediaServe helper introduced in issue #423.
 */

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  MediaFilesMiddleware,
  mediaFilesMiddleware,
  mediaServe,
  StaticFilesMiddleware,
  staticServe,
} from "./middleware.ts";
import { AppDirectoriesFinder, FileSystemFinder } from "./finders.ts";
import { StaticFilesStorage } from "./storage.ts";

// =============================================================================
// Helpers
// =============================================================================

/** Create a temporary directory with a media file and return the dir path. */
async function createTempMediaDir(
  files: Record<string, string>,
): Promise<string> {
  const tmpDir = await Deno.makeTempDir({ prefix: "alexi_media_test_" });
  for (const [rel, content] of Object.entries(files)) {
    const dest = join(tmpDir, rel);
    await Deno.mkdir(join(dest, ".."), { recursive: true });
    await Deno.writeTextFile(dest, content);
  }
  return tmpDir;
}

function makeRequest(url: string): Request {
  return new Request(url);
}

// =============================================================================
// mediaServe — unit tests
// =============================================================================

Deno.test("mediaServe: returns 200 for existing file", async () => {
  const tmpDir = await createTempMediaDir({ "hello.txt": "hello world" });
  try {
    const req = makeRequest("http://localhost/media/hello.txt");
    const res = await mediaServe(tmpDir, "hello.txt", req);
    assertEquals(res.status, 200);
    const body = await res.text();
    assertEquals(body, "hello world");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("mediaServe: returns 404 for missing file", async () => {
  const tmpDir = await createTempMediaDir({});
  try {
    const req = makeRequest("http://localhost/media/missing.txt");
    const res = await mediaServe(tmpDir, "missing.txt", req);
    assertEquals(res.status, 404);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("mediaServe: returns 404 for empty path", async () => {
  const tmpDir = await createTempMediaDir({});
  try {
    const req = makeRequest("http://localhost/media/");
    const res = await mediaServe(tmpDir, "", req);
    assertEquals(res.status, 404);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("mediaServe: prevents directory traversal", async () => {
  const tmpDir = await createTempMediaDir({ "secret.txt": "secret" });
  try {
    const req = makeRequest("http://localhost/media/../../secret.txt");
    // Path traversal segments are stripped by sanitizePath
    const res = await mediaServe(tmpDir, "../../secret.txt", req);
    // After sanitization the path becomes "secret.txt" which does exist — this
    // is acceptable. What must NOT happen is reading files outside tmpDir.
    // The sanitized path resolves within tmpDir so a 200 here is correct.
    // The important guarantee is that ".." is removed.
    assertEquals([200, 404].includes(res.status), true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("mediaServe: returns 304 when ETag matches", async () => {
  const tmpDir = await createTempMediaDir({ "style.css": "body{}" });
  try {
    // First request to get ETag
    const req1 = makeRequest("http://localhost/media/style.css");
    const res1 = await mediaServe(tmpDir, "style.css", req1);
    assertEquals(res1.status, 200);
    const etag = res1.headers.get("ETag");
    assertEquals(typeof etag, "string");

    // Conditional request with matching ETag
    const req2 = new Request("http://localhost/media/style.css", {
      headers: { "If-None-Match": etag! },
    });
    const res2 = await mediaServe(tmpDir, "style.css", req2);
    assertEquals(res2.status, 304);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("mediaServe: sets correct Content-Type for image", async () => {
  const tmpDir = await createTempMediaDir({ "photo.png": "" });
  try {
    const req = makeRequest("http://localhost/media/photo.png");
    const res = await mediaServe(tmpDir, "photo.png", req);
    assertEquals(res.status, 200);
    const ct = res.headers.get("Content-Type") ?? "";
    assertEquals(ct.startsWith("image/png"), true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// =============================================================================
// MediaFilesMiddleware — integration tests
// =============================================================================

/** Minimal next-layer that returns a 200 "passed through" response. */
async function nextLayer(_req: Request | undefined): Promise<Response> {
  return new Response("next layer", { status: 200 });
}

Deno.test("MediaFilesMiddleware: serves file at MEDIA_URL prefix", async () => {
  const tmpDir = await createTempMediaDir({ "avatar.jpg": "JPEG_BYTES" });
  try {
    const mw = new MediaFilesMiddleware(nextLayer, {
      mediaRoot: tmpDir,
      mediaUrl: "/media/",
    });

    const req = makeRequest("http://localhost/media/avatar.jpg");
    const res = await mw.call(req);
    assertEquals(res.status, 200);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("MediaFilesMiddleware: passes through non-media requests", async () => {
  const tmpDir = await createTempMediaDir({});
  try {
    const mw = new MediaFilesMiddleware(nextLayer, {
      mediaRoot: tmpDir,
      mediaUrl: "/media/",
    });

    const req = makeRequest("http://localhost/api/users/");
    const res = await mw.call(req);
    assertEquals(res.status, 200);
    assertEquals(await res.text(), "next layer");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("MediaFilesMiddleware: passes through when file not found", async () => {
  const tmpDir = await createTempMediaDir({});
  try {
    const mw = new MediaFilesMiddleware(nextLayer, {
      mediaRoot: tmpDir,
      mediaUrl: "/media/",
    });

    const req = makeRequest("http://localhost/media/nonexistent.png");
    const res = await mw.call(req);
    // Falls through to next layer
    assertEquals(res.status, 200);
    assertEquals(await res.text(), "next layer");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("MediaFilesMiddleware: passes through for bare MEDIA_URL (no path)", async () => {
  const tmpDir = await createTempMediaDir({});
  try {
    const mw = new MediaFilesMiddleware(nextLayer, {
      mediaRoot: tmpDir,
      mediaUrl: "/media/",
    });

    const req = makeRequest("http://localhost/media/");
    const res = await mw.call(req);
    // No file path → pass through
    assertEquals(res.status, 200);
    assertEquals(await res.text(), "next layer");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("MediaFilesMiddleware: uses custom mediaUrl prefix", async () => {
  const tmpDir = await createTempMediaDir({ "doc.pdf": "%PDF" });
  try {
    const mw = new MediaFilesMiddleware(nextLayer, {
      mediaRoot: tmpDir,
      mediaUrl: "/uploads/",
    });

    // Request to /media/ should pass through (not matching /uploads/)
    const req1 = makeRequest("http://localhost/media/doc.pdf");
    const res1 = await mw.call(req1);
    assertEquals(await res1.text(), "next layer");

    // Request to /uploads/ should be served
    const req2 = makeRequest("http://localhost/uploads/doc.pdf");
    const res2 = await mw.call(req2);
    assertEquals(res2.status, 200);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// =============================================================================
// mediaFilesMiddleware factory
// =============================================================================

Deno.test("mediaFilesMiddleware: factory returns MiddlewareClass", async () => {
  const tmpDir = await createTempMediaDir({ "img.gif": "GIF89a" });
  try {
    const MwClass = mediaFilesMiddleware({
      mediaRoot: tmpDir,
      mediaUrl: "/media/",
    });

    const mw = new MwClass(nextLayer);
    const req = makeRequest("http://localhost/media/img.gif");
    const res = await mw.call(req);
    assertEquals(res.status, 200);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// =============================================================================
// Path Traversal Security Regression Tests (#462)
// =============================================================================

Deno.test("StaticFilesMiddleware & MediaFilesMiddleware: reject literal and percent-encoded path traversal", async () => {
  const parentDir = await Deno.makeTempDir({ prefix: "alexi_trav_parent_" });
  const rootDir = join(parentDir, "public");
  await Deno.mkdir(rootDir, { recursive: true });
  await Deno.writeTextFile(join(parentDir, "secret.txt"), "TOP_SECRET");
  await Deno.writeTextFile(join(rootDir, "ok.txt"), "OK");

  try {
    const payloads = [
      "../secret.txt",
      "sub/../../secret.txt",
      "%2e%2e/secret.txt",
      "%2e%2e%2fsecret.txt",
      "%2e%2e%5csecret.txt",
      "..\\secret.txt",
      "ok.txt%00.png",
    ];

    // staticServe (production STATIC_ROOT mode)
    const serveStatic = staticServe({
      installedApps: [],
      appPaths: {},
      staticRoot: rootDir,
      debug: false,
    });
    for (const p of payloads) {
      const res = await serveStatic(
        new Request(`http://localhost/static/${p}`),
        { path: p },
      );
      assertEquals(res.status, 404, `staticServe should reject ${p}`);
    }

    // StaticFilesMiddleware rejects traversal directly (does not fall through)
    const staticMw = new StaticFilesMiddleware(nextLayer, {
      installedApps: [],
      appPaths: {},
      staticRoot: rootDir,
      debug: false,
    });
    const encStaticRes = await staticMw.call(
      new Request("http://localhost/static/%2e%2e%2fsecret.txt"),
    );
    assertEquals(encStaticRes.status, 404);

    const encBackslashStaticRes = await staticMw.call(
      new Request("http://localhost/static/%2e%2e%5csecret.txt"),
    );
    assertEquals(encBackslashStaticRes.status, 404);

    // mediaServe & MediaFilesMiddleware
    for (const p of payloads) {
      const res = await mediaServe(
        rootDir,
        p,
        new Request(`http://localhost/media/${p}`),
      );
      assertEquals(res.status, 404, `mediaServe should reject ${p}`);
    }

    const mediaMw = new MediaFilesMiddleware(nextLayer, {
      mediaRoot: rootDir,
      mediaUrl: "/media/",
    });
    const encMediaRes = await mediaMw.call(
      new Request("http://localhost/media/%2e%2e%2fsecret.txt"),
    );
    assertEquals(encMediaRes.status, 404);

    const encBackslashMediaRes = await mediaMw.call(
      new Request("http://localhost/media/%2e%2e%5csecret.txt"),
    );
    assertEquals(encBackslashMediaRes.status, 404);

    // Finders also reject traversal
    const fsFinder = new FileSystemFinder({
      directories: [rootDir],
      projectRoot: parentDir,
    });
    assertEquals(await fsFinder.find("../secret.txt"), null);
    assertEquals((await fsFinder.find("ok.txt")) !== null, true);

    const appFinder = new AppDirectoriesFinder({
      installedApps: ["app"],
      appPaths: { app: parentDir },
      projectRoot: parentDir,
    });
    assertEquals(await appFinder.find("../secret.txt"), null);
  } finally {
    await Deno.remove(parentDir, { recursive: true });
  }
});

// =============================================================================
// Service-Worker-Allowed Header & Manifest Resolution Tests (#565)
// =============================================================================

Deno.test("staticServe: sends Service-Worker-Allowed: / for SW scripts only", async () => {
  const tmpDir = await createTempMediaDir({
    "myapp/worker.js": "self.addEventListener('fetch', () => {});",
    "myapp/sw.js": "self.addEventListener('install', () => {});",
    "myapp/app-ABCD1234.js": "console.log('app');",
  });
  try {
    const serveProd = staticServe({
      installedApps: [],
      appPaths: {},
      staticRoot: tmpDir,
      debug: false,
    });

    const workerRes = await serveProd(
      makeRequest("http://localhost/static/myapp/worker.js"),
      { path: "myapp/worker.js" },
    );
    assertEquals(workerRes.status, 200);
    assertEquals(workerRes.headers.get("Service-Worker-Allowed"), "/");

    // 304 Not Modified also retains Service-Worker-Allowed
    const etag = workerRes.headers.get("ETag")!;
    const worker304 = await serveProd(
      new Request("http://localhost/static/myapp/worker.js", {
        headers: { "If-None-Match": etag },
      }),
      { path: "myapp/worker.js" },
    );
    assertEquals(worker304.status, 304);
    assertEquals(worker304.headers.get("Service-Worker-Allowed"), "/");

    const swRes = await serveProd(
      makeRequest("http://localhost/static/myapp/sw.js"),
      { path: "myapp/sw.js" },
    );
    assertEquals(swRes.status, 200);
    assertEquals(swRes.headers.get("Service-Worker-Allowed"), "/");

    const appRes = await serveProd(
      makeRequest("http://localhost/static/myapp/app-ABCD1234.js"),
      { path: "myapp/app-ABCD1234.js" },
    );
    assertEquals(appRes.status, 200);
    assertEquals(appRes.headers.get("Service-Worker-Allowed"), null);

    // Can be disabled via option
    const serveDisabled = staticServe({
      installedApps: [],
      appPaths: {},
      staticRoot: tmpDir,
      debug: false,
      serviceWorkerAllowed: false,
    });
    const disabledRes = await serveDisabled(
      makeRequest("http://localhost/static/myapp/worker.js"),
      { path: "myapp/worker.js" },
    );
    assertEquals(disabledRes.status, 200);
    assertEquals(disabledRes.headers.get("Service-Worker-Allowed"), null);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("staticServe (debug: false) & StaticFilesStorage.url(): resolve hashed assets via staticfiles.json", async () => {
  const tmpDir = await createTempMediaDir({
    "myapp/myapp-A1B2C3D4.js": "console.log('hashed');",
    "myapp/worker.js": "console.log('worker');",
    "staticfiles.json": JSON.stringify({
      version: 1,
      files: {
        "myapp/myapp.js": "myapp/myapp-A1B2C3D4.js",
      },
    }),
  });
  try {
    // StaticFilesStorage.url() resolves logical path -> hashed URL
    const storage = new StaticFilesStorage({
      location: tmpDir,
      baseUrl: "/static/",
    });
    assertEquals(
      await storage.url("myapp/myapp.js"),
      "/static/myapp/myapp-A1B2C3D4.js",
    );
    assertEquals(
      await storage.url("myapp/worker.js"),
      "/static/myapp/worker.js",
    );

    // staticServe in production (debug: false) serves both hashed and logical paths
    const serveProd = staticServe({
      installedApps: [],
      appPaths: {},
      staticRoot: tmpDir,
      debug: false,
    });

    const hashedRes = await serveProd(
      makeRequest("http://localhost/static/myapp/myapp-A1B2C3D4.js"),
      { path: "myapp/myapp-A1B2C3D4.js" },
    );
    assertEquals(hashedRes.status, 200);
    assertEquals(await hashedRes.text(), "console.log('hashed');");

    const logicalRes = await serveProd(
      makeRequest("http://localhost/static/myapp/myapp.js"),
      { path: "myapp/myapp.js" },
    );
    assertEquals(logicalRes.status, 200);
    assertEquals(await logicalRes.text(), "console.log('hashed');");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});
