#!/usr/bin/env -S deno run --allow-read --allow-write

/**
 * Syncs package versions across the Alexi monorepo.
 *
 * Reads the version and workspace members from the root deno.json and updates:
 * - Every workspace package manifest's "version" field
 * - Any internal @alexi/* imports in each manifest's "imports" field
 *   (including promoting prereleases like 0.60.0-rc.1 -> 0.60.0)
 * - src/create/version.ts
 * - Workspace member references in deno.lock while preserving all pinned
 *   external dependencies byte-for-byte
 *
 * Fails with a non-zero exit code if any manifest, version.ts, or deno.lock
 * update/validation check fails.
 *
 * Usage:
 *   deno run --allow-read --allow-write scripts/sync-versions.ts
 */

import { join } from "jsr:@std/path@1";

export const SEMVER_RE =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const ALEXI_JSR_SPECIFIER_RE =
  /^(jsr:@alexi\/[^@/]+)@[\^~]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?(\/.*)?$/;

const EXACT_ALEXI_JSR_SPECIFIER_RE = /^(jsr:@alexi\/[^@/]+)@([^/]+)(\/.*)?$/;

const VERSION_TS_RE = /export const VERSION = "[^"]+";/;

interface PackageJson {
  name: string;
  version: string;
  workspace?: string[];
  imports?: Record<string, string>;
  [key: string]: unknown;
}

interface DenoLock {
  version?: string;
  workspace?: {
    dependencies?: string[];
    members?: Record<string, { dependencies?: string[] }>;
  };
  [key: string]: unknown;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }
    throw error;
  }
}

function parseJsonc(raw: string): unknown {
  // Strip // and /* */ comments while preserving string literals.
  let withoutComments = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < raw.length) {
        if (raw[j] === "\\") {
          j += 2;
          continue;
        }
        if (raw[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      withoutComments += raw.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") {
        i++;
      }
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        i++;
      }
      i += 2;
      continue;
    }
    withoutComments += ch;
    i++;
  }
  // Remove trailing commas outside string literals before } or ].
  let cleaned = "";
  i = 0;
  while (i < withoutComments.length) {
    const ch = withoutComments[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < withoutComments.length) {
        if (withoutComments[j] === "\\") {
          j += 2;
          continue;
        }
        if (withoutComments[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      cleaned += withoutComments.slice(i, j);
      i = j;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments[j])) {
        j++;
      }
      if (withoutComments[j] === "}" || withoutComments[j] === "]") {
        i++;
        continue;
      }
    }
    cleaned += ch;
    i++;
  }
  return JSON.parse(cleaned);
}

async function readJson(path: string): Promise<PackageJson> {
  const content = await Deno.readTextFile(path);
  return parseJsonc(content) as PackageJson;
}

async function writeJson(path: string, data: PackageJson): Promise<void> {
  const content = JSON.stringify(data, null, 2);
  await Deno.writeTextFile(path, content + "\n");
}

