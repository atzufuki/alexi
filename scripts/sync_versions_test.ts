import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import {
  syncVersions,
  updateAlexiImports,
  updateAlexiSpecifier,
  updateDenoLockContent,
  validateDenoLock,
} from "./sync-versions.ts";

const WORKSPACE_MEMBERS = [
  "src/core",
  "src/postgres",
  "src/sqlite",
  "src/cloudflare",
  "src/bundler",
  "src/restframework",
  "src/create",
];

const WORKSPACE_PACKAGES = new Set([
  "@alexi/core",
  "@alexi/postgres",
  "@alexi/sqlite",
  "@alexi/cloudflare",
  "@alexi/bundler",
  "@alexi/restframework",
  "@alexi/create",
]);

function makeFixtureLock(alexiVersion: string): string {
  return `{
  "version": "5",
  "specifiers": {
    "jsr:@db/sqlite@0.12": "0.12.0",
    "npm:pg@8": "8.20.0",
    "npm:playwright@^1.48.0": "1.59.1"
  },
  "npm": {
    "@esbuild/aix-ppc64@0.24.2": {
      "integrity": "sha512-example",
      "os": ["aix"],
      "cpu": ["ppc64"]
    },
    "pg@8.20.0": {
      "integrity": "sha512-pg"
    },
    "playwright@1.59.1": {
      "integrity": "sha512-pw"
    }
  },
  "workspace": {
    "dependencies": [
      "npm:playwright@^1.48.0"
    ],
    "members": {
      "src/bundler": {
        "dependencies": [
          "jsr:@alexi/core@${alexiVersion}"
        ]
      },
      "src/cloudflare": {
        "dependencies": [
          "jsr:@alexi/core@${alexiVersion}"
        ]
      },
      "src/core": {
        "dependencies": [
          "jsr:@std/path@1"
        ]
      },
      "src/create": {
        "dependencies": [
          "jsr:@std/path@1"
        ]
      },
      "src/postgres": {
        "dependencies": [
          "jsr:@alexi/core@${alexiVersion}"
        ]
      },
      "src/sqlite": {
        "dependencies": [
          "jsr:@alexi/core@${alexiVersion}",
          "jsr:@db/sqlite@0.12"
        ]
      },
      "src/restframework": {
        "dependencies": [
          "jsr:@alexi/core@${alexiVersion}",
          "jsr:@std/assert@1"
        ]
      }
    }
  }
}
`;
}

async function createTempWorkspace(version: string): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "alexi-sync-versions-test-" });
  await Deno.writeTextFile(
    join(dir, "deno.json"),
    JSON.stringify(
      {
        name: "@atzufuki/alexi",
        version,
        workspace: WORKSPACE_MEMBERS.map((m) => `./${m}`),
      },
      null,
      2,
    ) + "\n",
  );

  for (const member of WORKSPACE_MEMBERS) {
    const pkgDir = join(dir, member);
    await Deno.mkdir(pkgDir, { recursive: true });
    const name = `@alexi/${member.split("/")[1]}`;
    const imports: Record<string, string> = { "@std/path": "jsr:@std/path@1" };
    if (name !== "@alexi/core" && name !== "@alexi/create") {
      imports["@alexi/core"] = `jsr:@alexi/core@${version}`;
    }
    if (name === "@alexi/sqlite") {
      imports["@db/sqlite"] = "jsr:@db/sqlite@0.12";
    }
    await Deno.writeTextFile(
      join(pkgDir, "deno.jsonc"),
      JSON.stringify({ name, version, imports }, null, 2) + "\n",
    );
  }

  await Deno.writeTextFile(
    join(dir, "src", "create", "version.ts"),
    `export const VERSION = "${version}";\n`,
  );
  await Deno.writeTextFile(
    join(dir, "deno.lock"),
    makeFixtureLock(version),
  );
  return dir;
}

