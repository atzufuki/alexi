/**
 * Unit tests for Alexi's System Check Framework & `manage.ts check` command.
 *
 * @module
 */

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import {
  AutoField,
  CharField,
  ForeignKey,
  Manager,
  ManyToManyField,
  Model,
  OnDelete,
} from "../../db/mod.ts";
import { DenoKVBackend } from "../../db/backends/denokv/mod.ts";
import { MemoryStorage } from "../../storage/backends/memory.ts";
import {
  csrfMiddleware,
  CsrfViewMiddleware,
  SecurityMiddleware,
  securityMiddleware,
} from "../../middleware/mod.ts";
import {
  alexiManagementCommands,
  CheckCommand,
  CheckCritical,
  checkDatabaseSettings,
  CheckDebug,
  CheckError,
  CheckInfo,
  CheckLevel,
  CheckMessage,
  checkModels,
  CheckRegistry,
  checkSecurityDeploy,
  checkStorageSettings,
  checkUrlSettings,
  CheckWarning,
  Critical,
  Debug,
  DumpdataCommand,
  Error as CheckErrorAlias,
  Info,
  LoaddataCommand,
  registerBuiltinChecks,
  registerCheck,
  runChecks,
  Tags,
  unregisterCheck,
  Warning,
} from "../mod.ts";
import type { IConsole } from "../types.ts";
import type { GetApplicationSettings } from "../../get_application.ts";

// =============================================================================
// Helpers
// =============================================================================

class MockConsole implements IConsole {
  logs: string[] = [];
  errors: string[] = [];
  infos: string[] = [];
  warns: string[] = [];

  log(...args: unknown[]): void {
    this.logs.push(args.map(String).join(" "));
  }
  error(...args: unknown[]): void {
    this.errors.push(args.map(String).join(" "));
  }
  info(...args: unknown[]): void {
    this.infos.push(args.map(String).join(" "));
  }
  warn(...args: unknown[]): void {
    this.warns.push(args.map(String).join(" "));
  }
}

const STRONG_SECRET_KEY = "a9K!xP2#mQ7$vL4@nR8&wT1^yZ5*cF3(hJ6)bN0_dG9+kS2=uE7";

function makeHardenedSettings(
  overrides: Partial<GetApplicationSettings> = {},
): GetApplicationSettings {
  return {
    DEBUG: false,
    SECRET_KEY: STRONG_SECRET_KEY,
    ALLOWED_HOSTS: ["example.com", ".example.com"],
    MIDDLEWARE: [SecurityMiddleware, CsrfViewMiddleware],
    SECURE_HSTS_SECONDS: 31_536_000,
    SECURE_HSTS_INCLUDE_SUBDOMAINS: true,
    SECURE_HSTS_PRELOAD: true,
    SECURE_SSL_REDIRECT: true,
    SECURE_CONTENT_TYPE_NOSNIFF: true,
    SESSION_COOKIE_SECURE: true,
    STATIC_URL: "/static/",
    MEDIA_URL: "/media/",
    DATABASES: {
      default: new DenoKVBackend({ name: "check_test", path: ":memory:" }),
    },
    STORAGES: {
      default: { BACKEND: new MemoryStorage() },
    },
    ...overrides,
  };
}

// =============================================================================
// CheckMessage & Severity Level Tests
// =============================================================================

Deno.test("CheckMessage: severity subclasses set levels and aliases match", () => {
  const dbg = new Debug("debug msg", { id: "app.D001" });
  const info = new Info("info msg", { id: "app.I001" });
  const warn = new Warning("warn msg", {
    hint: "fix it",
    obj: "settings.DEBUG",
    id: "app.W001",
  });
  const err = new CheckErrorAlias("err msg", { id: "app.E001" });
  const crit = new Critical("crit msg", { id: "app.C001" });

  assertEquals(dbg.level, CheckLevel.DEBUG);
  assertEquals(info.level, CheckLevel.INFO);
  assertEquals(warn.level, CheckLevel.WARNING);
  assertEquals(err.level, CheckLevel.ERROR);
  assertEquals(crit.level, CheckLevel.CRITICAL);

  assert(dbg instanceof CheckDebug);
  assert(info instanceof CheckInfo);
  assert(warn instanceof CheckWarning);
  assert(err instanceof CheckError);
  assert(crit instanceof CheckCritical);
  assert(crit instanceof CheckMessage);

  assertEquals(warn.isSerious(), false);
  assertEquals(warn.isSerious(CheckLevel.WARNING), true);
  assertEquals(err.isSerious(), true);
  assertEquals(crit.isSerious(), true);

  assertEquals(
    warn.toString(),
    "settings.DEBUG: (app.W001) warn msg\n\tHINT: fix it",
  );
  assertEquals(dbg.toString(), "?: (app.D001) debug msg");
  assertEquals(warn.isSilenced(["app.W001"]), true);
  assertEquals(warn.isSilenced(["other.W001"]), false);
});

