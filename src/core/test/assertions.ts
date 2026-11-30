/**
 * Django-style HTTP response assertion helpers for `@alexi/core/test`.
 *
 * Pure TypeScript with zero external dependencies (does not require
 * `@std/assert`). All helpers work on both {@link TestResponse} instances
 * returned by {@link TestClient} and standard Web Fetch `Response` objects.
 *
 * @module @alexi/core/test/assertions
 */

// =============================================================================
// Error Type
// =============================================================================

/**
 * Error thrown when an assertion helper fails.
 */
export class AssertionError extends Error {
  /** Create a new {@link AssertionError} with a descriptive failure message. */
  constructor(message: string) {
    super(message);
    this.name = "AssertionError";
  }
}

// =============================================================================
// Shared Reusable Body Cache
// =============================================================================

const _responseBodyTextCache = new WeakMap<Response, string>();

/**
 * Register a pre-buffered response body text for `response` so assertion
 * helpers can inspect it repeatedly even after the caller consumes the
 * `Response` body stream.
 *
 * @internal
 */
export function cacheResponseText(response: Response, text: string): void {
  _responseBodyTextCache.set(response, text);
}

/**
 * Safely read the response body as UTF-8 text without consuming the caller's
 * stream on plain `Response` objects, caching the result for repeated calls.
 */
async function _readResponseText(response: Response): Promise<string> {
  const cached = _responseBodyTextCache.get(response);
  if (cached !== undefined) {
    return cached;
  }

  const text = await response.clone().text();
  _responseBodyTextCache.set(response, text);
  return text;
}

// =============================================================================
// Types
// =============================================================================

/**
 * A single redirect hop `[url, statusCode]` recorded on a {@link TestResponse}
 * when `follow: true` is enabled.
 */
export type RedirectStep = [url: string, statusCode: number];

/**
 * Minimal duck-typed shape checked by {@link assertRedirects} on responses
 * returned by {@link TestClient} with `follow: true`.
 */
interface ResponseWithRedirectChain extends Response {
  readonly redirectChain?: readonly RedirectStep[];
  readonly baseUrl?: string;
}

/**
 * Optional configuration for {@link assertContains} and
 * {@link assertNotContains}.
 */
export interface AssertContainsOptions {
  /**
   * When specified, also assert that `response.status === statusCode`.
   */
  statusCode?: number;

  /**
   * Only used by {@link assertContains}: assert that `text` occurs exactly
   * `count` times (non-overlapping) in the response body.
   */
  count?: number;

  /**
   * Optional custom message prepended to assertion failure errors.
   */
  message?: string;
}

// =============================================================================
// Internal Helpers
// =============================================================================

const DEFAULT_BASE_URL = "http://testserver";

function _fail(detail: string, customMessage?: string): never {
  throw new AssertionError(
    customMessage ? `${customMessage}: ${detail}` : detail,
  );
}

function _urlsMatch(
  actual: string,
  expected: string,
  baseUrl: string = DEFAULT_BASE_URL,
): boolean {
  if (actual === expected) return true;
  try {
    const actualResolved = new URL(actual, baseUrl).href;
    const expectedResolved = new URL(expected, baseUrl).href;
    return actualResolved === expectedResolved;
  } catch {
    return false;
  }
}

function _countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) break;
    count++;
    index = found + needle.length;
  }
  return count;
}

// =============================================================================
// Assertions
// =============================================================================

/**
 * Assert that `response.status` equals `expectedStatus`.
 *
 * @param response - HTTP response to check.
 * @param expectedStatus - Expected HTTP status code (e.g. `200`, `201`, `404`).
 * @param message - Optional custom failure message prefix.
 * @throws {AssertionError} If the status code does not match.
 *
 * @example
 * ```ts
 * const res = await client.get("/api/health/");
 * assertStatus(res, 200);
 * ```
 */
export function assertStatus(
  response: Response,
  expectedStatus: number,
  message?: string,
): void {
  if (response.status !== expectedStatus) {
    _fail(
      `Expected HTTP status ${expectedStatus}, got ${response.status}.`,
      message,
    );
  }
}

/**
 * Assert that `response` redirected to `expectedUrl` with `statusCode`
 * (defaults to `302`).
 *
 * Works seamlessly for both:
 * - **Unfollowed redirects** (`follow: false`, default): checks
 *   `response.status === statusCode` and matches the `Location` header against
 *   `expectedUrl`.
 * - **Followed redirects** (`follow: true`): checks the first hop in
 *   `response.redirectChain` against `statusCode`, matches the final redirect
 *   target URL against `expectedUrl`, and (when `targetStatusCode` is given)
 *   asserts `response.status === targetStatusCode`.
 *
 * Relative and absolute URLs pointing to the same origin/path/query are
 * treated as equivalent (e.g. `Location: http://testserver/login/` matches
 * `expectedUrl: "/login/"`).
 *
 * Mirrors Django's `SimpleTestCase.assertRedirects()`.
 *
 * @param response - HTTP response to check.
 * @param expectedUrl - Expected redirect destination URL or path.
 * @param statusCode - Expected redirect HTTP status code. @default 302
 * @param targetStatusCode - Optional expected final status code when `follow: true`.
 * @param message - Optional custom failure message prefix.
 * @throws {AssertionError} If the status code or destination URL does not match.
 *
 * @example
 * ```ts
 * const res = await client.get("/secret/");
 * assertRedirects(res, "/login/?next=/secret/");
 *
 * const permanent = await client.get("/old-path/");
 * assertRedirects(permanent, "/new-path/", 301);
 *
 * const followed = await client.post("/login/", {
 *   form: { username: "alice", password: "secret" },
 *   follow: true,
 * });
 * assertRedirects(followed, "/dashboard/", 302, 200);
 * ```
 */
