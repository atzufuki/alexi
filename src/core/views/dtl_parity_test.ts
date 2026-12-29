/**
 * Phase 4c unit tests: DTL filters, pipes, tags ({% url %}, {% static %},
 * {% csrf_token %}, {% with %}, {% load %}), boolean {% if %} expressions,
 * compiled AST caching, and TEMPLATES.OPTIONS.contextProcessors.
 */

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";

import {
  authContextProcessor,
  clearAstCache,
  clearContextProcessors,
  clearTemplateCache,
  csrfContextProcessor,
  debugContextProcessor,
  invalidateTemplate,
  markSafe,
  mediaContextProcessor,
  MemoryTemplateLoader,
  registerContextProcessor,
  registerFilter,
  render,
  requestContextProcessor,
  setTemplateDebug,
  staticContextProcessor,
  type TemplateLoader,
  templateRegistry,
  TemplateView,
  templateView,
  unregisterFilter,
} from "./mod.ts";
import { configureSettings, resetSettings } from "../conf.ts";
import { setRequestContext } from "../context.ts";
import { include, path, setUrlConf } from "../urls/mod.ts";
import { configureStorages, resetStorage } from "../storage/mod.ts";
import { MemoryStorage } from "../storage/backends/memory.ts";

// =============================================================================
// Helper
// =============================================================================

async function renderStr(
  source: string,
  ctx: Record<string, unknown> = {},
  extra: Record<string, string> = {},
): Promise<string> {
  const loader = new MemoryTemplateLoader();
  loader.register("__main__", source);
  for (const [name, src] of Object.entries(extra)) {
    loader.register(name, src);
  }
  return await render("__main__", ctx, loader);
}

// =============================================================================
// 1. DTL Filters & Whitespace Around Pipes (#460)
// =============================================================================

Deno.test("DTL filters: whitespace around pipes and colons", async () => {
  assertEquals(
    await renderStr("{{ value | escape }}", { value: "<b>hi</b>" }),
    "&lt;b&gt;hi&lt;/b&gt;",
  );
  assertEquals(
    await renderStr("{{ value|escape }}", { value: "<b>hi</b>" }),
    "&lt;b&gt;hi&lt;/b&gt;",
  );
  assertEquals(
    await renderStr("{{   value   |   trim   |   upper   }}", {
      value: "  alexi  ",
    }),
    "ALEXI",
  );
  assertEquals(
    await renderStr('{{ missing | default : "a | b" | upper }}', {}),
    "A | B",
  );
});

Deno.test("DTL filters: string case, slugify, cut, addslashes, striptags, urlencode", async () => {
  assertEquals(await renderStr("{{ s | lower }}", { s: "HeLLo" }), "hello");
  assertEquals(await renderStr("{{ s | upper }}", { s: "HeLLo" }), "HELLO");
  assertEquals(
    await renderStr("{{ s | capfirst }}", { s: "alexi framework" }),
    "Alexi framework",
  );
  assertEquals(
    await renderStr("{{ s | title }}", { s: "hello world from alexi" }),
    "Hello World From Alexi",
  );
  assertEquals(
    await renderStr("{{ s | slugify }}", { s: "Héllo, World! 2026" }),
    "hello-world-2026",
  );
  assertEquals(
    await renderStr('{{ s | cut:" " }}', { s: "a b c" }),
    "abc",
  );
  assertEquals(
    await renderStr("{{ s | addslashes | safe }}", { s: `It's "ok"` }),
    `It\\'s \\"ok\\"`,
  );
  assertEquals(
    await renderStr("{{ html | striptags }}", {
      html: "<p>Hello <strong>world</strong>!</p>",
    }),
    "Hello world!",
  );
  assertEquals(
    await renderStr("{{ q | urlencode }}", { q: "a b&c=1" }),
    "a%20b%26c%3D1",
  );
});

Deno.test("DTL filters: truncatechars, truncatewords, wordcount, linebreaks, linebreaksbr", async () => {
  assertEquals(
    await renderStr("{{ s | truncatechars:9 }}", { s: "Joel is a slug" }),
    "Joel is …",
  );
  assertEquals(
    await renderStr("{{ s | truncatechars:50 }}", { s: "short" }),
    "short",
  );
  assertEquals(
    await renderStr("{{ s | truncatewords:2 }}", { s: "one two three four" }),
    "one two …",
  );
  assertEquals(
    await renderStr("{{ s | wordcount }}", { s: "one   two\nthree" }),
    "3",
  );
  assertEquals(
    await renderStr("{{ s | linebreaksbr }}", { s: "a<b>\nc" }),
    "a&lt;b&gt;<br>c",
  );
  assertEquals(
    await renderStr("{{ s | linebreaks }}", { s: "para1\nline2\n\npara2" }),
    "<p>para1<br>line2</p>\n\n<p>para2</p>",
  );
});