function normalizeMemberPath(member: string): string {
  return member.replace(/^\.\//, "").replace(/\/+$/, "");
}

function extractAlexiPackageName(specifier: string): string | null {
  if (!specifier.startsWith("jsr:@alexi/")) {
    return null;
  }
  const rest = specifier.slice("jsr:".length);
  const atIndex = rest.indexOf("@", 1);
  if (atIndex === -1) {
    const slashIndex = rest.indexOf("/", "@alexi/".length);
    return slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  }
  return rest.slice(0, atIndex);
}

/**
 * Updates a single versioned JSR `@alexi/*` specifier to the exact target
 * version, cleanly stripping any previous range prefix (`^`/`~`), prerelease
 * suffix (e.g. `-rc.1`), or build metadata while preserving subpaths.
 */
export function updateAlexiSpecifier(
  value: string,
  targetVersion: string,
): string {
  if (!SEMVER_RE.test(targetVersion)) {
    throw new Error(`Invalid target SemVer version: "${targetVersion}"`);
  }
  const match = value.match(ALEXI_JSR_SPECIFIER_RE);
  if (!match) {
    return value;
  }
  const [, prefix, subpath = ""] = match;
  return `${prefix}@${targetVersion}${subpath}`;
}

/**
 * Updates `@alexi/*` imports in a manifest to use the exact target version.
 */
export function updateAlexiImports(
  imports: Record<string, string>,
  targetVersion: string,
): { updated: Record<string, string>; changes: string[] } {
  const updated: Record<string, string> = {};
  const changes: string[] = [];

  for (const [key, value] of Object.entries(imports)) {
    if (typeof value === "string" && value.startsWith("jsr:@alexi/")) {
      const newValue = updateAlexiSpecifier(value, targetVersion);
      if (newValue !== value) {
        changes.push(`${key}: ${value} → ${newValue}`);
      }
      updated[key] = newValue;
    } else {
      updated[key] = value;
    }
  }

  return { updated, changes };
}

function assertWorkspaceAlexiDependency(
  dep: string,
  targetVersion: string,
  location: string,
  workspacePackages?: Set<string>,
): void {
  const pkgName = extractAlexiPackageName(dep);
  if (!pkgName) {
    return;
  }
  if (workspacePackages && !workspacePackages.has(pkgName)) {
    return;
  }
  const match = dep.match(EXACT_ALEXI_JSR_SPECIFIER_RE);
  if (!match || match[2] !== targetVersion) {
    throw new Error(
      `deno.lock ${location} has @alexi/* ref "${dep}" (expected @${targetVersion})`,
    );
  }
}

/**
 * Validates that a parsed `deno.lock` contains all expected workspace members
 * and that every internal workspace `@alexi/*` reference matches `targetVersion`.
 */
export function validateDenoLock(
  lock: unknown,
  targetVersion: string,
  expectedMembers: string[],
  workspacePackages?: Set<string>,
): void {
  if (!SEMVER_RE.test(targetVersion)) {
    throw new Error(`Invalid target SemVer version: "${targetVersion}"`);
  }
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) {
    throw new Error("deno.lock must be a JSON object");
  }
  const typedLock = lock as DenoLock;
  if (
    !typedLock.workspace ||
    typeof typedLock.workspace !== "object" ||
    Array.isArray(typedLock.workspace)
  ) {
    throw new Error('deno.lock is missing a valid "workspace" object');
  }
  const members = typedLock.workspace.members;
  if (!members || typeof members !== "object" || Array.isArray(members)) {
    throw new Error('deno.lock is missing a valid "workspace.members" object');
  }

  for (const member of expectedMembers) {
    if (!Object.prototype.hasOwnProperty.call(members, member)) {
      throw new Error(
        `deno.lock is missing workspace member "${member}"`,
      );
    }
    const deps = members[member]?.dependencies ?? [];
    if (!Array.isArray(deps)) {
      throw new Error(
        `deno.lock workspace.members["${member}"].dependencies must be an array`,
      );
    }
    for (const dep of deps) {
      if (typeof dep === "string") {
        assertWorkspaceAlexiDependency(
          dep,
          targetVersion,
          `workspace.members["${member}"].dependencies`,
          workspacePackages,
        );
      }
    }
  }

  if (typedLock.workspace.dependencies !== undefined) {
    if (!Array.isArray(typedLock.workspace.dependencies)) {
      throw new Error("deno.lock workspace.dependencies must be an array");
    }
    for (const dep of typedLock.workspace.dependencies) {
      if (typeof dep === "string") {
        assertWorkspaceAlexiDependency(
          dep,
          targetVersion,
          "workspace.dependencies",
          workspacePackages,
        );
      }
    }
  }
}

/**
 * Finds the `[start, end)` span of a top-level object property's value in raw
 * JSON text so we can replace only the `"workspace"` block without reformatting
 * unrelated lockfile sections.
 */
function findTopLevelObjectValueSpan(
  raw: string,
  targetKey: string,
): [number, number] | null {
  let depth = 0;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') {
      const strStart = i;
      i++;
      while (i < raw.length) {
        if (raw[i] === "\\") {
          i += 2;
          continue;
        }
        if (raw[i] === '"') {
          break;
        }
        i++;
      }
      const strValue = JSON.parse(raw.slice(strStart, i + 1)) as string;
      i++;

      if (depth === 1 && strValue === targetKey) {
        while (i < raw.length && /\s/.test(raw[i])) {
          i++;
        }
        if (raw[i] !== ":") {
          continue;
        }
        i++;
        while (i < raw.length && /\s/.test(raw[i])) {
          i++;
        }
        if (raw[i] !== "{") {
          return null;
        }
        const valueStart = i;
        let objDepth = 0;
        while (i < raw.length) {
          const c = raw[i];
          if (c === '"') {
            i++;
            while (i < raw.length) {
              if (raw[i] === "\\") {
                i += 2;
                continue;
              }
              if (raw[i] === '"') {
                break;
              }
              i++;
            }
          } else if (c === "{") {
            objDepth++;
          } else if (c === "}") {
            objDepth--;
            if (objDepth === 0) {
              return [valueStart, i + 1];
            }
          }
          i++;
        }
        return null;
      }
      continue;
    }

    if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth--;
    }
    i++;
  }

  return null;
}