// =============================================================================
// CheckRegistry Tests
// =============================================================================

Deno.test("CheckRegistry: register, tag filtering, deploy checks, async checks, and silencing", async () => {
  const registry = new CheckRegistry();

  const customSync = () => [
    new CheckInfo("sync info", { id: "custom.I001" }),
    new CheckWarning("silenced warning", { id: "custom.W001" }),
  ];
  const customAsync = async () => {
    await Promise.resolve();
    return [new CheckError("async error", { id: "custom.E001" })];
  };
  const customDeploy = () => [
    new CheckWarning("deploy warning", { id: "custom.W999" }),
  ];

  registry.register(customSync, Tags.settings);
  registry.register(customAsync, Tags.models);
  registry.register(customDeploy, Tags.security, { deploy: true });

  // Normal run excludes deploy checks
  const normalResult = await registry.runChecksWithSummary({
    silencedSystemChecks: ["custom.W001"],
  });
  assertEquals(normalResult.silencedCount, 1);
  assertEquals(
    normalResult.messages.map((m) => m.id),
    ["custom.I001", "custom.E001"],
  );

  // Deploy run includes deploy checks
  const deployMsgs = await registry.runChecks({
    includeDeploymentChecks: true,
    silencedSystemChecks: ["custom.W001"],
  });
  assertEquals(
    deployMsgs.map((m) => m.id),
    ["custom.I001", "custom.E001", "custom.W999"],
  );

  // Tag filtering
  const modelOnly = await registry.runChecks({ tags: [Tags.models] });
  assertEquals(modelOnly.map((m) => m.id), ["custom.E001"]);

  // tagsAvailable
  assertEquals(registry.tagsAvailable(false).has(Tags.security), false);
  assertEquals(registry.tagsAvailable(true).has(Tags.security), true);

  // Unregister
  assertEquals(registry.unregister(customAsync), true);
  assertEquals(registry.unregister(customAsync), false);
  const afterUnregister = await registry.runChecks({
    silencedSystemChecks: ["custom.W001"],
  });
  assertEquals(afterUnregister.map((m) => m.id), ["custom.I001"]);
});

Deno.test("Global registerCheck / unregisterCheck / runChecks work together", async () => {
  const myCheck = () => [
    new CheckWarning("global custom warning", { id: "global_test.W001" }),
  ];

  registerCheck(myCheck, "custom_tag_test");
  try {
    const msgs = await runChecks({
      tags: ["custom_tag_test"],
      models: [],
      settings: null,
    });
    assertEquals(msgs.length, 1);
    assertEquals(msgs[0].id, "global_test.W001");
  } finally {
    unregisterCheck(myCheck);
  }
});

// =============================================================================
// Built-in Model Checks Tests
// =============================================================================

Deno.test("checkModels: detects duplicate dbTable names (models.E028)", () => {
  class DupA extends Model {
    id = new AutoField({ primaryKey: true });
    static override meta = { dbTable: "shared_table_e028" };
  }
  class DupB extends Model {
    id = new AutoField({ primaryKey: true });
    static override meta = { dbTable: "shared_table_e028" };
  }

  const msgs = checkModels({
    appConfigs: [],
    models: [DupA, DupB],
    settings: null,
    databases: null,
  });

  const dupErrors = msgs.filter((m) => m.id === "models.E028");
  assertEquals(dupErrors.length, 1);
  assertStringIncludes(dupErrors[0].msg, "shared_table_e028");
  assertStringIncludes(dupErrors[0].msg, "DupA");
  assertStringIncludes(dupErrors[0].msg, "DupB");
});