Deno.test("DTL filters: default, default_if_none, yesno", async () => {
  assertEquals(
    await renderStr('{{ x | default:"fallback" }}', { x: "" }),
    "fallback",
  );
  assertEquals(
    await renderStr('{{ x | default:"fallback" }}', { x: 0 }),
    "fallback",
  );
  assertEquals(
    await renderStr('{{ missing | default:"fallback" }}', {}),
    "fallback",
  );
  assertEquals(
    await renderStr('{{ x | default_if_none:"none!" }}', { x: "" }),
    "",
  );
  assertEquals(
    await renderStr('{{ x | default_if_none:"none!" }}', { x: null }),
    "none!",
  );
  assertEquals(
    await renderStr(
      '{{ a | yesno:"yeah,no,maybe" }}/{{ b | yesno:"yeah,no,maybe" }}/{{ c | yesno:"yeah,no,maybe" }}',
      {
        a: true,
        b: false,
        c: null,
      },
    ),
    "yeah/no/maybe",
  );
});

Deno.test("DTL filters: collections (length, length_is, first, last, join, slice, dictsort, make_list)", async () => {
  assertEquals(
    await renderStr("{{ items | length }}", { items: [1, 2, 3] }),
    "3",
  );
  assertEquals(
    await renderStr("{% if items|length_is:3 %}yes{% endif %}", {
      items: [1, 2, 3],
    }),
    "yes",
  );
  assertEquals(
    await renderStr("{{ items | first }}-{{ items | last }}", {
      items: ["alpha", "beta", "gamma"],
    }),
    "alpha-gamma",
  );
  assertEquals(
    await renderStr('{{ items | join:", " }}', {
      items: ["a", "<b>", "c"],
    }),
    "a, &lt;b&gt;, c",
  );
  assertEquals(
    await renderStr('{% for x in items|slice:":2" %}{{ x }}{% endfor %}', {
      items: ["a", "b", "c", "d"],
    }),
    "ab",
  );
  assertEquals(
    await renderStr('{{ word | slice:"1:4" }}', { word: "abcdef" }),
    "bcd",
  );
  assertEquals(
    await renderStr(
      '{% for u in users|dictsort:"age" %}{{ u.name }},{% endfor %}',
      {
        users: [
          { name: "Bob", age: 30 },
          { name: "Ada", age: 20 },
          { name: "Cal", age: 25 },
        ],
      },
    ),
    "Ada,Cal,Bob,",
  );
  assertEquals(
    await renderStr(
      '{% for u in users|dictsortreversed:"age" %}{{ u.name }},{% endfor %}',
      {
        users: [
          { name: "Bob", age: 30 },
          { name: "Ada", age: 20 },
        ],
      },
    ),
    "Bob,Ada,",
  );
  assertEquals(
    await renderStr("{% for c in word|make_list %}[{{ c }}]{% endfor %}", {
      word: "hi",
    }),
    "[h][i]",
  );
});

Deno.test("DTL filters: numeric & date & json_script & custom filter", async () => {
  assertEquals(await renderStr("{{ n | add:5 }}", { n: 10 }), "15");
  assertEquals(
    await renderStr("{% if n|divisibleby:3 %}div{% endif %}", { n: 9 }),
    "div",
  );
  assertEquals(
    await renderStr(
      "{{ a | floatformat:2 }}|{{ b | floatformat }}|{{ c | floatformat }}",
      {
        a: 34.236,
        b: 34.0,
        c: 34.26,
      },
    ),
    "34.24|34|34.3",
  );
  assertEquals(
    await renderStr("{{ size | filesizeformat }}", { size: 2048 }),
    "2.0 KB",
  );
  assertEquals(
    await renderStr(
      '{{ a }} item{{ a | pluralize }}, {{ b }} cherr{{ b | pluralize:"y,ies" }}',
      { a: 1, b: 3 },
    ),
    "1 item, 3 cherries",
  );
  assertEquals(
    await renderStr('{{ d | date:"Y-m-d" }} {{ d | time:"H:i" }}', {
      d: new Date("2026-05-09T14:35:00Z"),
    }),
    "2026-05-09 14:35",
  );
  assertEquals(
    await renderStr('{{ data | json_script:"my-data" }}', {
      data: { tag: "</script>&>" },
    }),
    `<script id="my-data" type="application/json">{"tag":"\\u003C/script\\u003E\\u0026\\u003E"}</script>`,
  );

  // Custom filter registration
  registerFilter("shout", (v) => `${String(v).toUpperCase()}!!!`);
  try {
    assertEquals(
      await renderStr("{{ msg | shout }}", { msg: "hello" }),
      "HELLO!!!",
    );
  } finally {
    unregisterFilter("shout");
  }
});

