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
import type {
  MigrationDependency,
  MigrationSchemaEditor,
} from "@alexi/core/db/migrations";
import {
  AutoField,
  BooleanField,
  CharField,
  DateTimeField,
  ImageField,
  Model,
  TextField,
} from "@alexi/core/db";

// ============================================================================
// Snapshot Models (frozen at this migration's point in time)
// ============================================================================

class UserModel extends Model {
  static override meta = {
    dbTable: "users",
  };

  id = new AutoField({ primaryKey: true });
  email = new CharField({ maxLength: 254 });
  password = new CharField({ maxLength: 256, blank: true });
  firstName = new CharField({ maxLength: 150, blank: true });
  lastName = new CharField({ maxLength: 150, blank: true });
  isAdmin = new BooleanField({ default: false });
  isActive = new BooleanField({ default: true });
  dateJoined = new DateTimeField({ autoNowAdd: true });
  lastLogin = new DateTimeField({ null: true, blank: true });
}

class PostModel extends Model {
  static override meta = {
    dbTable: "posts",
    ordering: ["-createdAt"],
  };

  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  content = new TextField({ blank: true });
  cover = new ImageField({ uploadTo: "covers/", null: true, blank: true });
  published = new BooleanField({ default: false });
  createdAt = new DateTimeField({ autoNowAdd: true });
  updatedAt = new DateTimeField({ autoNow: true });
}

// ============================================================================
// Migration
// ============================================================================

/**
 * Initial schema migration for ${name}.
 *
 * Creates the initial UserModel and PostModel tables from frozen snapshots.
 * \`backwards()\` is automatically derived from the recorded operations.
 */
export default class Migration0001Init extends Migration {
  readonly name: string = "0001_init";
  override dependencies: MigrationDependency[] = [];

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
