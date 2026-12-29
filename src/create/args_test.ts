/**
 * Unit tests for @alexi/create CLI argument parsing.
 *
 * @module @alexi/create/args_test
 */

import {
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1";
import {
  DEFAULT_TEMPLATE,
  isValidTemplate,
  parseArgs,
  VALID_TEMPLATES,
} from "./args.ts";

Deno.test("parseArgs: defaults template to 'minimal' when omitted", () => {
  const args = parseArgs(["my-project"]);
  assertEquals(args.projectName, "my-project");
  assertEquals(args.template, "minimal");
  assertEquals(DEFAULT_TEMPLATE, "minimal");
  assertEquals(args.help, false);
  assertEquals(args.version, false);
});

Deno.test("parseArgs: supports --template <name> after project name", () => {
  const args = parseArgs(["my-blog", "--template", "posts"]);
  assertEquals(args.projectName, "my-blog");
  assertEquals(args.template, "posts");
});

Deno.test("parseArgs: supports --template <name> before project name", () => {
  const args = parseArgs(["--template", "api", "my-api"]);
  assertEquals(args.projectName, "my-api");
  assertEquals(args.template, "api");
});

Deno.test("parseArgs: supports --template=<name>", () => {
  const minimal = parseArgs(["app-a", "--template=minimal"]);
  assertEquals(minimal.projectName, "app-a");
  assertEquals(minimal.template, "minimal");

  const api = parseArgs(["--template=api", "app-b"]);
  assertEquals(api.projectName, "app-b");
  assertEquals(api.template, "api");

  const posts = parseArgs(["app-c", "--template=posts"]);
  assertEquals(posts.projectName, "app-c");
  assertEquals(posts.template, "posts");
});

Deno.test("parseArgs: supports -t <name> and -t=<name>", () => {
  const shortSpace = parseArgs(["my-api", "-t", "api"]);
  assertEquals(shortSpace.projectName, "my-api");
  assertEquals(shortSpace.template, "api");

  const shortEquals = parseArgs(["-t=posts", "my-blog"]);
  assertEquals(shortEquals.projectName, "my-blog");
  assertEquals(shortEquals.template, "posts");
});

Deno.test("parseArgs: throws helpful error listing valid options on unknown template", () => {
  const err = assertThrows(
    () => parseArgs(["my-project", "--template", "unknown"]),
    Error,
  );
  assertStringIncludes(err.message, 'Unknown template "unknown"');
  for (const valid of VALID_TEMPLATES) {
    assertStringIncludes(err.message, valid);
  }

  const errEq = assertThrows(
    () => parseArgs(["my-project", "--template=spa"]),
    Error,
  );
  assertStringIncludes(errEq.message, 'Unknown template "spa"');
  assertStringIncludes(errEq.message, "minimal");
  assertStringIncludes(errEq.message, "posts");
  assertStringIncludes(errEq.message, "api");

  const errShort = assertThrows(
    () => parseArgs(["my-project", "-t", "invalid"]),
    Error,
  );
  assertStringIncludes(errShort.message, 'Unknown template "invalid"');
});

Deno.test("parseArgs: throws helpful error when --template or -t is missing a value", () => {
  const errMissing = assertThrows(
    () => parseArgs(["my-project", "--template"]),
    Error,
  );
  assertStringIncludes(errMissing.message, "Missing value");
  assertStringIncludes(errMissing.message, "minimal");

  const errEmptyEq = assertThrows(
    () => parseArgs(["my-project", "--template="]),
    Error,
  );
  assertStringIncludes(errEmptyEq.message, "Missing value");

  const errShortMissing = assertThrows(
    () => parseArgs(["-t", "--help"]),
    Error,
  );
  assertStringIncludes(errShortMissing.message, "Missing value");
});

Deno.test("isValidTemplate: validates known templates only", () => {
  assertEquals(isValidTemplate("minimal"), true);
  assertEquals(isValidTemplate("posts"), true);
  assertEquals(isValidTemplate("api"), true);
  assertEquals(isValidTemplate("other"), false);
  assertEquals(isValidTemplate(""), false);
});
