/**
 * Help text for @alexi/create CLI
 *
 * @module @alexi/create/help
 */

/**
 * Print help message
 */
export function printHelp(): void {
  console.log(`
@alexi/create - Alexi Project Generator

Scaffolds a clean Django-style minimal Alexi project by default, with optional
starter templates for REST APIs and full-stack apps.

USAGE:
  deno run -A jsr:@alexi/create <project-name> [options]

ARGUMENTS:
  <project-name>    Name for the new project (lowercase, hyphens allowed)

OPTIONS:
  -t, --template <name>   Project template preset (default: minimal)
                          • minimal  Clean Django-style starter (@alexi/core only)
                          • api      REST API starter (@alexi/core + @alexi/restframework)
                          • posts    Full-stack Posts showcase (SSR + DRF + SW + WebUI + Capacitor)
  -h, --help              Show this help message
  -v, --version           Show version number

EXAMPLES:
  deno run -A jsr:@alexi/create my-project
  deno run -A jsr:@alexi/create my-api --template api
  deno run -A jsr:@alexi/create my-blog --template posts
  deno run -A jsr:@alexi/create my-blog -t posts

AFTER CREATION:
  cd <project-name>
  deno task dev

This will start:
  • Web server on http://localhost:8000 (shows welcome page when DEBUG = true)
  • Admin panel on http://localhost:8000/admin/

Create your first app:
  deno run -A manage.ts startapp myapp

DEFAULT PROJECT STRUCTURE (--template minimal):
  <project-name>/
  ├── manage.ts                 # Management entry point
  ├── deno.jsonc                # Tasks & import map (@alexi/core)
  ├── .gitignore
  ├── README.md
  └── project/
      ├── settings.ts           # Development settings (DEBUG = true)
      ├── production.ts         # Production settings (Deno Deploy)
      ├── urls.ts               # Root URL configuration (mounts /admin/)
      └── http.ts               # Production HTTP entrypoint

LEARN MORE:
  https://github.com/atzufuki/alexi
`);
}

/**
 * Print version
 */
export function printVersion(version: string): void {
  console.log(`@alexi/create v${version}`);
}
