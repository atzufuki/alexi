# Views & Templates

Alexi provides both function-based views and Django-aligned class-based views
(CBVs), together with a Django Template Language (DTL) engine in
`@alexi/core/views` and HTTP response shortcuts in `@alexi/core/http`.

## Function-Based Views

A view function receives a standard Web `Request` and matched URL `params`, and
returns a `Response`:

```typescript
import {
  getObjectOr404,
  HttpResponse,
  JsonResponse,
  redirect,
  render,
} from "@alexi/core/http";
import { ArticleModel } from "./models.ts";

export async function healthCheck(
  _request: Request,
  _params: Record<string, string>,
): Promise<Response> {
  return new JsonResponse({
    status: "ok",
    timestamp: new Date().toISOString(),
  });
}

export async function articleDetail(
  request: Request,
  params: Record<string, string>,
): Promise<Response> {
  // Automatically throws Http404 if not found
  const article = await getObjectOr404(ArticleModel, {
    id: Number(params.id),
  });

  return await render(request, "blog/article_detail.html", {
    article: {
      id: article.id.get(),
      title: article.title.get(),
      body: article.body.get(),
    },
  });
}
```

### HTTP Response & Shortcut Helpers (`@alexi/core/http`)

| Helper                                    | Description                                                      |
| ----------------------------------------- | ---------------------------------------------------------------- |
| `render(request, template, ctx)`          | Renders a DTL template with `TEMPLATES` context processors       |
| `redirect(to, options?)`                  | Returns a 302 (or 301 permanent) redirect `Response`             |
| `getObjectOr404(source, filter?)`         | Returns a single ORM instance or throws `Http404`                |
| `getListOr404(source, filter?)`           | Returns a non-empty array of ORM instances or throws `Http404`   |
| `HttpResponse` / `JsonResponse`           | Thin `Response` subclasses with HTML / JSON content-type headers |
| `EventStreamResponse` / `sseResponse`     | Server-Sent Events streaming responses                           |
| `getRequestContext` / `setRequestContext` | Unified per-request `WeakMap` context side-channel               |

---

## Class-Based Views (`@alexi/core/views`)

`@alexi/core/views` provides Django's class-based view hierarchy — mount any CBV
in `urls.ts` using **`.asView()`**:

| Class           | Purpose                                                      |
| --------------- | ------------------------------------------------------------ |
| `View`          | Base HTTP method dispatcher (`get`, `post`, `put`, `delete`) |
| `TemplateView`  | Renders a template with `getContextData()`                   |
| `RedirectView`  | Redirects to a static or dynamically computed URL            |
| `ListView`      | Lists ORM model instances with optional pagination           |
| `DetailView`    | Displays a single ORM model instance (raises `Http404`)      |
| `FormView`      | Displays and validates an `@alexi/core/forms` `Form`         |
| `CreateView`    | Creates a model instance via a `ModelForm`                   |
| `UpdateView`    | Updates an existing model instance via a `ModelForm`         |
| `DeleteView`    | Confirms and deletes a model instance                        |
| `WebSocketView` | Handles WebSocket upgrades (`Deno.upgradeWebSocket`)         |

### CBV Example

```typescript
// src/blog/views.ts
import {
  CreateView,
  DetailView,
  ListView,
  TemplateView,
} from "@alexi/core/views";
import { ArticleModel } from "./models.ts";
import { ArticleForm } from "./forms.ts";

export class HomeView extends TemplateView {
  override templateName = "blog/home.html";

  override async getContextData(
    request: Request,
    params: Record<string, string>,
  ) {
    const context = await super.getContextData(request, params);
    return { ...context, greeting: "Welcome to Alexi" };
  }
}

export class ArticleListView extends ListView {
  override model = ArticleModel;
  override templateName = "blog/article_list.html";
  override contextObjectName = "articles";
  override paginateBy = 20;
}

export class ArticleDetailView extends DetailView {
  override model = ArticleModel;
  override templateName = "blog/article_detail.html";
  override contextObjectName = "article";
}

export class ArticleCreateView extends CreateView {
  override model = ArticleModel;
  override formClass = ArticleForm;
  override templateName = "blog/article_form.html";
  override successUrl = "/articles/";
}
```