export function assertRedirects(
  response: Response,
  expectedUrl: string,
  statusCode: number = 302,
  targetStatusCode?: number,
  message?: string,
): void {
  const withChain = response as ResponseWithRedirectChain;
  const baseUrl = withChain.baseUrl ?? DEFAULT_BASE_URL;
  const chain = withChain.redirectChain;

  if (chain && chain.length > 0) {
    const [, firstStatus] = chain[0];
    if (firstStatus !== statusCode) {
      _fail(
        `Response didn't redirect as expected: expected redirect status ${statusCode}, got ${firstStatus}.`,
        message,
      );
    }

    const [finalUrl] = chain[chain.length - 1];
    if (!_urlsMatch(finalUrl, expectedUrl, baseUrl)) {
      _fail(
        `Response redirected to "${finalUrl}", expected "${expectedUrl}".`,
        message,
      );
    }

    if (
      targetStatusCode !== undefined && response.status !== targetStatusCode
    ) {
      _fail(
        `Couldn't retrieve redirection page "${finalUrl}": expected target status ${targetStatusCode}, got ${response.status}.`,
        message,
      );
    }
    return;
  }

  if (response.status !== statusCode) {
    _fail(
      `Response didn't redirect as expected: expected HTTP status ${statusCode}, got ${response.status}.`,
      message,
    );
  }

  const location = response.headers.get("Location");
  if (!location) {
    _fail(
      `Response has status ${response.status} but is missing a Location header.`,
      message,
    );
  }

  if (!_urlsMatch(location, expectedUrl, baseUrl)) {
    _fail(
      `Response redirected to "${location}", expected "${expectedUrl}".`,
      message,
    );
  }
}

/**
 * Assert that the response body contains `text`.
 *
 * Reads the response body safely via a cached clone so multiple assertions and
 * subsequent `await response.text()` / `await response.json()` calls all work
 * on the same `Response`.
 *
 * Mirrors Django's `SimpleTestCase.assertContains()`.
 *
 * @param response - HTTP response to inspect.
 * @param text - Substring expected to appear in the response body.
 * @param options - Optional `{ statusCode, count, message }` constraints.
 * @throws {AssertionError} If the text is missing (or count / status differs).
 *
 * @example
 * ```ts
 * const res = await client.get("/posts/");
 * await assertContains(res, "Welcome to Alexi");
 * await assertContains(res, "<li>", { count: 3, statusCode: 200 });
 * ```
 */
export async function assertContains(
  response: Response,
  text: string,
  options: AssertContainsOptions = {},
): Promise<void> {
  if (options.statusCode !== undefined) {
    assertStatus(response, options.statusCode, options.message);
  }

  const body = await _readResponseText(response);

  if (options.count !== undefined) {
    const actualCount = _countOccurrences(body, text);
    if (actualCount !== options.count) {
      _fail(
        `Found ${actualCount} instance(s) of ${
          JSON.stringify(text)
        } in response body, expected ${options.count}.`,
        options.message,
      );
    }
    return;
  }

  if (!body.includes(text)) {
    _fail(
      `Couldn't find ${JSON.stringify(text)} in response body.`,
      options.message,
    );
  }
}

/**
 * Assert that the response body does **not** contain `text`.
 *
 * Reads the response body safely via a cached clone so multiple assertions and
 * subsequent `await response.text()` / `await response.json()` calls all work
 * on the same `Response`.
 *
 * Mirrors Django's `SimpleTestCase.assertNotContains()`.
 *
 * @param response - HTTP response to inspect.
 * @param text - Substring that must not appear in the response body.
 * @param options - Optional `{ statusCode, message }` constraints.
 * @throws {AssertionError} If the text is present (or status differs).
 *
 * @example
 * ```ts
 * const res = await client.get("/posts/");
 * await assertNotContains(res, "Draft Post");
 * ```
 */
export async function assertNotContains(
  response: Response,
  text: string,
  options: Pick<AssertContainsOptions, "statusCode" | "message"> = {},
): Promise<void> {
  if (options.statusCode !== undefined) {
    assertStatus(response, options.statusCode, options.message);
  }

  const body = await _readResponseText(response);

  if (body.includes(text)) {
    _fail(
      `Response body unexpectedly contained ${JSON.stringify(text)}.`,
      options.message,
    );
  }
}