Deno.test("checkModels: ignores abstract models and detects invalid ModelMeta fields", () => {
  class AbstractBase extends Model {
    id = new AutoField({ primaryKey: true });
    static override meta = { abstract: true, dbTable: "abstract_table" };
  }

  class TagForCheck extends Model {
    id = new AutoField({ primaryKey: true });
    name = new CharField({ maxLength: 50 });
    static override meta = { dbTable: "check_tags_valid" };
  }

  class BrokenMetaModel extends Model {
    id = new AutoField({ primaryKey: true });
    title = new CharField({ maxLength: 100 });
    tags = new ManyToManyField(TagForCheck);

    static override meta = {
      dbTable: "broken_meta_model",
      ordering: ["-missingField", "tags"],
      indexes: [
        { fields: [] },
        { fields: ["nonexistentIdx"] },
        { fields: ["tags"] },
      ],
      uniqueTogether: [
        [],
        ["title", "noSuchCol"],
        ["tags"],
      ],
    };
  }

  const msgs = checkModels({
    appConfigs: [],
    models: [AbstractBase, TagForCheck, BrokenMetaModel],
    settings: null,
    databases: null,
  });

  const ids = msgs.map((m) => m.id);
  // ordering errors (missingField + M2M tags)
  assertEquals(ids.filter((id) => id === "models.E015").length, 2);
  // indexes + uniqueTogether empty & nonexistent field errors
  assertEquals(ids.filter((id) => id === "models.E012").length, 4);
  // indexes + uniqueTogether M2M field errors
  assertEquals(ids.filter((id) => id === "models.E013").length, 2);
});

Deno.test("checkModels: detects multiple PKs, SET_NULL without null:true, unresolved FK, invalid CharField", () => {
  class InvalidFieldsModel extends Model {
    id = new AutoField({ primaryKey: true });
    otherId = new CharField({ maxLength: 32, primaryKey: true });
    badChar = new CharField({ maxLength: 0 });
    brokenFk = new ForeignKey("NonExistentTargetModel", {
      onDelete: OnDelete.SET_NULL,
    });

    static override meta = { dbTable: "invalid_fields_model" };
  }

  const msgs = checkModels({
    appConfigs: [],
    models: [InvalidFieldsModel],
    settings: null,
    databases: null,
  });

  const ids = new Set(msgs.map((m) => m.id));
  assert(ids.has("models.E026"));
  assert(ids.has("fields.E121"));
  assert(ids.has("fields.E320"));
  assert(ids.has("fields.E300"));
});

Deno.test("checkModels: clean valid models produce zero messages", () => {
  class CleanAuthor extends Model {
    id = new AutoField({ primaryKey: true });
    name = new CharField({ maxLength: 100 });
    static objects = new Manager(CleanAuthor);
    static override meta = {
      dbTable: "clean_authors_check",
      ordering: ["name"],
      indexes: [{ fields: ["name"] }],
    };
  }

  class CleanPost extends Model {
    id = new AutoField({ primaryKey: true });
    title = new CharField({ maxLength: 200 });
    author = new ForeignKey(CleanAuthor, {
      onDelete: OnDelete.SET_NULL,
      null: true,
    });
    static objects = new Manager(CleanPost);
    static override meta = {
      dbTable: "clean_posts_check",
      ordering: ["-id"],
      uniqueTogether: [["title", "author"]],
    };
  }

  const msgs = checkModels({
    appConfigs: [],
    models: [CleanAuthor, CleanPost],
    settings: null,
    databases: null,
  });

  assertEquals(msgs, []);
});

// =============================================================================
// Built-in Database, Storage & URL Checks Tests
// =============================================================================

