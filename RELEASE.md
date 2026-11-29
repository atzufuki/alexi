# Alexi Release Process (v2)

This document describes the package layout, versioning policy, and release
workflow for Alexi v2.

## Package Structure

Alexi v2 is a Deno workspace monorepo that publishes **8 focused packages** to
JSR under the `@alexi` scope:

| Package                | Directory           | Description                                                                                                                                                                                                                                            |
| ---------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@alexi/core`          | `src/core`          | Pure-TypeScript Django-aligned core (`conf`, `apps`, `exceptions`, `signals`, `http`, `urls`, `middleware`, `management`, `db`, `views`, `forms`, `mail`, `storage`, `auth`, `admin`, `staticfiles`)                                                   |
| `@alexi/restframework` | `src/restframework` | Django REST Framework-aligned API layer (`APIView`, `GenericAPIView`, `ViewSet`, `ModelViewSet`, `ReadOnlyModelViewSet`, `Serializer`, `ModelSerializer`, routers, auth, permissions, throttling, pagination, filters, versioning, parsers, renderers) |
| `@alexi/db-postgres`   | `src/db-postgres`   | PostgreSQL ORM backend and migration schema editor (`npm:pg`)                                                                                                                                                                                          |
| `@alexi/db-sqlite`     | `src/db-sqlite`     | SQLite native ORM backend and migration schema editor (`@db/sqlite`)                                                                                                                                                                                   |
| `@alexi/bundler`       | `src/bundler`       | `esbuild` + `esbuild-deno-loader` client and Service Worker asset bundler                                                                                                                                                                              |
| `@alexi/webui`         | `src/webui`         | Native desktop host via `@webui/deno-webui`                                                                                                                                                                                                            |
| `@alexi/capacitor`     | `src/capacitor`     | Mobile packaging helper for Capacitor (iOS / Android)                                                                                                                                                                                                  |
| `@alexi/create`        | `src/create`        | Project scaffolding CLI (`deno run -A jsr:@alexi/create <name>`)                                                                                                                                                                                       |

> **Dependency invariant:** `@alexi/core` has zero native/FFI/npm dependencies
> (`@std/path` only). All other packages depend strictly downward on
> `@alexi/core` (and `@alexi/restframework` depends only on `@alexi/core`).

## Versioning Strategy

All workspace packages share a **synchronized version number** using Semantic
Versioning (`MAJOR.MINOR.PATCH`):

- `MAJOR` — Breaking architectural or API changes (e.g. `2.0.0`)
- `MINOR` — Backward-compatible new features
- `PATCH` — Backward-compatible bug fixes

## Pre-Release Verification Checklist

Before bumping a version or creating a release tag, confirm all checks pass from
the repository root:

- [ ] `deno fmt --check`
- [ ] `deno lint`
- [ ] `deno task check`
- [ ] `deno task test:unit`
- [ ] `deno task test:scaffold`
- [ ] `deno task test:e2e`
- [ ] `deno task test:admin:e2e`
- [ ] Verify `src/core/deno.jsonc` imports contain only `@std/path` (zero
      FFI/npm deps)
- [ ] Update `CHANGELOG.md` and document breaking changes for major releases

## Release Steps

> **Important:** Releases are cut from the designated release branch only after
> explicit maintainer approval. Never push `v*` tags while work is still in
> progress — `.github/workflows/publish.yml` automatically publishes on `v*`
> tags.

### 1. Update Root Version

Edit `version` in the root `deno.json`:

```json
{
  "name": "@atzufuki/alexi",
  "version": "2.0.0"
}
```

### 2. Synchronize Workspace Versions

Run the version sync script to update all 8 `src/*/deno.jsonc` manifests,
internal `@alexi/*` version ranges, and `src/create/version.ts`:

```bash
deno task version:sync
```

Verify the diff before committing:

```bash
git diff
```

### 3. Verify Publish Dry-Run

Run a local dry-run publish across the workspace to verify JSR exports, module
doc headers, and zero slow-type errors:

```bash
deno publish --dry-run --allow-dirty
```

### 4. Commit, Tag, and Push

```bash
git add -A
git commit -m "chore: release v2.0.0"
git tag v2.0.0
git push origin main
git push origin v2.0.0
```

### 5. Automated Publishing (CI)

When a `v*` tag is pushed, `.github/workflows/publish.yml`:

1. Checks out the tagged commit
2. Runs formatting (`deno fmt --check`), lint (`deno lint`), type-check
   (`deno task check`), and tests
3. Publishes all 8 workspace packages to JSR under `@alexi/*` in dependency
   order (`@alexi/core` first, followed by downstream packages)

## Manual Publishing (Fallback)

If manual publishing is ever needed, publish `@alexi/core` first so downstream
packages resolve the new version:

```bash
(cd src/core && deno publish)

for dir in src/db-postgres src/db-sqlite src/bundler src/restframework src/webui src/capacitor src/create; do
  echo "Publishing $dir..."
  (cd "$dir" && deno publish)
done
```

## Workspace Configuration

The root `deno.json` defines the 8-member Deno workspace:

```json
{
  "workspace": [
    "./src/core",
    "./src/db-postgres",
    "./src/db-sqlite",
    "./src/bundler",
    "./src/restframework",
    "./src/webui",
    "./src/capacitor",
    "./src/create"
  ]
}
```

Deno resolves inter-package imports locally inside the workspace during
development while JSR resolves published version specifiers for external users.

## Troubleshooting

### Package version already published

JSR versions are immutable. Increment the patch version (e.g. `2.0.0` →
`2.0.1`), run `deno task version:sync`, commit, and push a new tag.

### Permission denied during CI publish

Verify:

1. The GitHub repository is linked to each `@alexi/*` package on JSR
2. The publish workflow has `id-token: write` permission for OIDC
3. No unexported subpath or slow-type error blocks `deno publish`

## Notes

- The root `@atzufuki/alexi` package is a workspace container and is NOT
  published to JSR — only the 8 packages under `src/*/` are published.
- `@alexi/admin` is now integrated as `@alexi/core/admin` and is published as
  part of `@alexi/core`.