```typescript
// src/blog/urls.ts
import { path } from "@alexi/core/urls";
import {
  ArticleCreateView,
  ArticleDetailView,
  ArticleListView,
  HomeView,
} from "./views.ts";

export const urlpatterns = [
  path("", HomeView.asView(), { name: "home" }),
  path("articles/", ArticleListView.asView(), { name: "article-list" }),
  path("articles/new/", ArticleCreateView.asView(), { name: "article-create" }),
  path("articles/<int:pk>/", ArticleDetailView.asView(), {
    name: "article-detail",
  }),
];
```

---

## `templateView` Helper

For lightweight template-backed views without creating a class, use
`templateView()` from `@alexi/core/views`:

```typescript
import { templateView } from "@alexi/core/views";
import { NoteModel } from "./models.ts";

export const noteListView = templateView({
  templateName: "notes/note_list.html",
  context: async (_request, _params) => {
    const notes = await NoteModel.objects.all().fetch();
    return {
      notes: notes.array().map((n) => ({
        id: n.id.get(),
        title: n.title.get(),
      })),
    };
  },
});
```

---

## Django Template Language (DTL) Engine

### Template Syntax

| Syntax                                                       | Description                                  |
| ------------------------------------------------------------ | -------------------------------------------- |
| `{{ variable }}`                                             | Auto-escaped variable output                 |
| `{{ user.profile.name }}`                                    | Nested dot-notation access                   |
| `{{ title \| upper \| truncatechars:40 }}`                   | Built-in & custom filters (`registerFilter`) |
| `{% extends "base.html" %}`                                  | Template inheritance                         |
| `{% block name %}...{% endblock %}`                          | Define / override named blocks               |
| `{% for item in items %}...{% empty %}...{% endfor %}`       | Iteration with empty fallback                |
| `{% if cond %}...{% elif cond %}...{% else %}...{% endif %}` | Conditionals                                 |
| `{% include "partial.html" %}`                               | Include a sub-template                       |
| `{% with total=items.length %}...{% endwith %}`              | Scoped local variables                       |
| `{% csrf_token %}`                                           | Hidden `<input>` with per-request CSRF token |
| `{% url 'article-detail' id=article.id %}`                   | Reverse URL resolution                       |
| `{% static 'blog/css/app.css' %}`                            | Static asset URL resolution                  |
| `{% autoescape off %}...{% endautoescape %}`                 | Explicit block auto-escaping control         |
| `{# comment #}`                                              | Template comment (omitted from output)       |

### HTML Auto-Escaping (Security Default)

Every `{{ variable }}` expression is **HTML-escaped by default** to prevent XSS
vulnerabilities. Only bypass escaping for content you explicitly trust or have
already sanitized:

```typescript
import { markSafe } from "@alexi/core/views";

// Mark trusted HTML in a view
const renderedMarkdown = markSafe("<p>Sanitized HTML</p>");
```

```html
<!-- Or use the | safe filter in a template -->
{{ rendered_markdown | safe }}
```

### Configuring `TEMPLATES` & Context Processors

Configure template discovery and context processors in `project/settings.ts`:

```typescript
// project/settings.ts
import type { TemplatesConfig } from "@alexi/core/apps";
import {
  authContextProcessor,
  csrfContextProcessor,
  mediaContextProcessor,
  requestContextProcessor,
  staticContextProcessor,
} from "@alexi/core/views";
import { messagesContextProcessor } from "@alexi/core/messages";

export const TEMPLATES: TemplatesConfig[] = [
  {
    APP_DIRS: true, // auto-discovers <appPath>/templates/ for every app in INSTALLED_APPS
    DIRS: ["./templates"], // optional project-level template directories
    OPTIONS: {
      contextProcessors: [
        requestContextProcessor,
        authContextProcessor,
        csrfContextProcessor,
        staticContextProcessor,
        mediaContextProcessor,
        messagesContextProcessor,
      ],
    },
  },
];
```

