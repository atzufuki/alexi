/**
 * Built-in Django-style default URLconf welcome page for Alexi.
 *
 * Mirrors `django.views.debug.default_urlconf`: served automatically by
 * {@link Application} when `debug: true` and a `GET /` (or `HEAD /`) request
 * does not match any user-defined root route.
 *
 * Automatically yields as soon as the user defines any root `""` route, and is
 * disabled when `debug: false`.
 *
 * Pure TypeScript, zero external dependencies, zero external CDN links, and
 * XSS-safe.
 *
 * @module @alexi/core/default_urlconf
 */

/**
 * Options for rendering the default welcome page HTML.
 */
export interface DefaultUrlconfOptions {
  /** Optional Alexi version string to display in the header. */
  version?: string;
}

/**
 * Escape HTML special characters to prevent XSS.
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Render the self-contained HTML for the Alexi debug welcome page.
 *
 * @param options - Optional rendering options
 * @returns Complete HTML5 document string
 */
export function renderDefaultUrlconfHtml(
  options: DefaultUrlconfOptions = {},
): string {
  const versionBadge = options.version
    ? `<span class="badge">v${escapeHtml(options.version)}</span>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>The install worked successfully! Congratulations! — Alexi</title>
  <style>
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #475569;
      --accent: #0f766e;
      --accent-soft: #ccfbf1;
      --accent-text: #115e59;
      --code-bg: #f1f5f9;
      --code-text: #0f172a;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1120;
        --surface: #111827;
        --border: #1f2937;
        --text: #f8fafc;
        --muted: #94a3b8;
        --accent: #14b8a6;
        --accent-soft: #134e4a;
        --accent-text: #99f6e4;
        --code-bg: #1e293b;
        --code-text: #e2e8f0;
      }
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen,
        Ubuntu, Cantarell, "Helvetica Neue", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.6;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }
    header {
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      padding: 1rem 1.5rem;
    }
    .header-inner {
      max-width: 960px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 0.625rem;
      font-size: 1.25rem;
      font-weight: 700;
      color: var(--accent);
      text-decoration: none;
      letter-spacing: -0.02em;
    }
    .badges {
      display: flex;
      align-items: center;
      gap: 0.5rem;
    }
    .badge {
      display: inline-block;
      font-size: 0.75rem;
      font-weight: 600;
      padding: 0.2rem 0.6rem;
      border-radius: 9999px;
      background: var(--accent-soft);
      color: var(--accent-text);
    }
    main {
      flex: 1;
      max-width: 960px;
      width: 100%;
      margin: 0 auto;
      padding: 3rem 1.5rem;
    }
    .hero {
      text-align: center;
      max-width: 680px;
      margin: 0 auto 3rem;
    }
    .hero-icon {
      width: 72px;
      height: 72px;
      margin: 0 auto 1.5rem;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: 1rem;
      background: var(--accent-soft);
      color: var(--accent-text);
    }
    h1 {
      font-size: clamp(1.75rem, 3.5vw, 2.25rem);
      font-weight: 700;
      letter-spacing: -0.025em;
      margin-bottom: 0.75rem;
    }
    .subtitle {
      color: var(--muted);
      font-size: 1.05rem;
    }
    .subtitle code {
      background: var(--code-bg);
      color: var(--code-text);
      padding: 0.15rem 0.4rem;
      border-radius: 0.3rem;
      font-size: 0.9em;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 1.25rem;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 0.75rem;
      padding: 1.5rem;
      display: flex;
      flex-direction: column;
      gap: 0.75rem;
    }
    .card h2 {
      font-size: 1.05rem;
      font-weight: 600;
    }
    .card p {
      color: var(--muted);
      font-size: 0.925rem;
    }
    pre {
      background: var(--code-bg);
      color: var(--code-text);
      padding: 0.75rem 0.9rem;
      border-radius: 0.5rem;
      overflow-x: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.825rem;
      line-height: 1.5;
    }
    a.link {
      color: var(--accent);
      font-weight: 600;
      text-decoration: none;
      font-size: 0.925rem;
    }
    a.link:hover {
      text-decoration: underline;
    }
    .links {
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
      margin-top: 0.25rem;
    }
    footer {
      border-top: 1px solid var(--border);
      padding: 1.25rem 1.5rem;
      text-align: center;
      color: var(--muted);
      font-size: 0.85rem;
    }
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <a class="brand" href="/">Alexi</a>
      <div class="badges">
        ${versionBadge}
        <span class="badge">DEBUG = true</span>
      </div>
    </div>
  </header>
  <main>
    <section class="hero">
      <div class="hero-icon" aria-hidden="true">
        <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"></path>
          <path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"></path>
          <path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"></path>
          <path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"></path>
        </svg>
      </div>
      <h1>The install worked successfully! Congratulations!</h1>
      <p class="subtitle">
        You are seeing this page because <code>DEBUG = true</code> is in your
        settings file and you have not configured a root URL in
        <code>project/urls.ts</code>.
      </p>
    </section>

    <section class="grid" aria-label="Next steps">
      <article class="card">
        <h2>Create your first app</h2>
        <p>Scaffold a new Alexi app with models, views, URLs, and tests:</p>
        <pre><code>deno run -A manage.ts startapp myapp</code></pre>
        <p>
          Then add <code>MyappConfig</code> to <code>INSTALLED_APPS</code> in
          <code>project/settings.ts</code> and mount its URLs in
          <code>project/urls.ts</code>.
        </p>
      </article>

      <article class="card">
        <h2>Visit the Admin Panel</h2>
        <p>
          Alexi ships with a Django-style admin interface pre-mounted at
          <code>/admin/</code>. Create a superuser to sign in:
        </p>
        <pre><code>deno run -A --unstable-kv manage.ts createsuperuser --settings ./project/settings.ts</code></pre>
        <a class="link" href="/admin/">Open Admin Panel &rarr;</a>
      </article>

      <article class="card">
        <h2>Documentation &amp; Guides</h2>
        <p>
          Ready to build? Add a root <code>path("", ...)</code> route in
          <code>project/urls.ts</code> to replace this page, or explore the docs:
        </p>
        <div class="links">
          <a class="link" href="https://github.com/atzufuki/alexi/blob/main/docs/getting-started.md" rel="noopener noreferrer">Getting Started Guide &rarr;</a>
          <a class="link" href="https://github.com/atzufuki/alexi/blob/main/docs/tutorial.md" rel="noopener noreferrer">Tutorial: Build a Blog App &rarr;</a>
          <a class="link" href="https://github.com/atzufuki/alexi" rel="noopener noreferrer">Alexi on GitHub &rarr;</a>
        </div>
      </article>
    </section>
  </main>
  <footer>
    Powered by Alexi &mdash; Django-aligned full-stack framework for Deno.
  </footer>
</body>
</html>
`;
}

/**
 * Default URLconf view mirroring `django.views.debug.default_urlconf`.
 *
 * Returns a `200 OK` HTML welcome page for `GET /` and an empty-body `200 OK`
 * response with `Content-Type: text/html; charset=utf-8` for `HEAD /`.
 *
 * @param request - Incoming HTTP request
 * @param options - Optional rendering options
 * @returns HTTP 200 HTML response
 */
export function defaultUrlconf(
  request: Request,
  options: DefaultUrlconfOptions = {},
): Response {
  const body = request.method === "HEAD"
    ? null
    : renderDefaultUrlconfHtml(options);
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
    },
  });
}
