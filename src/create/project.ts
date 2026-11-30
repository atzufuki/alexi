/**
 * Project generator for @alexi/create CLI
 *
 * Supports three project template presets:
 * - `minimal` (default) — clean Django-style skeleton with only `@alexi/core`
 * - `api` — REST API starter with `@alexi/core` + `@alexi/restframework`
 * - `posts` — full-stack Posts showcase app (SSR + DRF + SW + WebUI + Capacitor)
 *
 * @module @alexi/create/project
 */

import {
  DEFAULT_TEMPLATE,
  formatUnknownTemplateError,
  isValidTemplate,
  type ProjectTemplate,
} from "./args.ts";

// Template imports - Root files
import { generateDenoJsonc } from "./templates/root/deno_jsonc.ts";
import { generateHttpTs } from "./templates/root/http_ts.ts";
import { generateWebuiTs } from "./templates/root/webui_ts.ts";
import { generateCapacitorTs } from "./templates/root/capacitor_ts.ts";
import { generateManageTs } from "./templates/root/manage_ts.ts";
import { generateGitignore } from "./templates/root/gitignore.ts";
import { generateReadme } from "./templates/root/readme.ts";

// Template imports - Project settings & root URLs
import {
  generateProductionSettings,
  generateSettings,
} from "./templates/project/settings_ts.ts";
import { generateProjectUrls } from "./templates/project/urls_ts.ts";

// Template imports - Unified app (server-side, used by `posts` template)
import { generateAdminTs } from "./templates/unified/admin_ts.ts";
import { generateModTs } from "./templates/unified/mod_ts.ts";
import { generateModelsTs } from "./templates/unified/models_ts.ts";
import { generateSerializersTs } from "./templates/unified/serializers_ts.ts";
import { generateViewsetsTs } from "./templates/unified/viewsets_ts.ts";
import { generateUrlsTs } from "./templates/unified/urls_ts.ts";
import { generateViewsTs } from "./templates/unified/views_ts.ts";
import { generatePostTestTs } from "./templates/unified/test_ts.ts";
import { generateInitMigration } from "./templates/unified/migration_ts.ts";

// Template imports - Unified app (assets - frontend)
import { generateAssetModTs } from "./templates/unified/assets/mod_ts.ts";

// Template imports - Unified app (workers - Service Worker)
import { generateWorkerModTs } from "./templates/unified/workers/mod_ts.ts";
import { generateWorkerModelsTs } from "./templates/unified/workers/models_ts.ts";
import { generateWorkerEndpointsTs } from "./templates/unified/workers/endpoints_ts.ts";
import { generateWorkerSettingsTs } from "./templates/unified/workers/settings_ts.ts";
import { generateWorkerUrlsTs } from "./templates/unified/workers/urls_ts.ts";
import { generateWorkerViewsTs } from "./templates/unified/workers/views_ts.ts";
import { generateWorkerBaseHtml } from "./templates/unified/workers/base_html.ts";
import { generateWorkerIndexHtml } from "./templates/unified/workers/index_html.ts";
import { generateWorkerPostListHtml } from "./templates/unified/workers/post_list_html.ts";
import { generateWorkerPostFormHtml } from "./templates/unified/workers/post_form_html.ts";
import { generateWorkerPostDetailHtml } from "./templates/unified/workers/post_detail_html.ts";

import { VERSION } from "./version.ts";

export interface ProjectOptions {
  /** Project name (lowercase letters, numbers, and hyphens only). */
  name: string;
  /** Project template preset (`minimal`, `api`, or `posts`). Defaults to `minimal`. */
  template?: ProjectTemplate;
}

/**
 * Create a new Alexi project using the selected template preset.
 */
