/**
 * README.md template generator
 *
 * @module @alexi/create/templates/root/readme
 */

import { DEFAULT_TEMPLATE, type ProjectTemplate } from "../../args.ts";

/**
 * Generate README.md content for a new project.
 *
 * @param name - Project name
 * @param template - Project template preset (`minimal`, `api`, or `posts`)
 */
export function generateReadme(
  name: string,
  template: ProjectTemplate = DEFAULT_TEMPLATE,
): string {
  const appName = toPascalCase(name);

  if (template === "minimal") {
    return `# ${appName}

A Django-style web project built with [Alexi](https://github.com/atzufuki/alexi).

## Quick Start

\`\`\`bash
# Start the development server
deno task dev
\`\`\`

Open http://localhost:8000 in your browser (and http://localhost:8000/admin/ for the admin panel).

## Project Structure

\`\`\`text
${name}/
├── manage.ts                 # Django-style management entry point
├── deno.jsonc                # Tasks, import map & compiler options
├── .gitignore
├── README.md
└── project/
    ├── settings.ts           # Development settings (DATABASES, STORAGES, INSTALLED_APPS)
    ├── production.ts         # Production settings (Deno Deploy)
    ├── urls.ts               # Root URL configuration (mounts /admin/)
    └── http.ts               # Production HTTP & desktop entrypoint (\`deno serve\` / \`deno desktop\`)
\`\`\`

## Next Steps

Create your first app:

\`\`\`bash
deno run -A manage.ts startapp myapp
\`\`\`

Then register \`MyappConfig\` in \`project/settings.ts\` and mount its URLs in \`project/urls.ts\`.

## Testing

\`\`\`bash
deno task test
\`\`\`

No test files are included yet — \`deno task test\` passes cleanly via \`--permit-no-files\` and will run any \`*_test.ts\` files you add.

## Learn More

- [Alexi Documentation](https://github.com/atzufuki/alexi)
`;
  }

  if (template === "api") {
    return `# ${appName}

A Django-style REST API project built with [Alexi](https://github.com/atzufuki/alexi) and \`@alexi/restframework\`.

## Quick Start

\`\`\`bash
# Start the development server
deno task dev
\`\`\`

Endpoints available out of the box:

| Method | Endpoint      | Description            |
| ------ | ------------- | ---------------------- |
| GET    | /api/health/  | Health check JSON      |
| GET    | /api/         | DRF DefaultRouter root |
| GET    | /admin/       | Admin panel            |

## Project Structure

\`\`\`text
${name}/
├── manage.ts                 # Django-style management entry point
├── deno.jsonc                # Tasks, import map & compiler options
├── .gitignore
├── README.md
└── project/
    ├── settings.ts           # Development settings (DATABASES, STORAGES, INSTALLED_APPS)
    ├── production.ts         # Production settings (Deno Deploy)
    ├── urls.ts               # Root URL configuration (/admin/, /api/, /api/health/)
    └── http.ts               # Production HTTP & desktop entrypoint (\`deno serve\` / \`deno desktop\`)
\`\`\`

## Next Steps

Create your first app:

\`\`\`bash
deno run -A manage.ts startapp items
\`\`\`

Then register your ViewSets on the \`DefaultRouter\` in \`project/urls.ts\`.

## Testing

\`\`\`bash
deno task test
\`\`\`

No test files are included yet — \`deno task test\` passes cleanly via \`--permit-no-files\` and will run any \`*_test.ts\` files you add.

## Learn More

- [Alexi Documentation](https://github.com/atzufuki/alexi)
`;
  }

  return `# ${appName}

A full-stack Posts application built with [Alexi](https://github.com/atzufuki/alexi).

## Features

- **REST API Backend** - Django-style REST framework with DenoKV
- **Service Worker Frontend** - HTMX-powered offline-capable UI
- **Unified Architecture** - Single app with server and worker code

## Quick Start

\`\`\`bash
# Start the web server
deno task dev
\`\`\`

The web server runs on http://localhost:8000

## Project Structure

\`\`\`
${name}/
├── manage.ts                 # Django-style management entry point
├── deno.jsonc                # Workspace config with tasks and import maps
├── project/
│   ├── settings.ts           # Project settings
│   ├── production.ts         # Production settings (Deno Deploy)
│   ├── urls.ts               # Root URL configuration (mounts /admin/ + app)
│   └── http.ts               # Production HTTP & desktop entrypoint (\`deno serve\` / \`deno desktop\`)
│
└── src/
    └── ${name}/              # Unified app
        ├── mod.ts            # AppConfig & module exports
        ├── admin.ts          # Admin registrations
        ├── models.ts         # UserModel & PostModel
        ├── serializers.ts    # PostSerializer
        ├── viewsets.ts       # PostViewSet
        ├── urls.ts           # App routes & /api/posts/ endpoints
        ├── views.ts          # Server-side views
        ├── templates/        # Shared DTL templates
        ├── tests/            # Tests
        ├── migrations/       # Database migrations
        ├── static/           # Built static output
        ├── assets/           # Frontend TypeScript
        └── workers/          # Service Worker app
\`\`\`

## API Endpoints

| Method | Endpoint                 | Description           |
| ------ | ------------------------ | --------------------- |
| GET    | /api/posts/              | List all posts        |
| POST   | /api/posts/              | Create a new post     |
| GET    | /api/posts/:id/          | Get a single post     |
| PUT    | /api/posts/:id/          | Update a post         |
| DELETE | /api/posts/:id/          | Delete a post         |
| POST   | /api/posts/:id/publish/  | Publish a post        |

## Testing

\`\`\`bash
deno task test
\`\`\`

## Learn More

- [Alexi Documentation](https://github.com/atzufuki/alexi)
`;
}

/**
 * Convert kebab-case to PascalCase
 */
function toPascalCase(str: string): string {
  return str
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
}
