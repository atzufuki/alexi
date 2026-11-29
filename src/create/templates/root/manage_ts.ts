/**
 * manage.ts template generator
 *
 * @module @alexi/create/templates/root/manage_ts
 */

import { VERSION } from "../../version.ts";

/**
 * Generate manage.ts content for a new project
 *
 * @param version - Alexi framework version string (defaults to package VERSION)
 */
export function generateManageTs(version: string = VERSION): string {
  return `#!/usr/bin/env -S deno run -A --unstable-kv
/**
 * Django-style management entry point
 *
 * Run with:
 *   deno task dev     # Start the web server
 *   deno task test    # Run tests
 */

import {
  alexiManagementCommands,
  getCliApplication,
} from "@alexi/core/management";

const management = await getCliApplication({
  programName: "manage.ts",
  title: "Alexi Management Commands",
  usage: [
    "Usage:",
    "  deno task <command> [options]",
    "  deno run -A manage.ts <command> [options]",
  ],
  version: "Alexi Framework v${version}",
  commands: alexiManagementCommands,
});
await management.execute(Deno.args);
`;
}