// =============================================================================
// 2. {% url %}, {% static %}, {% with %}, {% load %}
// =============================================================================

Deno.test("DTL tag: {% url %} supports named routes, namespaces, kwargs, positional args, and 'as'", async () => {
  const dummy = () => new Response("ok");
  const blogUrls = [
    path("", dummy, { name: "index" }),
    path("<int:id>/", dummy, { name: "detail" }),
    path("<slug:slug>/comments/<int:commentId>/", dummy, { name: "comment" }),
  ];
  setUrlConf([
    path("", dummy, { name: "home" }),
    path("blog/", include(blogUrls, "blog")),
  ]);

  try {
    assertEquals(await renderStr('{% url "home" %}'), "/");
    assertEquals(await renderStr('{% url "blog:index" %}'), "/blog/");
    assertEquals(
      await renderStr('{% url "blog:detail" id=post.id %}', {
        post: { id: 42 },
      }),
      "/blog/42/",
    );
    assertEquals(
      await renderStr('{% url "blog:detail" post.id %}', {
        post: { id: 7 },
      }),
      "/blog/7/",
    );
    assertEquals(
      await renderStr(
        '{% url "blog:comment" "hello-world" 9 %}',
      ),
      "/blog/hello-world/comments/9/",
    );
    assertEquals(
      await renderStr(
        '{% url "blog:detail" id=12 as detail_url %}<a href="{{ detail_url }}">Go</a>',
      ),
      '<a href="/blog/12/">Go</a>',
    );
    // Dynamic route name variable
    assertEquals(
      await renderStr("{% url routeName id=3 %}", { routeName: "blog:detail" }),
      "/blog/3/",
    );
  } finally {
    setUrlConf(null);
  }
});

Deno.test("DTL tag: {% static %} resolves via STATIC_URL, STORAGES.staticfiles, and 'as'", async () => {
  resetSettings();
  resetStorage();

  // Default /static/
  assertEquals(
    await renderStr('{% load static %}{% static "css/app.css" %}'),
    "/static/css/app.css",
  );

  // With custom STATIC_URL
  configureSettings({ STATIC_URL: "https://cdn.example.com/assets/" });
  try {
    assertEquals(
      await renderStr('{% static "js/main.js" %}'),
      "https://cdn.example.com/assets/js/main.js",
    );
    assertEquals(
      await renderStr("{% static asset as asset_url %}{{ asset_url }}", {
        asset: "img/logo.png",
      }),
      "https://cdn.example.com/assets/img/logo.png",
    );
  } finally {
    resetSettings();
  }

  // With Django 4.2+ STORAGES.staticfiles
  configureStorages({
    staticfiles: new MemoryStorage({ baseUrl: "/cdn-static/" }),
  });
  try {
    assertEquals(
      await renderStr('{% static "bundle.js" %}'),
      "/cdn-static/bundle.js",
    );
  } finally {
    resetStorage();
  }
});

Deno.test("DTL tag: {% with %} binds scoped variables without leaking", async () => {
  const tpl =
    "before={{ x }}|{% with x=user.name|upper y=count|add:1 %}inside={{ x }}-{{ y }}{% endwith %}|after={{ x }}:{{ y }}";
  const out = await renderStr(tpl, {
    x: "outer",
    user: { name: "ada" },
    count: 4,
  });
  assertEquals(out, "before=outer|inside=ADA-5|after=outer:");

  // Legacy `{% with expr as name %}` syntax
  const legacy = await renderStr(
    "{% with user.name | capfirst as display %}{{ display }}{% endwith %}-{{ display }}",
    { user: { name: "grace" } },
  );
  assertEquals(legacy, "Grace-");
});

// =============================================================================
// 3. Boolean {% if %} Expressions (and, or, not, in, not in, is, parens)
// =============================================================================

