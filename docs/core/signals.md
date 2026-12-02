# Signals & Exceptions (`@alexi/core/signals` & `@alexi/core/exceptions`)

Alexi provides a Django-aligned signal dispatcher (`@alexi/core/signals`,
mirroring `django.dispatch` and `django.db.models.signals`) alongside a standard
HTTP and validation exception hierarchy (`@alexi/core/exceptions`) and ORM
lookup shortcuts (`getObjectOr404()` / `getListOr404()` from
`@alexi/core/http`).

## Signals (`@alexi/core/signals`)

Signals allow decoupled components to react when framework or domain events
occur. Receivers may be synchronous or `async` and are executed in registration
order when `await signal.send(sender, payload)` is invoked.

### Built-in Framework Signals

| Signal            | Payload Type           | Payload Fields                                  | When Emitted                                                    |
| ----------------- | ---------------------- | ----------------------------------------------- | --------------------------------------------------------------- |
| `preSave`         | `ModelSavePayload`     | `{ instance, created?, updateFields?, using? }` | Before `Model.save()` / `Manager.create()` validates and writes |
| `postSave`        | `ModelSavePayload`     | `{ instance, created?, updateFields?, using? }` | After `Model.save()` / `Manager.create()` persists successfully |
| `preDelete`       | `ModelDeletePayload`   | `{ instance, using? }`                          | Before `Model.delete()` / `QuerySet.delete()` removes rows      |
| `postDelete`      | `ModelDeletePayload`   | `{ instance, using? }`                          | After `Model.delete()` / `QuerySet.delete()` completes          |
| `requestStarted`  | `RequestSignalPayload` | `{ request }`                                   | Standard request-start signal (`Signal<RequestSignalPayload>`)  |
| `requestFinished` | `RequestSignalPayload` | `{ request }`                                   | Standard request-finish signal (`Signal<RequestSignalPayload>`) |

For model signals, `sender` is the `Model` constructor class (for example
`ArticleModel`), so you can listen to a single model by passing
`{ sender: ArticleModel }` or omit `sender` to receive events from all models.

> **Tip:** Because `preSave` fires before `Model.save()` writes to the database,
> a `preSave` receiver can normalize or compute derived field values (such as a
> `slug`) directly on `payload.instance`.

### Connecting & Disconnecting Receivers

Use `signal.connect(receiver, options?)` and
`signal.disconnect(receiver?, options?)`:

```ts
import { postSave, preSave } from "@alexi/core/signals";
import type { ModelSavePayload } from "@alexi/core/signals";
import { ArticleModel } from "./models.ts";

function populateSlug(_sender: unknown, payload: ModelSavePayload): void {
  const article = payload.instance as ArticleModel;
  if (!article.slug.get() && article.title.get()) {
    const slug = article.title.get()!
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "");
    article.slug.set(slug);
  }
}

// Connect for ArticleModel only, using dispatchUid to prevent duplicate registration
preSave.connect(populateSlug, {
  sender: ArticleModel,
  dispatchUid: "blog.populate_article_slug",
});

// Disconnect by receiver reference or by dispatchUid
preSave.disconnect(undefined, {
  sender: ArticleModel,
  dispatchUid: "blog.populate_article_slug",
});
```

Other `Signal<TPayload>` methods:

- `signal.hasListeners(sender?)` — returns `true` if any receiver matches
  `sender` (or any receiver exists when `sender` is omitted).
- `await signal.send(sender, payload)` — invokes every matching receiver in
  order and returns `Array<[SignalReceiver<TPayload>, unknown]>`.
- `signal.clear()` — removes all connected receivers (useful for test teardown).

### Registering Receivers in `AppConfig.ready()`

Following Django's recommended pattern, connect signal receivers inside your
app's `AppConfig.ready()` hook rather than at module top-level. Because Alexi's
`AppRegistry` uses two-phase startup, all `INSTALLED_APPS` are registered before
any `ready()` hook runs, and each `ready()` hook executes once.

```ts
// src/blog/signals.ts
import { postDelete, postSave } from "@alexi/core/signals";
import type { ModelDeletePayload, ModelSavePayload } from "@alexi/core/signals";
import { cache } from "@alexi/core/cache";
import { ArticleModel } from "./models.ts";

async function invalidateArticleCache(
  _sender: unknown,
  _payload: ModelSavePayload | ModelDeletePayload,
): Promise<void> {
  await cache.delete("blog:recent_articles");
}

export function registerBlogSignals(): void {
  postSave.connect(invalidateArticleCache, {
    sender: ArticleModel,
    dispatchUid: "blog.invalidate_cache_on_save",
  });
  postDelete.connect(invalidateArticleCache, {
    sender: ArticleModel,
    dispatchUid: "blog.invalidate_cache_on_delete",
  });
}
```

