# Alexi Release Process

This document describes the package layout, Git Flow branching model, safety
gates, and automated release workflow for Alexi (starting with the consolidated
7-package `v0.60.0` architecture).

## Package Structure

Alexi is a Deno workspace monorepo that publishes **7 focused packages** to JSR
under the `@alexi` scope:

| Package                | Directory           | Description                                                                                                                                                                                                                                                                     |
| ---------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@alexi/core`          | `src/core`          | Pure-TypeScript Django-aligned core (`conf`, `apps`, `exceptions`, `signals`, `http`, `urls`, `middleware`, `management`, `db`, `views`, `forms`, `mail`, `storage`, `cache`, `auth`, `sessions`, `messages`, `admin`, `staticfiles`, `test`)                                   |
| `@alexi/restframework` | `src/restframework` | Django REST Framework-aligned API layer (`APIView`, `GenericAPIView`, `ViewSet`, `ModelViewSet`, `ReadOnlyModelViewSet`, `Serializer`, `ModelSerializer`, routers, OpenAPI 3.1 schema/docs, auth, permissions, throttling, pagination, filters, versioning, parsers, renderers) |
| `@alexi/db-postgres`   | `src/db-postgres`   | PostgreSQL ORM backend and migration schema editor (`npm:pg`)                                                                                                                                                                                                                   |
| `@alexi/db-sqlite`     | `src/db-sqlite`     | SQLite native ORM backend and migration schema editor (`@db/sqlite`)                                                                                                                                                                                                            |
| `@alexi/cloudflare`    | `src/cloudflare`    | Pure-TypeScript Cloudflare Workers adapters (starting with D1 ORM backend & schema editor via `@alexi/cloudflare/d1`)                                                                                                                                                           |
| `@alexi/bundler`       | `src/bundler`       | `esbuild` + `esbuild-deno-loader` client and Service Worker asset bundler                                                                                                                                                                                                       |
| `@alexi/create`        | `src/create`        | Project scaffolding CLI (`deno run -A jsr:@alexi/create <name>`)                                                                                                                                                                                                                |

> **Dependency invariant:** `@alexi/core` has zero native/FFI/npm dependencies
> (`@std/path` only). All other packages depend strictly downward on
> `@alexi/core` (and `@alexi/restframework` depends only on `@alexi/core`).

## Branching Model (Git Flow)

- **`develop`** — Default integration branch for all upcoming features,
  refactors, and fixes. Every PR targets `develop`.
- **`main`** — Protected production branch representing the latest published
  release. Never push directly to `main`; merge only via reviewed Release PRs.
- **CI (`test.yml`)** — Runs on every push and PR to both `develop` and `main`:
  formatting, `deno lint` (including `no-slow-types`), `deno task check`,
  `@alexi/core` pure-TS check, unit tests, Admin & Scaffold E2E tests, and
  `deno publish --dry-run` across all 7 packages.

## Versioning Strategy

All workspace packages share a **synchronized version number** using Semantic
Versioning (`MAJOR.MINOR.PATCH`):

- `MAJOR` — Breaking architectural or API changes once `1.0.0` is reached
- `MINOR` — New features (and breaking architectural milestones during `0.x`,
  such as `0.60.0`)
- `PATCH` — Backward-compatible bug fixes (e.g. `0.60.1`)

## One-Time GitHub Repository Setup

To enforce all safety locks on GitHub:

1. **Protect `main`** (_Settings → Branches / Rulesets_): require Pull Requests,
   require `Tests` workflow checks to pass, and block force-pushes.
2. **Create the
   [`jsr-production` Environment](https://github.com/atzufuki/alexi/settings/environments/new)**
   (_Settings → Environments_):
   - Under **Required reviewers**, add `atzufuki` with **Prevent self-review**
     unchecked so every JSR publish pauses for a 1-click manual approval before
     uploading.
   - Under **Deployment branches and tags**, select **Selected branches and
     tags** and add a **`v*`** deployment tag policy so only version tags can
     deploy to `jsr-production`.
3. **Allow Actions PR creation** (_Settings → Actions → General → Workflow
   permissions_): enable _Allow GitHub Actions to create and approve pull
   requests_ so `release-prepare.yml` can open the Release PR automatically.
4. **Link all 7 packages on [jsr.io](https://jsr.io/@alexi)** to
   `atzufuki/alexi` for GitHub OIDC publishing.

## Automated Release Steps

> **Safety guarantees:** Pushing a `v*` tag or saving a Draft GitHub Release
> never triggers publishing. `.github/workflows/publish.yml` runs **only** when
> a GitHub Release is **published**, verifies the tagged commit is on `main`,
> verifies all 7 package versions match the tag, runs the full test suite and an
> all-or-nothing `deno publish --dry-run` across all 7 packages, and waits for
> manual approval in the `jsr-production` environment before publishing.

### 1. Run the `Prepare Release` Workflow

In GitHub
[**Actions → Prepare Release → Run workflow**](https://github.com/atzufuki/alexi/actions/workflows/release-prepare.yml):

- **version:** target SemVer without leading `v` (e.g. `0.60.0`)
- **base_branch:** `develop` (or `main` for hotfixes)

The workflow automatically:

1. Validates SemVer format and checks that tag `v0.60.0` does not already exist
2. Creates branch `release/0.60.0`, updates root `deno.json`, runs
   `deno task version:sync` (updating all 7 `src/*/deno.jsonc`,
   `src/create/version.ts`, and `deno.lock`), and runs `deno fmt`
3. Runs `deno fmt --check`, `deno lint`, `deno task check`,
   `deno task test:unit`, and `deno publish --dry-run` on all 7 packages
4. Pushes `release/0.60.0` and opens a Release PR targeting `main`

### 2. Review & Merge the Release PR

1. Inspect the PR diff (and optionally update `CHANGELOG.md` on the release
   branch).
2. Wait for all `Tests` CI checks (including Admin & Scaffold E2E and dry-run
   publish) to turn green.
3. Merge the Release PR into **`main`** using a **merge commit**.

### 3. Publish a GitHub Release (Human `@alexi` Scope Member) & Approve JSR Deployment

> **Why a human must publish the GitHub Release (`actorNotScopeMember`):** JSR
> validates that the GitHub Actions workflow `actor` triggering an OIDC publish
> is a member of the `@alexi` JSR scope. Releases created by a bot integration
> (e.g. `gh release create` via a GitHub App token) fail with
> `actorNotScopeMember`. Always have a human `@alexi` scope member publish the
> release via the GitHub UI.

1. Open GitHub **Releases → Draft a new release** (or use a URL-encoded
   pre-filled link):

   ```text
   https://github.com/atzufuki/alexi/releases/new?tag=v<version>&target=main&title=v<version>&body=<url-encoded>
   ```

   Include `&prerelease=1` for pre-releases (e.g. `v0.60.0-rc.1`).
   - **Tag:** `v0.60.0` (creating the tag on **`main`**)
   - **Title & Notes:** summarize highlights and link to migration guides
   - Click **Publish release**
2. [`.github/workflows/publish.yml`](https://github.com/atzufuki/alexi/actions/workflows/publish.yml)
   runs the `verify` job (all 6 guards: tag format, `main` ancestry, version
   sync, pure-TS core, full tests + E2E, and all-or-nothing publish dry-run).
3. Approve the **`jsr-production`** deployment gate in the
   [Publish to JSR workflow](https://github.com/atzufuki/alexi/actions/workflows/publish.yml).
4. The `publish` job publishes all 7 packages in topological order
   (`@alexi/core` first, then downstream packages) with zero
   `--allow-slow-types` overrides.
5. Once publishing succeeds, `sync-develop` automatically back-merges `main`
   into `develop` so versions stay synchronized.
6. Verify that all 7 `@alexi/*` packages are live on
   [JSR (`@alexi`)](https://jsr.io/@alexi) at `<version>` and that `main`
   back-merged cleanly into `develop`.

## Manual Fallback (Local CLI)

If you ever need to prepare or publish manually from a local checkout:

```bash
# 1. Bump version in deno.json, then synchronize all 7 packages + lockfile
deno task version:sync
deno fmt

# 2. Verify all gates locally
deno fmt --check
deno lint
deno task check
deno task test:unit
deno task test:admin:e2e
deno task test:e2e

# 3. Verify dry-run publish for all 7 packages
for dir in src/core src/restframework src/db-postgres src/db-sqlite src/cloudflare src/bundler src/create; do
  (cd "$dir" && deno publish --dry-run)
done

# 4. Publish @alexi/core first, then downstream packages
(cd src/core && deno publish)
for dir in src/restframework src/db-postgres src/db-sqlite src/cloudflare src/bundler src/create; do
  (cd "$dir" && deno publish)
done
```

## Workspace Configuration

The root `deno.json` defines the 7-member Deno workspace:

```json
{
  "workspace": [
    "./src/core",
    "./src/db-postgres",
    "./src/db-sqlite",
    "./src/cloudflare",
    "./src/bundler",
    "./src/restframework",
    "./src/create"
  ]
}
```

Deno resolves inter-package imports locally inside the workspace during
development while JSR resolves published version specifiers for external users.

## Troubleshooting

### Package version already published

JSR versions are immutable. Increment the patch version (e.g. `0.60.0` →
`0.60.1`) and re-run **Prepare Release**.

### `actorNotScopeMember` during JSR OIDC publish

JSR validates that the GitHub Actions workflow `actor` triggering an OIDC
publish is a member of the `@alexi` JSR scope. If a bot or GitHub App token
created the GitHub Release (e.g. via `gh release create`), JSR rejects the
publish with `actorNotScopeMember`.

To resolve: delete the bot-created GitHub Release (if needed) and have a human
`@alexi` scope member publish the GitHub Release from the GitHub UI (using the
pre-filled `https://github.com/atzufuki/alexi/releases/new?...` link), then
approve the `jsr-production` deployment gate in the
[Publish workflow](https://github.com/atzufuki/alexi/actions/workflows/publish.yml).

### Permission denied during CI publish

Verify:

1. Each of the 7 `@alexi/*` packages is registered and linked to
   `atzufuki/alexi` on JSR
2. The `publish` job has `id-token: write` permission for OIDC
3. No unexported subpath or slow-type error blocks `deno publish`

## Notes

- The root `@atzufuki/alexi` package is a workspace container and is NOT
  published to JSR — only the 7 packages under `src/*/` are published.
- `@alexi/admin` is integrated as `@alexi/core/admin` and is published as part
  of `@alexi/core`.