Deno.test("checkDatabaseSettings & checkStorageSettings & checkUrlSettings", () => {
  const emptySettings: GetApplicationSettings = {
    STATIC_URL: "/static",
    MEDIA_URL: "/media",
  };

  const dbMsgs = checkDatabaseSettings({
    appConfigs: [],
    models: [],
    settings: emptySettings,
    databases: null,
  });
  assertEquals(dbMsgs.map((m) => m.id), ["databases.W001"]);

  const dbNoDefault = checkDatabaseSettings({
    appConfigs: [],
    models: [],
    settings: {
      DATABASES: {
        secondary: new DenoKVBackend({ name: "sec", path: ":memory:" }),
      },
    },
    databases: null,
  });
  assertEquals(dbNoDefault.map((m) => m.id), ["databases.W002"]);

  const storageMsgs = checkStorageSettings({
    appConfigs: [],
    models: [],
    settings: emptySettings,
    databases: null,
  });
  assertEquals(storageMsgs.map((m) => m.id), ["files.W001"]);

  const legacyStorageMsgs = checkStorageSettings({
    appConfigs: [],
    models: [],
    settings: { DEFAULT_FILE_STORAGE: new MemoryStorage() },
    databases: null,
  });
  assertEquals(legacyStorageMsgs.map((m) => m.id), ["files.W003"]);

  const urlMsgs = checkUrlSettings({
    appConfigs: [],
    models: [],
    settings: emptySettings,
    databases: null,
  });
  assertEquals(urlMsgs.map((m) => m.id), ["staticfiles.W001", "files.W004"]);

  // Hardened settings produce zero database/storage/url warnings
  const hardened = makeHardenedSettings();
  assertEquals(
    checkDatabaseSettings({
      appConfigs: [],
      models: [],
      settings: hardened,
      databases: null,
    }),
    [],
  );
  assertEquals(
    checkStorageSettings({
      appConfigs: [],
      models: [],
      settings: hardened,
      databases: null,
    }),
    [],
  );
  assertEquals(
    checkUrlSettings({
      appConfigs: [],
      models: [],
      settings: hardened,
      databases: null,
    }),
    [],
  );
});

// =============================================================================
// Deployment Security Checks (--deploy) Tests
// =============================================================================

Deno.test("checkSecurityDeploy: flags insecure settings and passes hardened settings", () => {
  const insecure: GetApplicationSettings = {
    DEBUG: true,
    SECRET_KEY: "alexi-insecure-dev-key",
    ALLOWED_HOSTS: [],
    MIDDLEWARE: [],
    SECURE_HSTS_SECONDS: 0,
    SECURE_SSL_REDIRECT: false,
    SECURE_CONTENT_TYPE_NOSNIFF: false,
    SESSION_COOKIE_SECURE: false,
  };

  const msgs = checkSecurityDeploy({
    appConfigs: [],
    models: [],
    settings: insecure,
    databases: null,
  });

  const ids = new Set(msgs.map((m) => m.id));
  assert(ids.has("security.W001")); // SecurityMiddleware
  assert(ids.has("security.W003")); // CsrfViewMiddleware
  assert(ids.has("security.W004")); // SECURE_HSTS_SECONDS
  assert(ids.has("security.W006")); // SECURE_CONTENT_TYPE_NOSNIFF
  assert(ids.has("security.W008")); // SECURE_SSL_REDIRECT
  assert(ids.has("security.W009")); // SECRET_KEY
  assert(ids.has("security.W012")); // SESSION_COOKIE_SECURE
  assert(ids.has("security.W018")); // DEBUG === true
  assert(ids.has("security.W020")); // ALLOWED_HOSTS empty

  // HSTS enabled without includeSubDomains / preload + wildcard host
  const partialHsts = makeHardenedSettings({
    SECURE_HSTS_INCLUDE_SUBDOMAINS: false,
    SECURE_HSTS_PRELOAD: false,
    ALLOWED_HOSTS: ["*"],
  });
  const partialIds = new Set(
    checkSecurityDeploy({
      appConfigs: [],
      models: [],
      settings: partialHsts,
      databases: null,
    }).map((m) => m.id),
  );
  assert(partialIds.has("security.W005"));
  assert(partialIds.has("security.W021"));
  assert(partialIds.has("security.W025"));

  // Hardened settings using middleware factories produce 0 warnings
  const hardened = makeHardenedSettings({
    MIDDLEWARE: [
      securityMiddleware({ allowedHosts: ["example.com"] }),
      csrfMiddleware(),
    ],
  });
  const cleanMsgs = checkSecurityDeploy({
    appConfigs: [],
    models: [],
    settings: hardened,
    databases: null,
  });
  assertEquals(cleanMsgs, []);
});