/**
 * Updates workspace `@alexi/*` dependency references inside `deno.lock` text
 * while preserving all pinned external dependencies and formatting outside the
 * `workspace` object. Validates the resulting lockfile before returning.
 */
export function updateDenoLockContent(
  raw: string,
  targetVersion: string,
  expectedMembers: string[],
  workspacePackages?: Set<string>,
): { content: string; changes: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Failed to parse deno.lock: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("deno.lock must be a JSON object");
  }

  const lock = parsed as DenoLock;
  if (
    !lock.workspace ||
    typeof lock.workspace !== "object" ||
    Array.isArray(lock.workspace) ||
    !lock.workspace.members ||
    typeof lock.workspace.members !== "object" ||
    Array.isArray(lock.workspace.members)
  ) {
    throw new Error(
      'deno.lock is missing a valid "workspace.members" object',
    );
  }

  const changes: string[] = [];

  const updateDepList = (deps: string[], location: string) => {
    for (let i = 0; i < deps.length; i++) {
      const dep = deps[i];
      const pkgName = extractAlexiPackageName(dep);
      if (!pkgName) {
        continue;
      }
      if (workspacePackages && !workspacePackages.has(pkgName)) {
        continue;
      }
      const next = updateAlexiSpecifier(dep, targetVersion);
      if (next !== dep) {
        deps[i] = next;
        changes.push(`${location}: ${dep} → ${next}`);
      }
    }
  };

  if (Array.isArray(lock.workspace.dependencies)) {
    updateDepList(lock.workspace.dependencies, "workspace.dependencies");
  }

  for (const [member, entry] of Object.entries(lock.workspace.members)) {
    if (entry && Array.isArray(entry.dependencies)) {
      updateDepList(
        entry.dependencies,
        `workspace.members["${member}"].dependencies`,
      );
    }
  }

  let content = raw;
  if (changes.length > 0) {
    const span = findTopLevelObjectValueSpan(raw, "workspace");
    if (span) {
      const [start, end] = span;
      const formattedWorkspace = JSON.stringify(lock.workspace, null, 2)
        .replace(/\n/g, "\n  ");
      content = raw.slice(0, start) + formattedWorkspace + raw.slice(end);
    } else {
      content = JSON.stringify(lock, null, 2) + "\n";
    }
  }

  // Re-parse and validate the exact text that will be written.
  const validated = JSON.parse(content);
  validateDenoLock(
    validated,
    targetVersion,
    expectedMembers,
    workspacePackages,
  );

  return { content, changes };
}

async function resolveManifestPath(
  rootDir: string,
  member: string,
): Promise<string> {
  const jsoncPath = join(rootDir, member, "deno.jsonc");
  if (await exists(jsoncPath)) {
    return jsoncPath;
  }
  const jsonPath = join(rootDir, member, "deno.json");
  if (await exists(jsonPath)) {
    return jsonPath;
  }
  throw new Error(
    `Missing package manifest for workspace member "${member}" (expected deno.jsonc or deno.json)`,
  );
}

/**
 * Syncs root `deno.json` version across all workspace manifests,
 * `src/create/version.ts`, and `deno.lock` workspace member references.
 */
