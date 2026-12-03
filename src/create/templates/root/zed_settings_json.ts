/**
 * .zed/settings.json template generator
 *
 * Configures the Zed editor to use the Deno language server and formatter for
 * JavaScript, TypeScript, and TSX files while disabling Node/TS language
 * servers (`vtsls`, `typescript-language-server`, `eslint`) that cannot resolve
 * `deno.json(c)` `jsr:` imports or workspace links.
 *
 * @module @alexi/create/templates/root/zed_settings_json
 */

/**
 * Generate `.zed/settings.json` content for a new project.
 */
export function generateZedSettingsJson(): string {
  const languageConfig = {
    language_servers: [
      "deno",
      "!typescript-language-server",
      "!vtsls",
      "!eslint",
    ],
    formatter: "language_server",
  };

  const config = {
    lsp: {
      deno: {
        settings: {
          deno: {
            enable: true,
          },
        },
      },
    },
    languages: {
      JavaScript: { ...languageConfig },
      TypeScript: { ...languageConfig },
      TSX: { ...languageConfig },
    },
  };

  return JSON.stringify(config, null, 2) + "\n";
}