Each installed app declares its root via `appPath` in `AppConfig` (from
`@alexi/core/apps`). When `APP_DIRS: true`, Alexi automatically discovers
`<appPath>/templates/`:

```typescript
// src/notes/mod.ts
import type { AppConfig } from "@alexi/core/apps";

export const NotesConfig: AppConfig = {
  name: "notes",
  verboseName: "Notes",
  appPath: new URL("./", import.meta.url).href,
};
```

Always namespace templates inside `src/<app>/templates/<app>/...` (for example
`src/notes/templates/notes/note_list.html`, referenced as
`"notes/note_list.html"`) so apps never collide.

### Template Loaders & Manual Registration (Tests / Service Workers)

Alexi uses a `ChainTemplateLoader` combining `MemoryTemplateLoader`
(`templateRegistry`) and `FilesystemTemplateLoader` so templates work seamlessly
both on the server and inside offline-first Service Workers (where
`@alexi/bundler` embeds templates into `templateRegistry`):

```typescript
import {
  ChainTemplateLoader,
  FilesystemTemplateLoader,
  MemoryTemplateLoader,
  registerFilter,
  templateRegistry,
} from "@alexi/core/views";

// Register a template directly (useful in unit tests)
templateRegistry.register("notes/note_list.html", "<h1>{{ title }}</h1>");

// Register a custom template filter
registerFilter("exclaim", (value) => `${String(value)}!`);

// Custom loader chain
const fsLoader = new FilesystemTemplateLoader(["./src/notes/templates"]);
const loader = new ChainTemplateLoader([templateRegistry, fsLoader]);
```

---

## Full Server-Rendered Example

```html
<!-- src/notes/templates/notes/base.html -->
<!DOCTYPE html>
<html>
  <head>
    <title>{% block title %}Notes{% endblock %}</title>
  </head>
  <body>
    <main>{% block content %}{% endblock %}</main>
  </body>
</html>
```

```html
<!-- src/notes/templates/notes/note_list.html -->
{% extends "notes/base.html" %}
{% block title %}My Notes{% endblock %}
{% block content %}
<h1>Notes</h1>
<form method="post" action="{% url 'note-create' %}">
  {% csrf_token %}
  <input type="text" name="title" required />
  <button type="submit">Add Note</button>
</form>
<ul>
  {% for note in notes %}
  <li>{{ note.title }}</li>
  {% empty %}
  <li>No notes yet.</li>
  {% endfor %}
</ul>
{% endblock %}
```

---

## REST API Views (`@alexi/restframework`)

For JSON REST APIs, use `APIView`, `GenericAPIView`, `ModelViewSet`, or
`ReadOnlyModelViewSet` from `@alexi/restframework`:

```typescript
import { ModelViewSet } from "@alexi/restframework";
import { ArticleModel } from "./models.ts";
import { ArticleSerializer } from "./serializers.ts";

export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;
}
```

See [Views & ViewSets](./restframework/viewsets.md) for full details.

## Best Practices

1. **Keep views thin** — Put domain logic on models or service modules; keep
   views focused on HTTP handling.
2. **Always include `{% csrf_token %}` in POST forms** — Paired with
   `CsrfViewMiddleware` in `MIDDLEWARE`.
3. **Never disable auto-escaping globally** — Use `markSafe()` or `| safe` only
   for trusted/sanitized HTML.
4. **Use `getObjectOr404()` / CBVs** — Avoid boilerplate `try`/`catch` for
   missing database rows.
5. **Namespace templates by app** — Put files in
   `src/<app>/templates/<app>/...`.
