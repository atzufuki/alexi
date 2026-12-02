# File Storage

Alexi provides a Django 4.2+-aligned file storage abstraction in
`@alexi/core/storage`. It defines a unified `Storage` API with named storage
aliases (`STORAGES` / `storages`) that works across local filesystems, in-memory
test stores, S3-compatible object stores (AWS S3, Cloudflare R2, Google Cloud
Storage, MinIO), and Firebase Cloud Storage.

## Overview

The storage system has two parts:

1. **`@alexi/core/storage`** — the `Storage` abstract base class,
   `SuspiciousFileOperation` error, and the Django 4.2+ `STORAGES` registry
   helpers (`configureStorages`, `storages`, `getStorage`, `setStorage`,
   `resetStorage`).
2. **Backend subpaths** — concrete implementations imported from
   `@alexi/core/storage/backends/<name>`:
   - `@alexi/core/storage/backends/filesystem` (`FileSystemStorage`)
   - `@alexi/core/storage/backends/memory` (`MemoryStorage`)
   - `@alexi/core/storage/backends/s3` (`S3Storage`)
   - `@alexi/core/storage/backends/firebase` (`FirebaseStorage`)

```typescript
import { configureStorages, getStorage } from "@alexi/core/storage";
import { FileSystemStorage } from "@alexi/core/storage/backends/filesystem";

configureStorages({
  default: new FileSystemStorage({
    location: "./uploads",
    baseUrl: "/uploads/",
  }),
});

const storage = getStorage();
const file = new File(["Hello"], "hello.txt", { type: "text/plain" });
const savedName = await storage.save("documents/hello.txt", file);
const url = await storage.url(savedName);
// url === "/uploads/documents/hello.txt"
```

## Configuration

### Django 4.2+ `STORAGES` Setting

Configure named storage backends (`default` for uploads, `staticfiles` for
collected static assets, and any custom aliases) in `project/settings.ts`. Each
alias accepts either a `{ BACKEND: Storage }` descriptor (matching Django 4.2+)
or a `Storage` instance directly:

```typescript
// project/settings.ts
import { FileSystemStorage } from "@alexi/core/storage/backends/filesystem";
import { StaticFilesStorage } from "@alexi/core/staticfiles";

export const STORAGES = {
  default: {
    BACKEND: new FileSystemStorage({
      location: "./media",
      baseUrl: "/media/",
    }),
  },
  staticfiles: {
    BACKEND: new StaticFilesStorage({
      location: "./static",
      baseUrl: "/static/",
    }),
  },
};
```

Or using direct `Storage` instances:

```typescript
// project/settings.ts
import { FileSystemStorage } from "@alexi/core/storage/backends/filesystem";
import { S3Storage } from "@alexi/core/storage/backends/s3";
import { StaticFilesStorage } from "@alexi/core/staticfiles";

export const STORAGES = {
  default: new FileSystemStorage({ location: "./media", baseUrl: "/media/" }),
  staticfiles: new StaticFilesStorage({
    location: "./static",
    baseUrl: "/static/",
  }),
  archives: new S3Storage({
    bucket: "my-archives",
    endpoint: "https://s3.eu-west-1.amazonaws.com",
    region: "eu-west-1",
    accessKeyId: Deno.env.get("AWS_ACCESS_KEY_ID")!,
    secretAccessKey: Deno.env.get("AWS_SECRET_ACCESS_KEY")!,
  }),
};
```

`@alexi/core` automatically registers every alias in `STORAGES` during
application startup via `configureStorages(settings.STORAGES)`.

### Accessing Named Storages

Use `storages.get(alias)` or `getStorage(alias)` (default alias `"default"`):

```typescript
import { getStorage, storages } from "@alexi/core/storage";

const defaultStorage = getStorage(); // alias "default"
const staticStorage = storages.get("staticfiles");
const archiveStorage = getStorage("archives");
```

### Manual Setup (Scripts & Tests)

Call `configureStorages()` or `setStorage(backend, alias?)` directly when
running outside `getHttpApplication()`:

```typescript
import { configureStorages, setStorage } from "@alexi/core/storage";
import { MemoryStorage } from "@alexi/core/storage/backends/memory";

configureStorages({
  default: new MemoryStorage(),
  staticfiles: new MemoryStorage(),
});

// Or register a single alias:
setStorage(new MemoryStorage(), "default");
```

## Storage API

All backends implement the `Storage` abstract class and enforce path-traversal
protection (throwing `SuspiciousFileOperation` on attempts to escape the storage
root with `..`, backslashes, or null bytes).

### `save()`

Save a file to storage. Returns the final storage-relative name (may differ from
the requested name if a collision is resolved):

```typescript
const file = new File(["content"], "report.pdf", { type: "application/pdf" });
const savedName = await storage.save("reports/report.pdf", file);
```

### `open()`

Open a file for reading, returning a `ReadableStream`:

```typescript
const stream = await storage.open("reports/report.pdf");
const response = new Response(stream, {
  headers: { "Content-Type": "application/pdf" },
});
```

### `delete()`

Delete a file from storage:

```typescript
await storage.delete("reports/old-report.pdf");
```

### `exists()`

Check if a file exists:

```typescript
if (await storage.exists("reports/report.pdf")) {
  // File exists
}
```

### `url()`

Get the public URL for a file:

```typescript
const url = await storage.url("reports/report.pdf");
// "/media/reports/report.pdf"
```

### `size()`

Get the file size in bytes:

```typescript
const bytes = await storage.size("reports/report.pdf");
console.log(`${bytes} bytes`);
```

### `listdir()`

List directory contents:

```typescript
const { dirs, files } = await storage.listdir("reports/");
console.log("Subdirectories:", dirs);
console.log("Files:", files);
```

### `getMetadata()`

Get file metadata (size, content type, timestamps):

```typescript
const meta = await storage.getMetadata("reports/report.pdf");
// { name, size, contentType, updatedAt, createdAt? }
```

### `signedUrl()`

Generate a temporary signed URL (for backends that support it; falls back to the
regular URL otherwise):

```typescript
const url = await storage.signedUrl("private/file.pdf", { expiresIn: 3600 });
```

## Backends

### `FileSystemStorage`

Local filesystem storage — suitable for development and self-hosted deployments.
All paths are validated with `safeJoin` to block path-traversal attacks.

```typescript
import { FileSystemStorage } from "@alexi/core/storage/backends/filesystem";

const storage = new FileSystemStorage({
  location: "./media", // directory on disk (created automatically)
  baseUrl: "/media/", // URL prefix for generated public URLs
  allowOverwrite: false, // append unique suffix on collision (default)
});
```

| Option           | Type      | Default     | Description                                    |
| ---------------- | --------- | ----------- | ---------------------------------------------- |
| `location`       | `string`  | —           | Path to root upload directory (required)       |
| `baseUrl`        | `string`  | `"/media/"` | URL prefix for `storage.url()`                 |
| `allowOverwrite` | `boolean` | `false`     | When `true`, overwrite existing files silently |

**Serving uploaded files in development** — add `mediaFilesMiddleware` from
`@alexi/core/staticfiles` to `MIDDLEWARE`:

```typescript
// project/settings.ts
import { mediaFilesMiddleware } from "@alexi/core/staticfiles";

export const MIDDLEWARE = [
  mediaFilesMiddleware({ mediaRoot: "./media", mediaUrl: "/media/" }),
];
```

Or stream files from a custom view using `getStorage()`:

```typescript
// views.ts
import { getStorage, SuspiciousFileOperation } from "@alexi/core/storage";

export async function mediaView(
  _request: Request,
  params: Record<string, string>,
): Promise<Response> {
  const storage = getStorage();
  const name = params["path"];

  try {
    if (!(await storage.exists(name))) {
      return new Response("Not Found", { status: 404 });
    }

    const stream = await storage.open(name);
    const meta = await storage.getMetadata(name);
    return new Response(stream, {
      headers: { "Content-Type": meta.contentType },
    });
  } catch (error) {
    if (error instanceof SuspiciousFileOperation) {
      return new Response("Forbidden", { status: 403 });
    }
    throw error;
  }
}

// urls.ts
import { path } from "@alexi/core/urls";

export const urlpatterns = [
  path("media/<path:path>", mediaView),
];
```

