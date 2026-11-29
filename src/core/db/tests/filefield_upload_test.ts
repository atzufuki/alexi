/**
 * Tests for automatic FileField / ImageField upload to storage on model save
 * (Issue #426)
 *
 * Covers:
 * - Manager.create() with File and Blob on ImageField / FileField
 * - Model.save() (insert, update, partial updateFields)
 * - No double-upload when value is already a string path (e.g. from DRF ModelSerializer)
 * - No re-upload when re-saving an already-persisted model
 * - Unique filename generation (no collisions across uploads with identical filenames)
 * - uploadTo string (with/without trailing slash, empty) and callable (full path & dir)
 * - Validation runs before upload (no orphaned files on FieldValidationError)
 * - Clear error when storage is not configured and a File/Blob is assigned
 * - Saving null / string path works without storage configured
 * - Manager.bulkCreate(), Manager.bulkUpdate(), Manager.update(), Manager.updateOrCreate()
 * - QuerySet.update() and QuerySet.save()
 * - Field-level custom storage (Storage instance, alias string, factory)
 * - Path traversal filename sanitization
 * - FileSystemStorage end-to-end persistence
 *
 * @module
 */

import {
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertRejects,
} from "jsr:@std/assert@1";
import { AutoField, CharField, Manager, Model } from "../mod.ts";
import { FieldValidationError, FileField, ImageField } from "../fields/mod.ts";
import { DenoKVBackend } from "../backends/denokv/mod.ts";
import { registerBackend, reset } from "../setup.ts";
import { configureStorages, resetStorage } from "../../storage/mod.ts";
import { MemoryStorage } from "../../storage/backends/memory.ts";
import { FileSystemStorage } from "../../storage/backends/filesystem.ts";

// ---------------------------------------------------------------------------
// Test Models
// ---------------------------------------------------------------------------

class PlantModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  photo = new ImageField({ uploadTo: "plants/", null: true, blank: true });
  careSheet = new FileField({
    uploadTo: "sheets",
    allowedExtensions: [".pdf", ".txt"],
    maxSize: 2048,
    null: true,
    blank: true,
  });

  static objects = new Manager(PlantModel);
  static override meta = { dbTable: "plants_upload_test" };
}

class DynamicPathModel extends Model {
  id = new AutoField({ primaryKey: true });
  slug = new CharField({ maxLength: 100 });
  fullPathFile = new FileField({
    uploadTo: (instance, filename) => {
      const slug = (instance as DynamicPathModel).slug.get() ?? "unknown";
      return `users/${slug}/${filename}`;
    },
    null: true,
    blank: true,
  });
  dirPathFile = new FileField({
    uploadTo: (instance) => {
      const slug = (instance as DynamicPathModel).slug.get() ?? "unknown";
      return `dirs/${slug}/`;
    },
    null: true,
    blank: true,
  });
  rootFile = new FileField({ uploadTo: "", null: true, blank: true });

  static objects = new Manager(DynamicPathModel);
  static override meta = { dbTable: "dynamic_path_upload_test" };
}

class CustomStorageModel extends Model {
  id = new AutoField({ primaryKey: true });
  aliasFile = new FileField({
    uploadTo: "aliased/",
    storage: "archive",
    null: true,
    blank: true,
  });

