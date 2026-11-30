#!/usr/bin/env -S deno run -A
/**
 * @alexi/create - Project scaffolding CLI for Alexi
 *
 * Scaffolds a clean Django-style minimal project by default, with optional
 * starter presets (`--template minimal | api | posts`).
 *
 * @example
 * ```bash
 * deno run -A jsr:@alexi/create my-project
 * deno run -A jsr:@alexi/create my-api --template api
 * deno run -A jsr:@alexi/create my-blog --template posts
 * ```
 *
 * @module @alexi/create
 */

import { type CreateArgs, parseArgs } from "./args.ts";
import { createProject } from "./project.ts";
import { printHelp, printVersion } from "./help.ts";
import { VERSION } from "./version.ts";

async function main(): Promise<number> {
  let args: CreateArgs;
  try {
    args = parseArgs(Deno.args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    console.error("");
    console.error("Run with --help for available options.");
    return 1;
  }

  if (args.help) {
    printHelp();
    return 0;
  }

  if (args.version) {
    printVersion(VERSION);
    return 0;
  }

  if (!args.projectName) {
    console.error("Error: Project name is required.");
    console.error("");
    console.error(
      "Usage: deno run -A jsr:@alexi/create <project-name> [--template minimal|api|posts]",
    );
    console.error("");
    console.error("Run with --help for more options.");
    return 1;
  }

  try {
    await createProject({
      name: args.projectName,
      template: args.template,
    });

    console.log("");
    console.log(
      `✓ Project "${args.projectName}" created successfully (template: ${args.template})!`,
    );
    console.log("");
    console.log("Next steps:");
    console.log(`  cd ${args.projectName}`);
    console.log("  deno task dev");
    if (args.template === "minimal" || args.template === "api") {
      console.log("");
      console.log("Create your first app:");
      console.log("  deno run -A manage.ts startapp myapp");
    }
    console.log("");
    console.log("This will start:");
    console.log("  • Web server on http://localhost:8000");
    console.log("  • Admin panel on http://localhost:8000/admin/");
    if (args.template === "api") {
      console.log("  • Health endpoint on http://localhost:8000/api/health/");
    }
    console.log("");

    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    return 1;
  }
}

Deno.exit(await main());
