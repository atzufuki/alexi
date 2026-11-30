# @alexi/create

Django-style project scaffolding CLI for Alexi.

## Usage

```bash
# Default minimal Django-style project (@alexi/core only)
deno run -A jsr:@alexi/create my-project

# REST API starter (@alexi/core + @alexi/restframework)
deno run -A jsr:@alexi/create my-api --template api

# Full-stack Posts showcase (SSR + DRF + Service Worker + WebUI + Capacitor)
deno run -A jsr:@alexi/create my-blog --template posts
```

By default, `@alexi/create` scaffolds a minimal project skeleton (just like
`django-admin startproject`) with `/admin/` mounted and a built-in welcome page
at `/` when `DEBUG = true`. Add apps anytime with:

```bash
deno run -A manage.ts startapp myapp
```

## Documentation

See [Project Scaffolding](../../docs/create/scaffolding.md) for details.