// =============================================================================
// CheckCommand CLI Tests
// =============================================================================

Deno.test("CheckCommand: clean project exits 0, model errors exit 1, --deploy respects --fail-level", async () => {
  const registry = new CheckRegistry();
  registerBuiltinChecks(registry);

  // 1. Clean run
  const cmdClean = new CheckCommand();
  const outClean = new MockConsole();
  cmdClean.setConsole(outClean);
  cmdClean.setRegistry(registry);
  cmdClean.setModels([]);
  cmdClean.setSettings(makeHardenedSettings());

  const cleanRes = await cmdClean.run(["--deploy"]);
  assertEquals(cleanRes.exitCode, 0);
  assertStringIncludes(
    outClean.logs.join("\n"),
    "System check identified no issues (0 silenced).",
  );

  // 2. --deploy with insecure settings: exit 0 under default fail-level ERROR, exit 1 under WARNING
  const insecureSettings = makeHardenedSettings({
    DEBUG: true,
    SECRET_KEY: "short",
    ALLOWED_HOSTS: [],
  });

  const cmdWarn = new CheckCommand();
  const outWarn = new MockConsole();
  cmdWarn.setConsole(outWarn);
  cmdWarn.setRegistry(registry);
  cmdWarn.setModels([]);
  cmdWarn.setSettings(insecureSettings);

  const warnRes = await cmdWarn.run(["--deploy"]);
  assertEquals(warnRes.exitCode, 0);
  assertStringIncludes(outWarn.logs.join("\n"), "security.W018");
  assertStringIncludes(outWarn.logs.join("\n"), "security.W009");
  assertStringIncludes(outWarn.logs.join("\n"), "security.W020");

  const cmdStrict = new CheckCommand();
  const outStrict = new MockConsole();
  cmdStrict.setConsole(outStrict);
  cmdStrict.setRegistry(registry);
  cmdStrict.setModels([]);
  cmdStrict.setSettings(insecureSettings);

  const strictRes = await cmdStrict.run([
    "--deploy",
    "--fail-level",
    "WARNING",
  ]);
  assertEquals(strictRes.exitCode, 1);
  assertStringIncludes(outStrict.errors.join("\n"), "SystemCheckError");

  // 3. Model error exits 1 by default
  class ErrModel extends Model {
    id = new AutoField({ primaryKey: true });
    static override meta = {
      dbTable: "err_model_cmd_test",
      ordering: ["doesNotExist"],
    };
  }

  const cmdErr = new CheckCommand();
  const outErr = new MockConsole();
  cmdErr.setConsole(outErr);
  cmdErr.setRegistry(registry);
  cmdErr.setModels([ErrModel]);
  cmdErr.setSettings(makeHardenedSettings());

  const errRes = await cmdErr.run([]);
  assertEquals(errRes.exitCode, 1);
  assertStringIncludes(outErr.errors.join("\n"), "models.E015");

  // 4. --list-tags and unknown --tag handling
  const cmdTags = new CheckCommand();
  const outTags = new MockConsole();
  cmdTags.setConsole(outTags);
  cmdTags.setRegistry(registry);
  cmdTags.setSettings(makeHardenedSettings());

  const tagsRes = await cmdTags.run(["--deploy", "--list-tags"]);
  assertEquals(tagsRes.exitCode, 0);
  assert(outTags.logs.includes("models"));
  assert(outTags.logs.includes("security"));

  const badTagRes = await cmdTags.run(["--tag", "not_a_real_tag"]);
  assertEquals(badTagRes.exitCode, 1);
  assertStringIncludes(outTags.errors.join("\n"), "not_a_real_tag");
});

Deno.test("alexiManagementCommands includes check, dumpdata, and loaddata", () => {
  assert(alexiManagementCommands.includes(CheckCommand));
  assert(alexiManagementCommands.includes(DumpdataCommand));
  assert(alexiManagementCommands.includes(LoaddataCommand));
});
