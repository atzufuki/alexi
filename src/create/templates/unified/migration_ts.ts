/**
 * Migration template generator
 *
 * @module @alexi/create/templates/unified/migration_ts
 */

/**
 * Generate migrations/0001_init.ts content
 */
export function generateInitMigration(name: string): string {
  return `/**
 * ${toPascalCase(name)} Initial Migration
 *
 * @module ${name}/migrations/0001_init
 */

import { Migration } from "@alexi/core/db/migrations";
import type { MigrationSchemaEditor } from "@alexi/core/db/migrations";
import { PostModel, UserModel } from "../models.ts";

/**
 * Initial schema migration for ${name}.
 *
 * Creates the initial UserModel and PostModel tables.
 * \`backwards()\` is automatically derived from the recorded operations.
 */
export default class Migration0001 extends Migration {
  readonly name = "0001_init";
  override dependencies = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(UserModel);
    await schema.createModel(PostModel);
  }
}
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
