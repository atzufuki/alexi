# Flash Messages (`@alexi/core/messages`)

Alexi provides a Django-aligned flash messages framework
(`django.contrib.messages` equivalent) for one-time Post-Redirect-Get (PRG)
notifications in SSR/MPA and HTMX applications.

## Quick Start

Enable `SessionMiddleware`, `MessageMiddleware`, and `messagesContextProcessor`
in `project/settings.ts`:

```ts
// project/settings.ts
import { SessionMiddleware, SessionsConfig } from "@alexi/core/sessions";
import {
  MessageMiddleware,
  MessagesConfig,
  messagesContextProcessor,
} from "@alexi/core/messages";

export const SECRET_KEY = Deno.env.get("SECRET_KEY") ?? "change-me-in-prod";

export const INSTALLED_APPS = [
  SessionsConfig,
  MessagesConfig,
];

export const MIDDLEWARE = [
  SessionMiddleware, // Must come before MessageMiddleware for Session/Fallback storage
  MessageMiddleware,
];

export const TEMPLATES = [
  {
    APP_DIRS: true,
    OPTIONS: {
      contextProcessors: [messagesContextProcessor],
    },
  },
];
```

## Adding Messages in Views

```ts
import { redirect } from "@alexi/core/http";
import { messages } from "@alexi/core/messages";

export async function createPostView(request: Request): Promise<Response> {
  // ... save post ...
  messages.success(request, "Post published successfully!");
  return redirect("/posts/");
}
```

Available helpers:

- `messages.debug(request, message, options?)` — level `10` (filtered out by
  default unless `MESSAGE_LEVEL <= 10`)
- `messages.info(request, message, options?)` — level `20`
- `messages.success(request, message, options?)` — level `25`
- `messages.warning(request, message, options?)` — level `30`
- `messages.error(request, message, options?)` — level `40`
- `addMessage(request, level, message, { extraTags?, failSilently? })`
- `getMessages(request)` — returns an iterable of `Message` objects (iterating
  marks messages as consumed)
- `getLevel(request)` / `setLevel(request, level)`

## Rendering Messages in DTL Templates

With `messagesContextProcessor` enabled, every template receives `messages` and
`DEFAULT_MESSAGE_LEVELS`:

```django
{% if messages %}
  <ul class="messages">
    {% for message in messages %}
      <li class="alert alert-{{ message.tags }}">
        {% if message.level == DEFAULT_MESSAGE_LEVELS.ERROR %}
          <strong>Error:</strong>
        {% endif %}
        {{ message }}
      </li>
    {% endfor %}
  </ul>
{% endif %}
```

Messages survive redirects (when not iterated during the POST request) and are
automatically cleared once iterated during rendering.

## Storage Backends

Configure via `MESSAGE_STORAGE` in settings or
`MessageMiddleware.configure({ storage })`:

| Storage           | Key (`MESSAGE_STORAGE`) | Behavior                                                                                                          |
| ----------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `FallbackStorage` | `"fallback"` (default)  | Stores messages in HMAC-SHA256 signed cookies first and spills overflow into `SessionStorage` in exact FIFO order |
| `CookieStorage`   | `"cookie"`              | Stores messages exclusively in HMAC-SHA256 signed cookies (up to `maxCookieSize = 2048` bytes)                    |
| `SessionStorage`  | `"session"`             | Stores messages in `request.session` under `_messages` (requires `SessionMiddleware`)                             |

## Settings Reference

| Setting           | Default        | Description                                                                        |
| ----------------- | -------------- | ---------------------------------------------------------------------------------- |
| `MESSAGE_STORAGE` | `"fallback"`   | `"fallback"`, `"cookie"`, `"session"`, or custom `BaseStorage` constructor/factory |
| `MESSAGE_LEVEL`   | `20` (`INFO`)  | Minimum numeric level recorded                                                     |
| `MESSAGE_TAGS`    | `DEFAULT_TAGS` | Custom `{ [level]: "css-tag" }` overrides                                          |