Deno.test("updateAlexiSpecifier handles exact, range, prerelease, build, and subpath forms", () => {
  assertEquals(
    updateAlexiSpecifier("jsr:@alexi/core@0.53.6", "0.60.0"),
    "jsr:@alexi/core@0.60.0",
  );
  assertEquals(
    updateAlexiSpecifier("jsr:@alexi/core@^0.53.6", "0.60.0"),
    "jsr:@alexi/core@0.60.0",
  );
  assertEquals(
    updateAlexiSpecifier("jsr:@alexi/core@~0.53.6", "0.60.0"),
    "jsr:@alexi/core@0.60.0",
  );
  assertEquals(
    updateAlexiSpecifier("jsr:@alexi/core@0.60.0-rc.1", "0.60.0"),
    "jsr:@alexi/core@0.60.0",
  );
  assertEquals(
    updateAlexiSpecifier("jsr:@alexi/core@0.60.0-rc.1", "0.60.0-rc.2"),
    "jsr:@alexi/core@0.60.0-rc.2",
  );
  assertEquals(
    updateAlexiSpecifier("jsr:@alexi/core@0.60.0-rc.1+build.42", "0.60.0"),
    "jsr:@alexi/core@0.60.0",
  );
  assertEquals(
    updateAlexiSpecifier("jsr:@alexi/core@^0.60.0-beta.1/db/models", "0.60.0"),
    "jsr:@alexi/core@0.60.0/db/models",
  );
  assertEquals(
    updateAlexiSpecifier("jsr:@std/path@1", "0.60.0"),
    "jsr:@std/path@1",
  );
  assertEquals(
    updateAlexiSpecifier("jsr:@alexi/core", "0.60.0"),
    "jsr:@alexi/core",
  );
  assertThrows(() =>
    updateAlexiSpecifier("jsr:@alexi/core@0.60.0-rc.1", "not-a-semver")
  );
});

Deno.test("updateAlexiImports updates only @alexi/* entries and reports changes", () => {
  const { updated, changes } = updateAlexiImports(
    {
      "@alexi/core": "jsr:@alexi/core@0.60.0-rc.1",
      "@alexi/core/db": "jsr:@alexi/core@0.60.0-rc.1/db",
      "@db/sqlite": "jsr:@db/sqlite@0.12",
      "playwright": "npm:playwright@^1.48.0",
    },
    "0.60.0",
  );
  assertEquals(updated, {
    "@alexi/core": "jsr:@alexi/core@0.60.0",
    "@alexi/core/db": "jsr:@alexi/core@0.60.0/db",
    "@db/sqlite": "jsr:@db/sqlite@0.12",
    "playwright": "npm:playwright@^1.48.0",
  });
  assertEquals(changes.length, 2);
});

Deno.test("updateDenoLockContent updates workspace refs and preserves pinned deps and formatting", () => {
  const raw = makeFixtureLock("0.60.0-rc.1");
  const { content, changes } = updateDenoLockContent(
    raw,
    "0.60.0",
    WORKSPACE_MEMBERS,
    WORKSPACE_PACKAGES,
  );
  assertEquals(changes.length, 5);
  assertStringIncludes(content, '"os": ["aix"]');
  assertStringIncludes(content, '"npm:playwright@^1.48.0": "1.59.1"');
  assertStringIncludes(content, '"jsr:@db/sqlite@0.12": "0.12.0"');
  assertStringIncludes(content, '"npm:pg@8": "8.20.0"');
  assertEquals(content.includes("0.60.0-rc.1"), false);
  const parsed = JSON.parse(content);
  validateDenoLock(parsed, "0.60.0", WORKSPACE_MEMBERS, WORKSPACE_PACKAGES);
});