```ts
// src/blog/mod.ts
import type { AppConfig } from "@alexi/core/apps";
import { registerBlogSignals } from "./signals.ts";

export const BlogConfig: AppConfig = {
  name: "blog",
  verboseName: "Blog",
  appPath: new URL("./", import.meta.url).href,
  ready() {
    registerBlogSignals();
  },
};
```

Always supply a unique `dispatchUid` when connecting receivers in `ready()` so
repeated test setups or hot reloads never register duplicate listeners.

### Defining Custom Signals

Instantiate `new Signal<TPayload>()` to emit domain-specific events:

```ts
import { Signal } from "@alexi/core/signals";

export interface OrderPaidPayload extends Record<string, unknown> {
  orderId: number;
  totalCents: number;
}

export const orderPaid = new Signal<OrderPaidPayload>();

orderPaid.connect(async (_sender, { orderId, totalCents }) => {
  console.log(`Order #${orderId} paid: ${totalCents} cents`);
});

await orderPaid.send(null, { orderId: 101, totalCents: 4900 });
```

### Transactions: Combining `postSave` with `atomic()` & `onCommit()`

Model signals (`postSave`, `postDelete`) fire immediately inside `save()` or
`delete()`. If that write happens inside an `atomic()` transaction that later
rolls back, external side effects triggered directly in a signal receiver (such
as sending an email, firing a webhook, or enqueuing a background job) would run
for data that was never committed!

Wrap external side effects in `onCommit()` from `@alexi/core/db`:

```ts
import { atomic, onCommit } from "@alexi/core/db";
import { postSave } from "@alexi/core/signals";
import { sendMail } from "@alexi/core/mail";
import { UserModel } from "./models.ts";

postSave.connect(
  (_sender, { instance, created, using }) => {
    if (!created) return;
    const user = instance as UserModel;
    const email = user.email.get();
    if (!email) return;

    // Runs ONLY after the enclosing atomic() transaction commits.
    // If the transaction rolls back, this callback is discarded.
    // If called outside atomic(), it runs immediately.
    onCommit(
      async () => {
        await sendMail(
          "Welcome!",
          `Hi ${user.username.get()}, your account is ready.`,
          null,
          [email],
        );
      },
      using ? { using } : undefined,
    );
  },
  {
    sender: UserModel,
    dispatchUid: "accounts.send_welcome_email",
  },
);

// Inside a view or service:
await atomic(async () => {
  const user = await UserModel.objects.create({
    username: "ada",
    email: "ada@example.com",
  });
  await createDefaultWorkspace(user); // If this throws, the welcome email is NOT sent!
});
```

How `atomic()` + `onCommit()` behave with nested savepoints:

- If a nested `atomic()` savepoint succeeds, its `onCommit()` callbacks are
  merged into the parent transaction and run only when the outermost transaction
  commits.
- If a nested `atomic()` savepoint rolls back, its inner `onCommit()` callbacks
  are discarded while the outer transaction's callbacks remain intact.
- If `onCommit()` is called when no transaction is active, the callback executes
  immediately (mirroring Django's `transaction.on_commit()`).

## Core Exceptions (`@alexi/core/exceptions`)

Alexi provides a Django-aligned exception hierarchy in `@alexi/core/exceptions`.
When thrown from a view or middleware, `Application` automatically maps HTTP
exceptions to the appropriate status code and negotiates HTML vs. JSON responses
based on the request's `Accept` header.

| Exception              | HTTP Status | Base Class            | Purpose                                                                                   |
| ---------------------- | ----------- | --------------------- | ----------------------------------------------------------------------------------------- |
| `Http404`              | `404`       | `Error`               | Resource not found; delegates to `handler404` (also re-exported from `@alexi/core/views`) |
| `PermissionDenied`     | `403`       | `Error`               | Authenticated/anonymous user lacks permission; renders HTTP 403 Forbidden                 |
| `BadRequest`           | `400`       | `Error`               | Invalid or malformed client request; renders HTTP 400 Bad Request                         |
| `SuspiciousOperation`  | `400`       | `Error`               | Security-suspicious action (path traversal, tampered token); renders HTTP 400             |
| `DisallowedHost`       | `400`       | `SuspiciousOperation` | Request `Host` header not in `ALLOWED_HOSTS`; renders HTTP 400                            |
| `ValidationError`      | —           | `Error`               | Model, field, or form validation failure (`errorDict` and `messages` properties)          |
| `ImproperlyConfigured` | —           | `Error`               | Missing or invalid framework/app/view configuration                                       |
| `MiddlewareNotUsed`    | —           | `Error`               | Thrown in a middleware constructor during startup to skip registering it                  |

> **Note:** In production (`DEBUG = false`), `Application` hides internal error
> messages on `400` and `403` responses to avoid leaking implementation details;
> when `DEBUG = true`, the exception message is included to aid debugging.

### Raising Exceptions in Views & Middleware

```ts
import {
  BadRequest,
  Http404,
  MiddlewareNotUsed,
  PermissionDenied,
  ValidationError,
} from "@alexi/core/exceptions";
import { BaseMiddleware } from "@alexi/core/middleware";
import type { NextFunction } from "@alexi/core/middleware";
import settings from "@alexi/core/conf";