Deno.test("DTL {% if %}: boolean and, or, not, in, not in, precedence, parentheses, filters", async () => {
  // and / or
  assertEquals(
    await renderStr("{% if a and b %}yes{% else %}no{% endif %}", {
      a: true,
      b: true,
    }),
    "yes",
  );
  assertEquals(
    await renderStr("{% if a and b %}yes{% else %}no{% endif %}", {
      a: true,
      b: false,
    }),
    "no",
  );
  assertEquals(
    await renderStr("{% if a or b %}yes{% else %}no{% endif %}", {
      a: false,
      b: true,
    }),
    "yes",
  );

  // Precedence: `and` binds tighter than `or` => true or (false and false) == true
  assertEquals(
    await renderStr("{% if a or b and c %}yes{% else %}no{% endif %}", {
      a: true,
      b: false,
      c: false,
    }),
    "yes",
  );

  // Parentheses override precedence => (true or false) and false == false
  assertEquals(
    await renderStr("{% if (a or b) and c %}yes{% else %}no{% endif %}", {
      a: true,
      b: false,
      c: false,
    }),
    "no",
  );

  // `not` with comparison and compound expressions
  assertEquals(
    await renderStr("{% if a and not b %}yes{% endif %}", {
      a: true,
      b: false,
    }),
    "yes",
  );
  assertEquals(
    await renderStr('{% if not status == "closed" %}open{% endif %}', {
      status: "active",
    }),
    "open",
  );

  // `in` and `not in` on arrays, strings, objects
  assertEquals(
    await renderStr('{% if "admin" in roles %}ok{% endif %}', {
      roles: ["user", "admin"],
    }),
    "ok",
  );
  assertEquals(
    await renderStr('{% if "banned" not in roles %}allowed{% endif %}', {
      roles: ["user", "admin"],
    }),
    "allowed",
  );
  assertEquals(
    await renderStr('{% if "alexi" in title %}match{% endif %}', {
      title: "Welcome to alexi v2",
    }),
    "match",
  );

  // `is None` / `is not None`
  assertEquals(
    await renderStr("{% if val is None %}nil{% endif %}", { val: null }),
    "nil",
  );
  assertEquals(
    await renderStr("{% if val is not None %}present{% endif %}", { val: 0 }),
    "present",
  );

  // Filter inside {% if %}
  assertEquals(
    await renderStr(
      "{% if items | length > 2 and user.active %}many{% endif %}",
      {
        items: [1, 2, 3],
        user: { active: true },
      },
    ),
    "many",
  );
});

// =============================================================================
// 4. Compiled AST Caching
// =============================================================================

Deno.test("AST cache: caches parsed templates across renders and respects invalidation & DEBUG", async () => {
  setTemplateDebug(false);
  clearAstCache();

  let loadCalls = 0;
  const sources: Record<string, string> = {
    "base.html": "BASE:[{% block body %}{% endblock %}]",
    "child.html":
      '{% extends "base.html" %}{% block body %}Hello {{ name }} {% include "part.html" %}{% endblock %}',
    "part.html": "(part:{{ n }})",
  };

  const spyLoader: TemplateLoader = {
    async load(name: string): Promise<string> {
      loadCalls++;
      const src = sources[name];
      if (!src) throw new Error(`Missing ${name}`);
      return await Promise.resolve(src);
    },
  };

  try {
    // First render loads child, base, and part (3 loads)
    const out1 = await render("child.html", { name: "Ada", n: 1 }, spyLoader);
    assertEquals(out1, "BASE:[Hello Ada (part:1)]");
    assertEquals(loadCalls, 3);

    // Second render hits AST cache for all 3 templates (0 additional loads!)
    const out2 = await render("child.html", { name: "Grace", n: 2 }, spyLoader);
    assertEquals(out2, "BASE:[Hello Grace (part:2)]");
    assertEquals(loadCalls, 3);

    // Clearing cache forces reload
    clearAstCache();
    await render("child.html", { name: "Linus", n: 3 }, spyLoader);
    assertEquals(loadCalls, 6);

    // When DEBUG=true, AST cache is bypassed for hot-reload
    setTemplateDebug(true);
    await render("child.html", { name: "Ken", n: 4 }, spyLoader);
    assertEquals(loadCalls, 9);
  } finally {
    setTemplateDebug(null);
    clearAstCache();
  }
});

Deno.test("AST cache: MemoryTemplateLoader.register() and invalidateTemplate() refresh cached templates", async () => {
  setTemplateDebug(false);
  clearTemplateCache();

  try {
    templateRegistry.register("cache/item.html", "v1:{{ x }}");
    const loader = new MemoryTemplateLoader();
    loader.register("local.html", "L1:{{ x }}");

    assertEquals(await render("local.html", { x: 1 }, loader), "L1:1");
    loader.register("local.html", "L2:{{ x }}");
    assertEquals(await render("local.html", { x: 1 }, loader), "L2:1");

    // Global templateRegistry invalidates globalChainLoader too
    const view1 = TemplateView.asView({ templateName: "cache/item.html" });
    const res1 = await view1(new Request("http://localhost/"), {});
    assertEquals(await res1.text(), "v1:");

    templateRegistry.register("cache/item.html", "v2:{{ x }}");
    invalidateTemplate("cache/item.html");
    const res2 = await view1(new Request("http://localhost/"), {});
    assertEquals(await res2.text(), "v2:");
  } finally {
    templateRegistry.clear();
    setTemplateDebug(null);
    clearTemplateCache();
  }
});