Deno.test("updateDenoLockContent and validateDenoLock fail loudly on invalid lockfiles", () => {
  assertThrows(
    () =>
      updateDenoLockContent(
        "{not json",
        "0.60.0",
        WORKSPACE_MEMBERS,
        WORKSPACE_PACKAGES,
      ),
    Error,
    "Failed to parse deno.lock",
  );

  assertThrows(
    () =>
      updateDenoLockContent(
        JSON.stringify({ version: "5" }),
        "0.60.0",
        WORKSPACE_MEMBERS,
        WORKSPACE_PACKAGES,
      ),
    Error,
    "workspace.members",
  );

  const missingMember = JSON.parse(makeFixtureLock("0.60.0"));
  delete missingMember.workspace.members["src/cloudflare"];
  assertThrows(
    () =>
      validateDenoLock(
        missingMember,
        "0.60.0",
        WORKSPACE_MEMBERS,
        WORKSPACE_PACKAGES,
      ),
    Error,
    "src/cloudflare",
  );

  const staleRef = JSON.parse(makeFixtureLock("0.60.0"));
  staleRef.workspace.members["src/bundler"].dependencies = [
    "jsr:@alexi/core@0.60.0-rc.1",
  ];
  assertThrows(
    () =>
      validateDenoLock(
        staleRef,
        "0.60.0",
        WORKSPACE_MEMBERS,
        WORKSPACE_PACKAGES,
      ),
    Error,
    "0.60.0-rc.1",
  );
});

Deno.test("syncVersions promotes RC to final, repairs drift, and fails on missing deno.lock", async () => {
  const dir = await createTempWorkspace("0.60.0-rc.1");
  try {
    // Bump root deno.json to final 0.60.0
    const rootPkg = JSON.parse(await Deno.readTextFile(join(dir, "deno.json")));
    rootPkg.version = "0.60.0";
    await Deno.writeTextFile(
      join(dir, "deno.json"),
      JSON.stringify(rootPkg, null, 2) + "\n",
    );

    await syncVersions(dir);

    for (const member of WORKSPACE_MEMBERS) {
      const pkg = JSON.parse(
        await Deno.readTextFile(join(dir, member, "deno.jsonc")),
      );
      assertEquals(pkg.version, "0.60.0");
      if (pkg.imports["@alexi/core"]) {
        assertEquals(pkg.imports["@alexi/core"], "jsr:@alexi/core@0.60.0");
      }
    }

    const versionTs = await Deno.readTextFile(
      join(dir, "src", "create", "version.ts"),
    );
    assertEquals(versionTs, 'export const VERSION = "0.60.0";\n');

    const lockText = await Deno.readTextFile(join(dir, "deno.lock"));
    assertStringIncludes(lockText, '"npm:playwright@^1.48.0": "1.59.1"');
    assertStringIncludes(lockText, '"jsr:@db/sqlite@0.12": "0.12.0"');
    assertStringIncludes(lockText, '"npm:pg@8": "8.20.0"');
    assertStringIncludes(lockText, '"os": ["aix"]');
    assertEquals(lockText.includes("0.60.0-rc.1"), false);

    // Re-running when manifests are already updated still repairs stale deno.lock
    await Deno.writeTextFile(
      join(dir, "deno.lock"),
      makeFixtureLock("0.60.0-rc.1"),
    );
    await syncVersions(dir);
    const repairedLock = await Deno.readTextFile(join(dir, "deno.lock"));
    assertEquals(repairedLock.includes("0.60.0-rc.1"), false);
    validateDenoLock(
      JSON.parse(repairedLock),
      "0.60.0",
      WORKSPACE_MEMBERS,
      WORKSPACE_PACKAGES,
    );

    // Missing deno.lock fails loudly
    await Deno.remove(join(dir, "deno.lock"));
    await assertRejects(() => syncVersions(dir));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("syncVersions fails loudly when src/create/version.ts lacks VERSION constant", async () => {
  const dir = await createTempWorkspace("0.60.0");
  try {
    await Deno.writeTextFile(
      join(dir, "src", "create", "version.ts"),
      "// no version constant here\n",
    );
    await assertRejects(
      () => syncVersions(dir),
      Error,
      "export const VERSION",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
