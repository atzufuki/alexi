# @alexi/bundler

Frontend and Service Worker TypeScript bundler for Alexi, powered by `esbuild`
and `esbuild-deno-loader`.

## Usage

Add `BundlerConfig` to `INSTALLED_APPS` alongside `StaticfilesConfig`:

```ts
import { StaticfilesConfig } from "@alexi/core/staticfiles";
import { BundlerConfig } from "@alexi/bundler";

export const INSTALLED_APPS = [StaticfilesConfig, BundlerConfig];
```