export async function syncVersions(rootDir = Deno.cwd()): Promise<void> {
  const rootPath = join(rootDir, "deno.json");

  console.log("📦 Syncing versions across Alexi monorepo...\n");

  // Read root version & workspace members
  const rootPackage = await readJson(rootPath);
  const targetVersion = rootPackage.version;
  if (!targetVersion || !SEMVER_RE.test(targetVersion)) {
    throw new Error(
      `Invalid version "${targetVersion}" in ${rootPath}. Expected SemVer (e.g. 0.60.0 or 0.60.0-rc.1).`,
    );
  }

  const rawWorkspace = rootPackage.workspace;
  if (!Array.isArray(rawWorkspace) || rawWorkspace.length === 0) {
    throw new Error(
      `Root ${rootPath} must declare a non-empty "workspace" array.`,
    );
  }
  const expectedMembers = rawWorkspace.map(normalizeMemberPath);

  console.log(`✓ Root version: ${targetVersion}`);
  console.log(`  Package: ${rootPackage.name}`);
  console.log(`  Workspace members: ${expectedMembers.length}\n`);

  // Update each workspace member manifest
  let updatedCount = 0;
  let skippedCount = 0;
  const workspacePackages = new Set<string>();

  for (const member of expectedMembers) {
    const pkgPath = await resolveManifestPath(rootDir, member);
    const pkg = await readJson(pkgPath);
    if (pkg.name) {
      workspacePackages.add(pkg.name);
    }

    const oldVersion = pkg.version;
    let hasChanges = false;
    const changeDetails: string[] = [];

    // Update version field
    if (oldVersion !== targetVersion) {
      pkg.version = targetVersion;
      hasChanges = true;
      changeDetails.push(`version: ${oldVersion} → ${targetVersion}`);
    }

    // Update @alexi/* imports
    if (pkg.imports) {
      const { updated, changes } = updateAlexiImports(
        pkg.imports,
        targetVersion,
      );
      if (changes.length > 0) {
        pkg.imports = updated;
        hasChanges = true;
        changeDetails.push(...changes.map((c) => `  imports.${c}`));
      }
    }

    if (!hasChanges) {
      console.log(`  ⏭️  ${pkg.name} - already up to date`);
      skippedCount++;
      continue;
    }

    await writeJson(pkgPath, pkg);

    console.log(`  ✓ ${pkg.name}`);
    for (const detail of changeDetails) {
      console.log(`      ${detail}`);
    }
    updatedCount++;
  }

  console.log(`\n✅ Manifests complete!`);
  console.log(`   Updated: ${updatedCount}`);
  console.log(`   Skipped: ${skippedCount}`);
  console.log(`   Total: ${expectedMembers.length}`);

  // Always verify and sync the embedded VERSION constant in src/create/version.ts
  const versionTsPath = join(rootDir, "src", "create", "version.ts");
  const versionTs = await Deno.readTextFile(versionTsPath);
  if (!VERSION_TS_RE.test(versionTs)) {
    throw new Error(
      `Could not find 'export const VERSION = "...";' in ${versionTsPath}`,
    );
  }
  const updatedVersionTs = versionTs.replace(
    VERSION_TS_RE,
    `export const VERSION = "${targetVersion}";`,
  );
  if (updatedVersionTs !== versionTs) {
    await Deno.writeTextFile(versionTsPath, updatedVersionTs);
    console.log(`\n✓ Updated ${versionTsPath} to ${targetVersion}`);
  } else {
    console.log(`\n⏭️  ${versionTsPath} - already at ${targetVersion}`);
  }

  // Always update and validate deno.lock in place (preserving pinned deps)
  const lockPath = join(rootDir, "deno.lock");
  console.log(`\n🔄 Updating and validating deno.lock...`);
  const rawLock = await Deno.readTextFile(lockPath);
  const { content: updatedLock, changes: lockChanges } = updateDenoLockContent(
    rawLock,
    targetVersion,
    expectedMembers,
    workspacePackages,
  );

  if (lockChanges.length > 0) {
    await Deno.writeTextFile(lockPath, updatedLock);
    // Re-read from disk to confirm the persisted lockfile is valid
    const persistedLock = JSON.parse(await Deno.readTextFile(lockPath));
    validateDenoLock(
      persistedLock,
      targetVersion,
      expectedMembers,
      workspacePackages,
    );
    console.log(
      `✅ Updated ${lockChanges.length} workspace ref(s) in deno.lock (pinned external deps preserved):`,
    );
    for (const change of lockChanges) {
      console.log(`   - ${change}`);
    }
  } else {
    console.log(
      `✅ deno.lock validated (${expectedMembers.length} workspace members up to date, pinned external deps preserved)`,
    );
  }

  if (
    updatedCount > 0 || updatedVersionTs !== versionTs || lockChanges.length > 0
  ) {
    console.log(`\n💡 Don't forget to commit the changes!`);
  }
}

if (import.meta.main) {
  syncVersions().catch((error) => {
    console.error("❌ Error:", error instanceof Error ? error.message : error);
    Deno.exit(1);
  });
}