### `S3Storage`

Pure-TypeScript S3-compatible object storage using AWS Signature V4. Works with
AWS S3, Cloudflare R2, Google Cloud Storage (S3 interoperability), and MinIO —
with zero npm/FFI dependencies so it runs cleanly on Deno Deploy:

```typescript
import { S3Storage } from "@alexi/core/storage/backends/s3";

export const STORAGES = {
  default: {
    BACKEND: new S3Storage({
      bucket: "my-bucket",
      endpoint: "https://s3.eu-west-1.amazonaws.com",
      region: "eu-west-1",
      accessKeyId: Deno.env.get("AWS_ACCESS_KEY_ID")!,
      secretAccessKey: Deno.env.get("AWS_SECRET_ACCESS_KEY")!,
      basePath: "uploads/",
    }),
  },
};
```

### `MemoryStorage`

In-memory storage — intended for unit tests. Data is lost when the process ends:

```typescript
import { MemoryStorage } from "@alexi/core/storage/backends/memory";

const storage = new MemoryStorage();
```

### `FirebaseStorage`

Firebase Cloud Storage backend for browser and server applications:

```typescript
import { FirebaseStorage } from "@alexi/core/storage/backends/firebase";

export const STORAGES = {
  default: {
    BACKEND: new FirebaseStorage({
      bucket: "my-project.appspot.com",
      basePath: "uploads/",
      getAuthToken: async () =>
        (await firebase.auth().currentUser?.getIdToken()) ?? "",
    }),
  },
};
```

## File Upload Pattern

A server-side upload handler can either pass a `File` or `Blob` directly to a
model's `FileField` / `ImageField` (`post.cover.set(file)` — auto-uploaded on
`await post.save()`) or save manually via `getStorage()`:

```typescript
import { getStorage } from "@alexi/core/storage";
import { PostModel } from "./models.ts";

export async function postCreateView(request: Request): Promise<Response> {
  const formData = await request.formData();
  const title = String(formData.get("title") ?? "");
  const coverFile = formData.get("cover") as File | null;

  const post = new PostModel();
  post.title.set(title);

  if (coverFile && coverFile.size > 0) {
    // Option A: Auto-upload via FileField / ImageField on save()
    post.cover.set(coverFile);

    // Option B: Save manually via getStorage()
    // const storage = getStorage();
    // const uploadPath = post.cover.getUploadPath(coverFile.name);
    // post.cover.set(await storage.save(uploadPath, coverFile));
  }

  await post.save();
  return Response.redirect(new URL("/posts/", request.url), 302);
}
```

HTML forms that upload files must set `enctype="multipart/form-data"` and
include `{% csrf_token %}`:

```html
<form method="POST" enctype="multipart/form-data">
  {% csrf_token %}
  <input type="text" name="title" />
  <input type="file" name="cover" accept="image/*" />
  <button type="submit">Create</button>
</form>
```

## Testing with `MemoryStorage`

Use `MemoryStorage` with `configureStorages()` and `resetStorage()` in tests to
avoid touching the filesystem:

```typescript
import { assertEquals } from "@std/assert";
import {
  configureStorages,
  getStorage,
  resetStorage,
} from "@alexi/core/storage";
import { MemoryStorage } from "@alexi/core/storage/backends/memory";

Deno.test("upload cover image", async () => {
  configureStorages({ default: new MemoryStorage() });

  try {
    const storage = getStorage();
    const file = new File(["img"], "photo.png", { type: "image/png" });
    const name = await storage.save("covers/photo.png", file);

    assertEquals(await storage.exists(name), true);
    assertEquals(await storage.url(name), `/media/${name}`);
  } finally {
    resetStorage();
  }
});
```