// In a view:
export async function editArticleView(
  request: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number(params.id);
  if (!Number.isInteger(id)) {
    throw new BadRequest("Article ID must be an integer.");
  }

  const article = await ArticleModel.objects.filter({ id }).first();
  if (!article) {
    throw new Http404(`Article ${id} not found.`);
  }

  if (!canEdit(request, article)) {
    throw new PermissionDenied(
      "You do not have permission to edit this article.",
    );
  }

  return Response.json(article.toJSON());
}

// Skipping optional middleware at startup:
export class DebugToolbarMiddleware extends BaseMiddleware {
  constructor(getResponse: NextFunction) {
    super(getResponse);
    if (!settings.DEBUG) {
      throw new MiddlewareNotUsed(
        "Debug toolbar is disabled when DEBUG=false.",
      );
    }
  }
}
```

### `ValidationError` Structure

`ValidationError` accepts a single message string, an array of strings, or a
field-keyed error map:

```ts
import { ValidationError } from "@alexi/core/exceptions";

// Non-field error (stored under "__all__")
const err1 = new ValidationError("Start date must precede end date.");
// err1.errorDict -> { __all__: ["Start date must precede end date."] }
// err1.messages  -> ["Start date must precede end date."]

// Field-specific errors
const err2 = new ValidationError({
  email: "Already registered.",
  password: ["Too short.", "Must include a digit."],
});
// err2.errorDict -> { email: ["Already registered."], password: ["Too short.", "Must include a digit."] }
// err2.messages  -> ["Already registered.", "Too short.", "Must include a digit."]
```

## ORM Lookup Shortcuts (`getObjectOr404` & `getListOr404`)

Exported from `@alexi/core/http` (mirroring `django.shortcuts`), these helpers
query a `Model` class, `Manager`, or `QuerySet` and automatically throw
`Http404` when no matching records exist:

```ts
import { getListOr404, getObjectOr404 } from "@alexi/core/http";
import { ArticleModel } from "./models.ts";

// Fetch a single article by PK or slug — throws Http404 if missing,
// or MultipleObjectsReturned if more than one row matches:
export async function articleDetailView(
  _request: Request,
  params: Record<string, string>,
): Promise<Response> {
  const article = await getObjectOr404(ArticleModel, {
    slug: params.slug,
    published: true,
  });
  return Response.json(article.toJSON());
}

// Also accepts a pre-filtered QuerySet or Manager:
export async function authorArticlesView(
  _request: Request,
  params: Record<string, string>,
): Promise<Response> {
  const published = ArticleModel.objects.filter({ published: true });
  const articles = await getListOr404(published, {
    authorId: Number(params.authorId),
  });
  return Response.json(articles.map((a) => a.toJSON()));
}
```

- `getObjectOr404(source, conditions?)` fetches at most 2 rows so it detects
  both missing objects (`Http404`) and ambiguous queries
  (`MultipleObjectsReturned`) without loading the entire table.
- `getListOr404(source, conditions?)` returns a non-empty `T[]` or throws
  `Http404` when the query matches zero records.

## Related Guides

- [ORM Models & Transactions](../db/models.md)
- [Forms & Validation](./forms.md)
- [Middleware (`processException`)](../middleware/middleware.md)
- [Email (`@alexi/core/mail`)](./mail.md)