export async function createProject(options: ProjectOptions): Promise<void> {
  const { name, template = DEFAULT_TEMPLATE } = options;

  // Validate template preset
  if (!isValidTemplate(template)) {
    throw new Error(formatUnknownTemplateError(String(template)));
  }

  // Validate project name
  if (!isValidProjectName(name)) {
    throw new Error(
      `Invalid project name "${name}". Use lowercase letters, numbers, and hyphens only.`,
    );
  }

  // Check if directory already exists
  try {
    const stat = await Deno.stat(name);
    if (stat.isDirectory) {
      throw new Error(`Directory "${name}" already exists.`);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }

  console.log(`Creating project "${name}" (template: ${template})...`);
  console.log("");

  // Read the framework version for import map generation
  const version = VERSION;

  // Create directory structure
  await createDirectories(name, template);

  // Generate files
  await generateFiles(name, version, template);

  console.log("✓ Created project structure");
}

/**
 * Validate project name
 */
function isValidProjectName(name: string): boolean {
  return /^[a-z][a-z0-9-]*$/.test(name);
}

/**
 * Create project directories
 */
async function createDirectories(
  name: string,
  template: ProjectTemplate,
): Promise<void> {
  const dirs: string[] = [
    // Root
    name,
    // Project configuration
    `${name}/project`,
  ];

  if (template === "posts") {
    dirs.push(
      // Source — unified app
      `${name}/src`,
      `${name}/src/${name}`,
      `${name}/src/${name}/tests`,
      `${name}/src/${name}/migrations`,
      `${name}/src/${name}/static/${name}`,
      `${name}/src/${name}/assets/${name}`,
      `${name}/src/${name}/workers/${name}`,
      `${name}/src/${name}/templates/${name}`,
    );
  }

  for (const dir of dirs) {
    await Deno.mkdir(dir, { recursive: true });
    console.log(`  Created ${dir}/`);
  }
}

/**
 * Generate all project files for the selected template preset.
 */
async function generateFiles(
  name: string,
  version: string,
  template: ProjectTemplate,
): Promise<void> {
  const files: Array<{ path: string; content: string }> = [
    // ==========================================================================
    // Essential root & project files (shared by all presets)
    // ==========================================================================
    {
      path: `${name}/deno.jsonc`,
      content: generateDenoJsonc(name, version, template),
    },
    {
      path: `${name}/manage.ts`,
      content: generateManageTs(version),
    },
    {
      path: `${name}/.gitignore`,
      content: generateGitignore(),
    },
    {
      path: `${name}/README.md`,
      content: generateReadme(name, template),
    },
    {
      path: `${name}/project/settings.ts`,
      content: generateSettings(name, template),
    },
    {
      path: `${name}/project/production.ts`,
      content: generateProductionSettings(name, template),
    },
    {
      path: `${name}/project/urls.ts`,
      content: generateProjectUrls(name, template),
    },
    {
      path: `${name}/project/http.ts`,
      content: generateHttpTs(name),
    },
  ];

  if (template === "posts") {
    files.push(
      // ========================================================================
      // Desktop & Mobile host entrypoints (posts showcase only)
      // ========================================================================
      {
        path: `${name}/project/webui.ts`,
        content: generateWebuiTs(name),
      },
      {
        path: `${name}/project/capacitor.ts`,
        content: generateCapacitorTs(name),
      },
      // ========================================================================
      // Unified app — server-side (root level)
      // ========================================================================
      {
        path: `${name}/src/${name}/admin.ts`,
        content: generateAdminTs(name),
      },
      {
        path: `${name}/src/${name}/mod.ts`,
        content: generateModTs(name),
      },
      {
        path: `${name}/src/${name}/models.ts`,
        content: generateModelsTs(name),
      },
      {
        path: `${name}/src/${name}/serializers.ts`,
        content: generateSerializersTs(name),
      },
      {
        path: `${name}/src/${name}/viewsets.ts`,
        content: generateViewsetsTs(name),
      },
      {
        path: `${name}/src/${name}/urls.ts`,
        content: generateUrlsTs(name),
      },
      {
        path: `${name}/src/${name}/views.ts`,
        content: generateViewsTs(name),
      },
      {
        path: `${name}/src/${name}/tests/post_test.ts`,
        content: generatePostTestTs(name),
      },
      {
        path: `${name}/src/${name}/migrations/0001_init.ts`,
        content: generateInitMigration(name),
      },
      // ========================================================================
      // Unified app — assets (frontend entry point)
      // ========================================================================
      {
        path: `${name}/src/${name}/assets/${name}/${name}.ts`,
        content: generateAssetModTs(name),
      },
      // ========================================================================
      // Unified app — workers (Service Worker)
      // ========================================================================
      {
        path: `${name}/src/${name}/workers/${name}/worker.ts`,
        content: generateWorkerModTs(name),
      },
      {
        path: `${name}/src/${name}/workers/${name}/models.ts`,
        content: generateWorkerModelsTs(name),
      },
      {
        path: `${name}/src/${name}/workers/${name}/endpoints.ts`,
        content: generateWorkerEndpointsTs(name),
      },
      {
        path: `${name}/src/${name}/workers/${name}/settings.ts`,
        content: generateWorkerSettingsTs(name),
      },
      {
        path: `${name}/src/${name}/workers/${name}/urls.ts`,
        content: generateWorkerUrlsTs(name),
      },
      {
        path: `${name}/src/${name}/workers/${name}/views.ts`,
        content: generateWorkerViewsTs(name),
      },
      {
        path: `${name}/src/${name}/templates/${name}/base.html`,
        content: generateWorkerBaseHtml(name),
      },
      {
        path: `${name}/src/${name}/templates/${name}/index.html`,
        content: generateWorkerIndexHtml(name),
      },
      {
        path: `${name}/src/${name}/templates/${name}/post_list.html`,
        content: generateWorkerPostListHtml(name),
      },
      {
        path: `${name}/src/${name}/templates/${name}/post_form.html`,
        content: generateWorkerPostFormHtml(name),
      },
      {
        path: `${name}/src/${name}/templates/${name}/post_detail.html`,
        content: generateWorkerPostDetailHtml(name),
      },
    );
  }

  for (const file of files) {
    await Deno.writeTextFile(file.path, file.content);
    console.log(`  Created ${file.path}`);
  }
}