  static objects = new Manager(CustomStorageModel);
  static override meta = { dbTable: "custom_storage_upload_test" };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function setupEnv(): Promise<{
  backend: DenoKVBackend;
  storage: MemoryStorage;
}> {
  const backend = new DenoKVBackend({
    name: `upload_test_${crypto.randomUUID()}`,
    path: ":memory:",
  });
  await backend.connect();
  registerBackend("default", backend);

  const storage = new MemoryStorage({ baseUrl: "/uploads/" });
  configureStorages({ default: storage });

  return { backend, storage };
}

async function teardownEnv(backend: DenoKVBackend): Promise<void> {
  resetStorage();
  await reset();
  await backend.disconnect();
}

function makeJpeg(content = "fake-jpeg-bytes", name = "photo.jpg"): File {
  return new File([content], name, { type: "image/jpeg" });
}

function makePdf(content = "fake-pdf-bytes", name = "guide.pdf"): File {
  return new File([content], name, { type: "application/pdf" });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

Deno.test({
  name:
    "Manager.create: automatically uploads File on ImageField and FileField and stores path string",
  async fn() {
    const { backend, storage } = await setupEnv();

    try {
      const photo = makeJpeg("monstera-bytes", "monstera.jpg");
      const sheet = makePdf("care-instructions", "care.pdf");

      const created = await PlantModel.objects.create({
        name: "Monstera",
        photo,
        careSheet: sheet,
      });

      const photoPath = created.photo.get();
      const sheetPath = created.careSheet.get();

      assertEquals(typeof photoPath, "string");
      assertEquals(typeof sheetPath, "string");
      assertNotEquals(photoPath, "[object Object]");
      assertMatch(photoPath!, /^plants\/monstera_[a-z0-9]+\.jpg$/);
      assertMatch(sheetPath!, /^sheets\/care_[a-z0-9]+\.pdf$/);

      // Verify files actually exist in storage with matching contents & contentType
      assertEquals(await storage.exists(photoPath!), true);
      assertEquals(await storage.exists(sheetPath!), true);
      assertEquals(
        await new Response(await storage.open(photoPath!)).text(),
        "monstera-bytes",
      );
      assertEquals(
        (await storage.getMetadata(photoPath!)).contentType,
        "image/jpeg",
      );
      assertEquals(
        (await storage.getMetadata(sheetPath!)).contentType,
        "application/pdf",
      );

      // Re-reading from DB returns the exact stored path string (not "[object Object]")
      const fetched = await PlantModel.objects.get({ id: created.id.get()! });
      assertEquals(fetched.photo.get(), photoPath);
      assertEquals(fetched.careSheet.get(), sheetPath);
    } finally {
      await teardownEnv(backend);
    }
  },
});

Deno.test({
  name:
    "Model.save: uploads File on insert and on update without re-uploading unchanged path",
  async fn() {
    const { backend, storage } = await setupEnv();

    try {
      const plant = new PlantModel();
      plant.name.set("Fern");
      plant.photo.set(makeJpeg("fern-v1", "fern.jpg"));
      await plant.save();

      const firstPath = plant.photo.get()!;
      assertMatch(firstPath, /^plants\/fern_[a-z0-9]+\.jpg$/);
      assertEquals(storage.count, 1);

      // Re-saving after changing another field must NOT double-upload
      plant.name.set("Boston Fern");
      await plant.save();
      assertEquals(plant.photo.get(), firstPath);
      assertEquals(storage.count, 1);

      // Assigning a new File and saving uploads the replacement
      plant.photo.set(makeJpeg("fern-v2", "fern_new.jpg"));
      await plant.save();
      const secondPath = plant.photo.get()!;
      assertMatch(secondPath, /^plants\/fern_new_[a-z0-9]+\.jpg$/);
      assertNotEquals(secondPath, firstPath);
      assertEquals(storage.count, 2);

      const fetched = await PlantModel.objects.get({ id: plant.id.get()! });
      assertEquals(fetched.photo.get(), secondPath);
      assertEquals(
        await new Response(await storage.open(secondPath)).text(),
        "fern-v2",
      );
    } finally {
      await teardownEnv(backend);
    }
  },
});

Deno.test({
  name:
    "FileField / ImageField: supports plain Blob values and derives extension from MIME type",
  async fn() {
    const { backend, storage } = await setupEnv();

    try {
      const imageBlob = new Blob(["png-data"], { type: "image/png" });
      const rawBlob = new Blob(["raw-bytes"]);

      const plant = await PlantModel.objects.create({
        name: "Cactus",
        photo: imageBlob,
        careSheet: rawBlob,
      });

      const photoPath = plant.photo.get()!;
      const sheetPath = plant.careSheet.get()!;

      assertMatch(photoPath, /^plants\/file_[a-z0-9]+\.png$/);
      assertMatch(sheetPath, /^sheets\/file_[a-z0-9]+$/);
      assertEquals(await storage.exists(photoPath), true);
      assertEquals(await storage.exists(sheetPath), true);
      assertEquals(
        (await storage.getMetadata(photoPath)).contentType,
        "image/png",
      );
    } finally {
      await teardownEnv(backend);
    }
  },
});

Deno.test({
  name:
    "ImageField: rejects Blob with disallowed MIME type before uploading anything",
  async fn() {
    const { backend, storage } = await setupEnv();

    try {
      const badBlob = new Blob(["not-an-image"], { type: "text/plain" });

      await assertRejects(
        () => PlantModel.objects.create({ name: "Bad", photo: badBlob }),
        FieldValidationError,
      );
      assertEquals(storage.count, 0);
    } finally {
      await teardownEnv(backend);
    }
  },
});

Deno.test({
  name:
    "Validation runs across all FileFields before uploading any file (no orphaned uploads)",
  async fn() {
    const { backend, storage } = await setupEnv();

    try {
      // photo is valid, careSheet has disallowed extension (.exe)
      const validPhoto = makeJpeg("good-photo", "good.jpg");
      const badSheet = new File(["bad"], "malware.exe", {
        type: "application/octet-stream",
      });

      await assertRejects(
        () =>
          PlantModel.objects.create({
            name: "Orphan Check",
            photo: validPhoto,
            careSheet: badSheet,
          }),
        FieldValidationError,
      );

      // Even though photo was valid and declared first, nothing was uploaded
      assertEquals(storage.count, 0);
    } finally {
      await teardownEnv(backend);
    }
  },
});

Deno.test({
  name:
    "Unique filename generation prevents overwriting when two models upload the same filename",
  async fn() {
    const { backend, storage } = await setupEnv();

    try {
      const p1 = await PlantModel.objects.create({
        name: "Plant 1",
        photo: makeJpeg("content-1", "photo.jpg"),
      });
      const p2 = await PlantModel.objects.create({
        name: "Plant 2",
        photo: makeJpeg("content-2", "photo.jpg"),
      });

      assertNotEquals(p1.photo.get(), p2.photo.get());
      assertEquals(storage.count, 2);
      assertEquals(
        await new Response(await storage.open(p1.photo.get()!)).text(),
        "content-1",
      );
      assertEquals(
        await new Response(await storage.open(p2.photo.get()!)).text(),
        "content-2",
      );
    } finally {
      await teardownEnv(backend);
    }
  },
});

Deno.test({
  name:
    "No double-upload when passing an already-uploaded string path (e.g. from DRF serializer)",
  async fn() {
    const { backend, storage } = await setupEnv();

    try {
      // Simulate DRF ModelSerializer having already uploaded the file
      const existingPath = await storage.save(
        "plants/preuploaded.jpg",
        makeJpeg("preuploaded"),
      );
      assertEquals(storage.count, 1);

      const plant = await PlantModel.objects.create({
        name: "Preuploaded",
        photo: existingPath,
      });

      assertEquals(plant.photo.get(), "plants/preuploaded.jpg");
      // Still exactly 1 file in storage — no second upload
      assertEquals(storage.count, 1);
    } finally {
      await teardownEnv(backend);
    }
  },
});

Deno.test({
  name:
    "uploadTo callback receives model instance and supports full path, trailing-slash dir, and empty uploadTo",
  async fn() {
    const { backend, storage } = await setupEnv();

    try {
      const doc = await DynamicPathModel.objects.create({
        slug: "alice",
        fullPathFile: new File(["a"], "doc.txt", { type: "text/plain" }),
        dirPathFile: new File(["b"], "notes.txt", { type: "text/plain" }),
        rootFile: new File(["c"], "root.txt", { type: "text/plain" }),
      });

      assertMatch(
        doc.fullPathFile.get()!,
        /^users\/alice\/doc_[a-z0-9]+\.txt$/,
      );
      assertMatch(
        doc.dirPathFile.get()!,
        /^dirs\/alice\/notes_[a-z0-9]+\.txt$/,
      );
      assertMatch(doc.rootFile.get()!, /^root_[a-z0-9]+\.txt$/);
      assertEquals(storage.count, 3);
    } finally {
      await teardownEnv(backend);
    }
  },
});

Deno.test({
  name:
    "Throws clear error when storage is not configured and a File is assigned, while null/string saves still work",
  async fn() {
    const backend = new DenoKVBackend({
      name: `no_storage_${crypto.randomUUID()}`,
      path: ":memory:",
    });
    await backend.connect();
    registerBackend("default", backend);
    resetStorage();

    try {
      // Saving without a File (null or pre-existing string path) works without storage
      const ok1 = await PlantModel.objects.create({ name: "No Photo" });
      assertEquals(ok1.photo.get(), null);

      const ok2 = await PlantModel.objects.create({
        name: "Existing Path",
        photo: "plants/existing.jpg",
      });
      assertEquals(ok2.photo.get(), "plants/existing.jpg");

      // Saving a File without storage configured throws instead of persisting "[object Object]"
      await assertRejects(
        () =>
          PlantModel.objects.create({
            name: "Needs Storage",
            photo: makeJpeg("data"),
          }),
        Error,
        'Storage "default" is not configured',
      );
    } finally {
      resetStorage();
      await reset();
      await backend.disconnect();
    }
  },
});

Deno.test({
  name:
    "Model.save({ updateFields }): only uploads FileFields included in updateFields",
  async fn() {
    const { backend, storage } = await setupEnv();

    try {
      const plant = await PlantModel.objects.create({ name: "Succulent" });

      // Assign a pending file to photo, but only save ["name"]
      plant.name.set("Jade Plant");
      plant.photo.set(makeJpeg("pending-photo", "jade.jpg"));
      await plant.save({ updateFields: ["name"] });

      // Photo should NOT have been uploaded yet
      assertEquals(storage.count, 0);

      // Now save with updateFields: ["photo"]
      await plant.save({ updateFields: ["photo"] });
      assertEquals(storage.count, 1);
      assertMatch(plant.photo.get()!, /^plants\/jade_[a-z0-9]+\.jpg$/);

      const fetched = await PlantModel.objects.get({ id: plant.id.get()! });
      assertEquals(fetched.name.get(), "Jade Plant");
      assertEquals(fetched.photo.get(), plant.photo.get());
    } finally {
      await teardownEnv(backend);
    }
  },
});

Deno.test({
  name:
    "Manager.bulkCreate, bulkUpdate, update, updateOrCreate and QuerySet.update/save upload files",
  async fn() {
    const { backend, storage } = await setupEnv();

    try {
      // 1. bulkCreate
      const plants = await PlantModel.objects.bulkCreate([
        { name: "P1", photo: makeJpeg("p1", "p1.jpg") },
        { name: "P2", photo: makeJpeg("p2", "p2.jpg") },
      ]);
      assertEquals(plants.length, 2);
      assertMatch(plants[0].photo.get()!, /^plants\/p1_[a-z0-9]+\.jpg$/);
      assertMatch(plants[1].photo.get()!, /^plants\/p2_[a-z0-9]+\.jpg$/);
      assertEquals(storage.count, 2);

      // 2. bulkCreate validation failure does not upload earlier items
      await assertRejects(
        () =>
          PlantModel.objects.bulkCreate([
            { name: "Good", photo: makeJpeg("good", "good.jpg") },
            {
              name: "Bad",
              photo: new File(["bad"], "bad.txt", { type: "text/plain" }),
            },
          ]),
        FieldValidationError,
      );
      assertEquals(storage.count, 2);

      // 3. Manager.update
      plants[0].photo.set(makeJpeg("p1-v2", "p1_v2.jpg"));
      await PlantModel.objects.update(plants[0]);
      assertMatch(plants[0].photo.get()!, /^plants\/p1_v2_[a-z0-9]+\.jpg$/);
      assertEquals(storage.count, 3);

      // 4. Manager.updateOrCreate (update branch)
      const [updated, created] = await PlantModel.objects.updateOrCreate(
        { id: plants[0].id.get()! },
        { photo: makeJpeg("p1-v3", "p1_v3.jpg") },
      );
      assertEquals(created, false);
      assertMatch(updated.photo.get()!, /^plants\/p1_v3_[a-z0-9]+\.jpg$/);
      assertEquals(storage.count, 4);

      // 5. Manager.bulkUpdate
      plants[1].photo.set(makeJpeg("p2-v2", "p2_v2.jpg"));
      await PlantModel.objects.bulkUpdate([plants[1]], ["photo"]);
      assertMatch(plants[1].photo.get()!, /^plants\/p2_v2_[a-z0-9]+\.jpg$/);
      assertEquals(storage.count, 5);

      // 6. QuerySet.update
      await PlantModel.objects.filter({ id: plants[0].id.get()! }).update({
        photo: makeJpeg("p1-qs", "p1_qs.jpg"),
      });
      const afterQsUpdate = await PlantModel.objects.get({
        id: plants[0].id.get()!,
      });
      assertMatch(afterQsUpdate.photo.get()!, /^plants\/p1_qs_[a-z0-9]+\.jpg$/);
      assertEquals(storage.count, 6);

      // 7. QuerySet.save
      const qs = await PlantModel.objects.filter({ id: plants[1].id.get()! })
        .fetch();
      qs.array()[0].photo.set(makeJpeg("p2-qssave", "p2_qssave.jpg"));
      const saveRes = await qs.save();
      assertEquals(saveRes.updated, 1);
      assertEquals(saveRes.failed, 0);
      assertMatch(
        qs.array()[0].photo.get()!,
        /^plants\/p2_qssave_[a-z0-9]+\.jpg$/,
      );
      assertEquals(storage.count, 7);
    } finally {
      await teardownEnv(backend);
    }
  },
});

Deno.test({
  name: "FileField supports field-level storage alias override via STORAGES",
  async fn() {
    const { backend, storage: defaultStorage } = await setupEnv();
    const archiveStorage = new MemoryStorage({ baseUrl: "/archive/" });
    configureStorages({ default: defaultStorage, archive: archiveStorage });

    try {
      const record = await CustomStorageModel.objects.create({
        aliasFile: new File(["archived"], "backup.txt", { type: "text/plain" }),
      });

      const storedPath = record.aliasFile.get()!;
      assertMatch(storedPath, /^aliased\/backup_[a-z0-9]+\.txt$/);
      assertEquals(defaultStorage.count, 0);
      assertEquals(archiveStorage.count, 1);
      assertEquals(await archiveStorage.exists(storedPath), true);
    } finally {
      await teardownEnv(backend);
    }
  },
});

Deno.test({
  name: "Path traversal segments in File.name are stripped to basename",
  async fn() {
    const { backend, storage } = await setupEnv();

    try {
      const traversalFile = new File(["img"], "../../etc/passwd.jpg", {
        type: "image/jpeg",
      });
      const plant = await PlantModel.objects.create({
        name: "Safe Plant",
        photo: traversalFile,
      });

      const photoPath = plant.photo.get()!;
      assertMatch(photoPath, /^plants\/passwd_[a-z0-9]+\.jpg$/);
      assertEquals(photoPath.includes(".."), false);
      assertEquals(await storage.exists(photoPath), true);
    } finally {
      await teardownEnv(backend);
    }
  },
});

Deno.test({
  name:
    "FileSystemStorage end-to-end: uploads image to disk and stores path in DB",
  async fn() {
    const tempDir = await Deno.makeTempDir({ prefix: "alexi_426_" });
    const backend = new DenoKVBackend({
      name: `fs_test_${crypto.randomUUID()}`,
      path: ":memory:",
    });
    await backend.connect();
    registerBackend("default", backend);

    const fsStorage = new FileSystemStorage({
      location: tempDir,
      baseUrl: "/media/",
    });
    configureStorages({ default: fsStorage });

    try {
      const plant = await PlantModel.objects.create({
        name: "Orchid",
        photo: makeJpeg("real-orchid-bytes", "orchid.jpg"),
      });

      const storedPath = plant.photo.get()!;
      assertMatch(storedPath, /^plants\/orchid_[a-z0-9]+\.jpg$/);
      assertEquals(await fsStorage.exists(storedPath), true);
      assertEquals(
        await new Response(await fsStorage.open(storedPath)).text(),
        "real-orchid-bytes",
      );
      assertEquals(await fsStorage.url(storedPath), `/media/${storedPath}`);
    } finally {
      resetStorage();
      await reset();
      await backend.disconnect();
      await Deno.remove(tempDir, { recursive: true });
    }
  },
});