// =============================================================================
// 5. TEMPLATES.OPTIONS.contextProcessors
// =============================================================================

Deno.test("TEMPLATES.OPTIONS.contextProcessors: injects built-in and custom processors in TemplateView and templateView", async () => {
  clearContextProcessors();
  resetSettings();

  const loader = new MemoryTemplateLoader();
  loader.register(
    "cp/page.html",
    "url={{ request.url }}|user={{ user.email }}|static={{ STATIC_URL }}|media={{ MEDIA_URL }}|debug={{ debug }}|site={{ siteName }}|override={{ title }}|{% csrf_token %}",
  );

  const customProcessor = async (_req: Request) => {
    await Promise.resolve();
    return {
      siteName: "Alexi Docs",
      title: "Processor Default Title",
    };
  };

  configureSettings({
    DEBUG: true,
    STATIC_URL: "/assets/",
    MEDIA_URL: "/uploads/",
    TEMPLATES: [
      {
        APP_DIRS: true,
        OPTIONS: {
          contextProcessors: [
            requestContextProcessor,
            authContextProcessor,
            staticContextProcessor,
            mediaContextProcessor,
            debugContextProcessor,
            csrfContextProcessor,
            customProcessor,
          ],
        },
      },
    ],
  });

  try {
    class PageView extends TemplateView {
      override templateName = "cp/page.html";
      override templateLoader = loader;

      override async getContextData(
        request: Request,
        params: Record<string, string>,
      ) {
        return {
          ...(await super.getContextData(request, params)),
          title: "View Override Title",
        };
      }
    }

    const req = new Request("http://localhost/docs/", {
      headers: { Cookie: "csrftoken=tok_cp_999" },
    });
    setRequestContext(req, {
      user: { id: 1, email: "ada@alexi.dev", isAdmin: true },
    });

    const res = await PageView.asView()(req, {});
    assertEquals(res.status, 200);
    const html = await res.text();

    assertStringIncludes(html, "url=http://localhost/docs/");
    assertStringIncludes(html, "user=ada@alexi.dev");
    assertStringIncludes(html, "static=/assets/");
    assertStringIncludes(html, "media=/uploads/");
    assertStringIncludes(html, "debug=true");
    assertStringIncludes(html, "site=Alexi Docs");
    // View context wins over context processor key
    assertStringIncludes(html, "override=View Override Title");
    assertStringIncludes(
      html,
      '<input type="hidden" name="csrfmiddlewaretoken" value="tok_cp_999">',
    );

    // Also works in functional templateView()
    const fnHandler = templateView({
      templateName: "cp/page.html",
      loader,
      context: () => ({ title: "Fn Title" }),
    });
    const fnRes = await fnHandler(req, {});
    const fnHtml = await fnRes.text();
    assertStringIncludes(fnHtml, "site=Alexi Docs");
    assertStringIncludes(fnHtml, "override=Fn Title");
  } finally {
    resetSettings();
    clearContextProcessors();
  }
});

Deno.test("registerContextProcessor: programmatic registration works without settings", async () => {
  resetSettings();
  clearContextProcessors();

  const loader = new MemoryTemplateLoader();
  loader.register("cp/simple.html", "env={{ envName }}");

  registerContextProcessor(() => ({ envName: "staging" }));
  try {
    const view = TemplateView.asView({
      templateName: "cp/simple.html",
      templateLoader: loader,
    });
    const res = await view(new Request("http://localhost/"), {});
    assertEquals(await res.text(), "env=staging");
  } finally {
    clearContextProcessors();
  }
});

Deno.test("DTL {% url %}: throws on unknown route name", async () => {
  setUrlConf([]);
  try {
    await assertRejects(
      () => renderStr('{% url "nonexistent" %}'),
      Error,
    );
  } finally {
    setUrlConf(null);
  }
});

Deno.test("DTL filters: markSafe value stays unescaped with escape filter", async () => {
  const out = await renderStr("{{ html | escape }}", {
    html: markSafe("<em>ok</em>"),
  });
  assertEquals(out, "<em>ok</em>");

  // force_escape always escapes even SafeString
  const forced = await renderStr("{{ html | force_escape }}", {
    html: markSafe("<em>ok</em>"),
  });
  assertEquals(forced, "&lt;em&gt;ok&lt;/em&gt;");
});
