/**
 * Argument parser for @alexi/create CLI
 *
 * @module @alexi/create/args
 */

/**
 * Supported project template presets for `@alexi/create`.
 */
export type ProjectTemplate = "minimal" | "posts" | "api";

/**
 * List of valid template preset names.
 */
export const VALID_TEMPLATES: readonly ProjectTemplate[] = [
  "minimal",
  "posts",
  "api",
] as const;

/**
 * Default project template preset used when `--template` is omitted.
 */
export const DEFAULT_TEMPLATE: ProjectTemplate = "minimal";

/**
 * Type guard verifying whether a string is a supported {@link ProjectTemplate}.
 */
export function isValidTemplate(value: string): value is ProjectTemplate {
  return (VALID_TEMPLATES as readonly string[]).includes(value);
}

/**
 * Build a helpful error message for an unknown template preset.
 */
export function formatUnknownTemplateError(value: string): string {
  return `Unknown template "${value}". Valid templates are: ${
    VALID_TEMPLATES.join(", ")
  }.`;
}

export interface CreateArgs {
  projectName: string | null;
  template: ProjectTemplate;
  help: boolean;
  version: boolean;
}

/**
 * Parse command-line arguments for the create CLI.
 *
 * Supports:
 * - `--template <name>`, `--template=<name>`, `-t <name>`, `-t=<name>`
 * - `-h`, `--help`
 * - `-v`, `--version`
 *
 * @throws {Error} When `--template` / `-t` is given an unknown or missing value.
 */
export function parseArgs(args: string[]): CreateArgs {
  const result: CreateArgs = {
    projectName: null,
    template: DEFAULT_TEMPLATE,
    help: false,
    version: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    // Flags
    if (arg === "--help" || arg === "-h") {
      result.help = true;
      continue;
    }

    if (arg === "--version" || arg === "-v") {
      result.version = true;
      continue;
    }

    // --template=<name> or -t=<name>
    if (arg.startsWith("--template=") || arg.startsWith("-t=")) {
      const value = arg.slice(arg.indexOf("=") + 1).trim();
      if (!value) {
        throw new Error(
          `Missing value for --template. Valid templates are: ${
            VALID_TEMPLATES.join(", ")
          }.`,
        );
      }
      if (!isValidTemplate(value)) {
        throw new Error(formatUnknownTemplateError(value));
      }
      result.template = value;
      continue;
    }

    // --template <name> or -t <name>
    if (arg === "--template" || arg === "-t") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(
          `Missing value for ${arg}. Valid templates are: ${
            VALID_TEMPLATES.join(", ")
          }.`,
        );
      }
      i++;
      if (!isValidTemplate(next)) {
        throw new Error(formatUnknownTemplateError(next));
      }
      result.template = next;
      continue;
    }

    // Skip unknown flags
    if (arg.startsWith("-")) {
      console.warn(`Warning: Unknown option "${arg}"`);
      continue;
    }

    // Positional argument - project name
    if (!result.projectName) {
      result.projectName = arg;
    }
  }

  return result;
}
