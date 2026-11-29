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
@alexi/create - Alexi Full-Stack Project Generator

Creates a full-stack Posts application with a unified app structure:
  • Server-side code (models, views, viewsets, URLs)
  • Frontend assets (bundled into static files)
  • Service Worker (offline-capable HTMX frontend)

USAGE:
  deno run -A jsr:@alexi/create <project-name>

ARGUMENTS:
  <project-name>    Name for the new project (lowercase, hyphens allowed)

OPTIONS:
  -h, --help        Show this help message
  -v, --version     Show version number

EXAMPLES:
  deno run -A jsr:@alexi/create my-todo-app
  deno run -A jsr:@alexi/create awesome-project

AFTER CREATION:
  cd <project-name>
  deno task dev

This will start:
  • Web server on http://localhost:8000

PROJECT STRUCTURE:
  <project-name>/
  ├── manage.ts                 # Management entry point
  ├── deno.jsonc                # Workspace config
  ├── project/
  │   ├── settings.ts           # Project settings
  │   ├── production.ts         # Production settings (Deno Deploy)
  │   ├── urls.ts               # Root URL configuration
  │   ├── http.ts               # Production HTTP entrypoint
  │   ├── webui.ts              # Desktop WebUI entrypoint
  │   └── capacitor.ts          # Mobile Capacitor entrypoint
  └── src/
      └── <project-name>/       # Unified app
          ├── mod.ts            # AppConfig & module exports
          ├── admin.ts          # Admin site & ModelAdmin registrations
          ├── models.ts         # ORM models
          ├── serializers.ts    # REST serializers
          ├── viewsets.ts       # REST viewsets
          ├── urls.ts           # App URL routing
          ├── views.ts          # Server-side views
          ├── templates/        # Shared DTL templates
          ├── tests/            # Tests
          ├── migrations/       # Database migrations
          ├── static/           # Built static output
          ├── assets/           # Frontend TypeScript
          └── workers/          # Service Worker app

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
