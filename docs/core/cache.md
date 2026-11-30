# Caching (`@alexi/core/cache`)

Alexi provides a Django-aligned caching framework (`django.core.cache`
equivalent) with support for the `CACHES` setting, pure-TypeScript backends
(including distributed edge caching on Deno Deploy via `Deno.Kv`), HTTP view &
middleware caching (`cachePage`, `CacheMiddleware`), and pluggable cache backing
for `@alexi/restframework` throttles.

It is 100% pure TypeScript with zero FFI/npm dependencies and zero top-level
`await`, working across Deno, Deno Deploy, and browser / Service Workers.

## Quick Start

Configure `CACHES` in `project/settings.ts` (mirrors Django's `CACHES` and
Alexi's `STORAGES`):

```ts
// project/settings.ts
import { DenoKVCache, MemoryCache } from "@alexi/core/cache";

export const CACHES = {
  default: new DenoKVCache({ keyPrefix: "myapp", timeout: 300 }),
  local: new MemoryCache({ maxEntries: 500, timeout: 60 }),
};
```

Django `{ BACKEND: ... }` descriptors are equally supported:

```ts
export const CACHES = {
  default: {
    BACKEND: new DenoKVCache({ keyPrefix: "myapp", timeout: 300 }),
  },
};
```

Use the default `cache` proxy or look up named aliases via `caches.get(alias)`:

```ts
import { cache, caches } from "@alexi/core/cache";

// Default cache ("default" alias)
await cache.set("user:42:profile", { name: "Ada" }, 60);
const profile = await cache.get<{ name: string }>("user:42:profile");

// Compute-on-miss
const stats = await cache.getOrSet(
  "dashboard:stats",
  async () => await computeExpensiveStats(),
  300,
);

// Named cache alias
const localCache = caches.get("local");
await localCache.set("feature_flags", { beta: true });
```

## Built-in Backends (`BaseCache`)

| Backend       | Storage                                     | Best For                                         |
| ------------- | ------------------------------------------- | ------------------------------------------------ |
| `MemoryCache` | In-process `Map` with O(1) LRU + lazy TTL   | Single-process dev, local caches, Service Worker |
| `DenoKVCache` | `Deno.openKv()` with native `expireIn` TTLs | Distributed edge caching on Deno / Deno Deploy   |
| `DummyCache`  | No-op (never stores anything)               | Local development & test suites                  |

### Common Backend Options (`CacheOptions`)

| Option        | Type                           | Default                   | Description                                                          |
| ------------- | ------------------------------ | ------------------------- | -------------------------------------------------------------------- |
| `timeout`     | `number \| null`               | `300`                     | Default TTL in seconds (`null` = cache forever, `0` = do not cache). |
| `keyPrefix`   | `string`                       | `""`                      | Prefix prepended to all keys for namespace isolation.                |
| `version`     | `number`                       | `1`                       | Key version embedded in keys (`makeKey()`).                          |
| `keyFunction` | `(key, prefix, ver) => string` | `${prefix}:${ver}:${key}` | Custom key construction function.                                    |

### `BaseCache` API Reference

- `get<T>(key, defaultValue?, version?)` — Returns cached value or
  `defaultValue ?? null`.
- `set(key, value, timeout?, version?)` — Stores `value` with TTL (`undefined`
  uses backend default, `null` caches forever, `<= 0` deletes).
- `add(key, value, timeout?, version?)` — Stores only if missing/expired (atomic
  on `DenoKVCache`); returns `boolean`.
- `delete(key, version?)` — Removes key; returns `true` if a live key was
  deleted.
- `getOrSet<T>(key, defaultValue, timeout?, version?)` — Returns cached value or
  computes/stores `defaultValue` (accepts a value or sync/async factory).
- `getMany<T>(keys, version?)` — Bulk lookup returning `Record<string, T>` of
  found entries (batched in chunks of 10 on `DenoKVCache`).
- `setMany(data, timeout?, version?)` — Bulk insert.
- `deleteMany(keys, version?)` — Bulk delete.
- `incr(key, delta?, version?)` / `decr(key, delta?, version?)` — Numeric
  counters preserving remaining TTL (optimistic atomic retry on `DenoKVCache`).
- `hasKey(key, version?)` — Checks whether a non-expired entry exists.
- `touch(key, timeout?, version?)` — Updates TTL without altering the stored
  value.
- `clear()` — Clears entries belonging to this backend's prefix.
- `close()` — Releases any backend resources (e.g. `Deno.Kv` opened by
  `DenoKVCache`).

## View & Middleware Caching

### Per-View Caching (`cachePage`)

Wrap any Alexi view (or CBV `.asView()`) with `cachePage(timeout, options?)`:

```ts
import { path } from "@alexi/core/urls";
import { cachePage } from "@alexi/core/cache";
import { ArticleListView } from "./views.ts";

export const urlpatterns = [
  path(
    "articles/",
    cachePage(60 * 15, { cache: "default", keyPrefix: "articles" })(
      ArticleListView.asView(),
    ),
    { name: "article-list" },
  ),
];
```

`cachePage` automatically:

- Caches only safe `GET` and `HEAD` requests returning HTTP `200`.
- Respects client `Cache-Control: no-cache`, `no-store`, `max-age=0`, and
  `Pragma: no-cache`.
- Never caches responses containing `Set-Cookie`, `Vary: *`, or
  `Cache-Control: private` / `no-store` / `no-cache` / `max-age=0`.
- Honors response `Vary` headers (e.g. `Vary: Accept-Language`) and optional
  `varyHeaders`.
- Caps TTL to response `s-maxage` / `max-age` when smaller than `timeout`, and
  patches `Cache-Control: max-age=<ttl>` when absent.

### `cacheControl` and `neverCache`

```ts
import { cacheControl, neverCache } from "@alexi/core/cache";

const publicFeed = cacheControl({
  public: true,
  maxAge: 120,
  staleWhileRevalidate: 30,
})(feedView);

const billingView = neverCache(accountBillingView);
```

### Site-Wide Middleware (`CacheMiddleware`)

```ts
// project/settings.ts
import { CacheMiddleware } from "@alexi/core/cache";

export const MIDDLEWARE = [
  CacheMiddleware.configure({
    timeout: 60,
    cache: "default",
    keyPrefix: "site",
  }),
];
```

## REST Framework Throttle Integration

`@alexi/restframework` throttle classes (`AnonRateThrottle`, `UserRateThrottle`,
`ScopedRateThrottle`) automatically use the configured `"default"` cache from
`CACHES` when present, so rate limits work seamlessly across Deno Deploy
isolates using `DenoKVCache`:

```ts
// project/settings.ts
import { DenoKVCache } from "@alexi/core/cache";

export const CACHES = {
  default: new DenoKVCache({ keyPrefix: "myapp" }),
  throttles: new DenoKVCache({ keyPrefix: "throttles" }),
};
```

You can also target a dedicated cache alias or backend per ViewSet, per throttle
subclass, or globally via `setThrottleCache()`:

```ts
import {
  AnonRateThrottle,
  ModelViewSet,
  UserRateThrottle,
} from "@alexi/restframework";

export class ArticleViewSet extends ModelViewSet {
  override model = ArticleModel;
  override serializerClass = ArticleSerializer;
  override throttleClasses = [AnonRateThrottle, UserRateThrottle];
  override throttleRates = { anon: "60/minute", user: "1000/hour" };
  override throttleCache = "throttles"; // CACHES alias or BaseCache instance
}
```

## Testing

Use `overrideSettings({ CACHES: ... })` from `@alexi/core/test` (or
`configureCaches()` + `resetCaches()`) to isolate cache state between tests:

```ts
import { DummyCache } from "@alexi/core/cache";
import { overrideSettings } from "@alexi/core/test";

await overrideSettings({ CACHES: { default: new DummyCache() } }, async () => {
  // Caching and cache-backed throttling are disabled inside this block
});
```
