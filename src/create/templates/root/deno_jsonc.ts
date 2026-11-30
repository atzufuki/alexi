/**
 * deno.jsonc template generator
 *
 * @module @alexi/create/templates/root/deno_jsonc
 */

import { DEFAULT_TEMPLATE, type ProjectTemplate } from "../../args.ts";

/**
 * Generate deno.jsonc content for a new project.
 *
 * @param name - Project name
 * @param version - Alexi framework version (e.g. "0.53.6")
 * @param template - Project template preset (`minimal`, `api`, or `posts`)
 */
export function generateDenoJsonc(
  name: string,
  version: string,
  template: ProjectTemplate = DEFAULT_TEMPLATE,
): string {
  const versionRange = `^${version}`;

  if (template === "minimal") {
    const config = {
      tasks: {
        dev:
          "deno run -A --unstable-kv manage.ts runserver --settings ./project/settings.ts",
        serve: "deno serve -A --unstable-kv project/http.ts",
        test: "deno test -A --unstable-kv",
        collectstatic:
          "deno run -A --unstable-kv manage.ts collectstatic --no-input --settings ./project/settings.ts",
      },
      imports: {
        "@alexi/core": `jsr:@alexi/core@${versionRange}`,
        "@alexi/core/management": `jsr:@alexi/core@${versionRange}/management`,
      },
      compilerOptions: {
        lib: ["deno.ns", "dom", "dom.iterable", "esnext"],
        strict: true,
      },
    };
    return JSON.stringify(config, null, 2) + "\n";
  }

  if (template === "api") {
    const config = {
      tasks: {
        dev:
          "deno run -A --unstable-kv manage.ts runserver --settings ./project/settings.ts",
        serve: "deno serve -A --unstable-kv project/http.ts",
        test: "deno test -A --unstable-kv",
        collectstatic:
          "deno run -A --unstable-kv manage.ts collectstatic --no-input --settings ./project/settings.ts",
      },
      imports: {
        "@alexi/core": `jsr:@alexi/core@${versionRange}`,
        "@alexi/core/management": `jsr:@alexi/core@${versionRange}/management`,
        "@alexi/restframework": `jsr:@alexi/restframework@${versionRange}`,
      },
      compilerOptions: {
        lib: ["deno.ns", "dom", "dom.iterable", "esnext"],
        strict: true,
      },
    };
    return JSON.stringify(config, null, 2) + "\n";
  }

  const config = {
    tasks: {
      dev:
        "deno run -A --unstable-kv --unstable-bundle manage.ts runserver --settings ./project/settings.ts",
      serve: "deno serve -A --unstable-kv project/http.ts",
      test: "deno test -A --unstable-kv",
      bundle:
        "deno run -A --unstable-kv --unstable-bundle manage.ts bundle --settings ./project/settings.ts",
      collectstatic:
        "deno run -A --unstable-kv --unstable-bundle manage.ts collectstatic --no-input --settings ./project/settings.ts",
      webui: "deno run -A --unstable-kv --unstable-ffi project/webui.ts",
      "build:webui":
        `deno compile -A --unstable-kv --unstable-ffi -o ${name} project/webui.ts`,
      "mobile:sync": "deno run -A project/capacitor.ts sync",
      "mobile:ios": "deno run -A project/capacitor.ts run --target ios",
      "mobile:android": "deno run -A project/capacitor.ts run --target android",
    },
    imports: {
      // Alexi framework (v2 consolidated packages)
      "@alexi/core": `jsr:@alexi/core@${versionRange}`,
      "@alexi/core/management": `jsr:@alexi/core@${versionRange}/management`,
      "@alexi/restframework": `jsr:@alexi/restframework@${versionRange}`,
      "@alexi/bundler": `jsr:@alexi/bundler@${versionRange}`,
      "@alexi/webui": `jsr:@alexi/webui@${versionRange}`,
      "@alexi/capacitor": `jsr:@alexi/capacitor@${versionRange}`,

      // App imports — one entry point per app
      [`@${name}/`]: `./src/${name}/`,
      [`@${name}/workers`]: `./src/${name}/workers/${name}/mod.ts`,
      [`@${name}/workers/urls`]: `./src/${name}/workers/${name}/urls.ts`,
      [`@${name}/workers/`]: `./src/${name}/workers/${name}/`,
    },
    compilerOptions: {
      lib: ["deno.ns", "dom", "dom.iterable", "esnext"],
      strict: true,
    },
  };

  return JSON.stringify(config, null, 2) + "\n";
}
