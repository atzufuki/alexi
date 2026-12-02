# @alexi/create

Django-style project scaffolding CLI for **Alexi** (equivalent to
`django-admin startproject`).

## Quick Start

Create a new Alexi project and start the development server:

```bash
deno run -A jsr:@alexi/create my-project
cd my-project
deno task dev
```

By default, `@alexi/create` generates a clean **`minimal`** project skeleton
using only `@alexi/core`, with `/admin/` pre-mounted and a built-in welcome page
at `http://localhost:8000/` when `DEBUG = true`.

## Templates (`--template` / `-t`)

Pick a starter preset to match your project:

| Template            | Description                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| `minimal` (default) | Clean Django-style project skeleton (`@alexi/core` only, `/admin/`, welcome page)                     |
| `api`               | REST API starter (`@alexi/core` + `@alexi/restframework`, `/admin/`, `DefaultRouter`, `/api/health/`) |
| `posts`             | Full-stack Posts showcase (SSR + `@alexi/restframework` + `@alexi/bundler` + Service Worker)          |

```bash
# Default minimal starter
deno run -A jsr:@alexi/create my-project

# REST API starter
deno run -A jsr:@alexi/create my-api --template api

# Full-stack Posts showcase
deno run -A jsr:@alexi/create my-blog --template posts
```

### CLI Options

```text
Usage: deno run -A jsr:@alexi/create <project-name> [options]

Options:
  -t, --template <name>   Template preset: minimal (default), api, or posts
  -h, --help              Show help message
  -v, --version           Show version number
```

Project names must start with a lowercase letter and may contain lowercase
letters, numbers, and hyphens (e.g., `my-app`, `blog2026`).

## Generated Project Commands

Inside the generated project directory:

```bash
# Start the development server with auto-reload and /hmr live-reload
deno task dev

# Start the production HTTP server (project/http.ts)
deno task serve

# Run the test suite
deno task test

# Collect static files into STATIC_ROOT
deno task collectstatic

# Add a new app to your project
deno run -A --unstable-kv manage.ts startapp myapp

# Launch as a native desktop app (Deno 2.9+)
deno desktop -A --unstable-kv project/http.ts
```

Projects created with `--template posts` also include `deno task bundle` for
building client and Service Worker bundles via `@alexi/bundler`.

## Programmatic API

`@alexi/create/mod` exposes the underlying scaffolding helpers (`createProject`,
`parseArgs`, and template generators) for custom tooling:

```ts
import { createProject } from "@alexi/create/mod";

await createProject({
  name: "my-project",
  template: "api",
});
```

## Documentation

- [Project Scaffolding Guide](https://github.com/atzufuki/alexi/blob/main/docs/create/scaffolding.md)
- [Getting Started](https://github.com/atzufuki/alexi/blob/main/docs/getting-started.md)
- [Tutorial: Build a Blog App](https://github.com/atzufuki/alexi/blob/main/docs/tutorial.md)
- [Native Desktop Apps (`deno desktop`)](https://github.com/atzufuki/alexi/blob/main/docs/desktop.md)
- [Deployment Guide](https://github.com/atzufuki/alexi/blob/main/docs/deployment.md)

## License

MIT — see [LICENSE](https://github.com/atzufuki/alexi/blob/main/LICENSE) on
[GitHub](https://github.com/atzufuki/alexi).
