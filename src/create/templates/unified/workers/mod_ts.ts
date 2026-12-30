/**
 * Worker worker.ts template generator (Service Worker entry point)
 *
 * @module @alexi/create/templates/unified/workers/mod_ts
 */

/**
 * Generate workers/<name>/worker.ts content
 */
export function generateWorkerModTs(name: string): string {
  return `/**
 * ${toPascalCase(name)} Worker Entry Point
 *
 * Service Worker entry point — bundled into static/${name}/worker.js.
 * Runs in the browser's Service Worker context, never on the Deno server.
 *
 * Analogous to Django's wsgi.py / asgi.py — a thin shell that calls
 * getWorkerApplication(settings) and wires it to the SW lifecycle events.
 *
 * @module ${name}/workers/${name}/worker
 */

import { getWorkerApplication } from "@alexi/core";
import * as settings from "./settings.ts";

interface ExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface FetchEvent extends ExtendableEvent {
  readonly request: Request;
  respondWith(response: Response | Promise<Response>): void;
}

interface ServiceWorkerClients {
  claim(): Promise<void>;
}

interface ServiceWorkerGlobalScope {
  readonly location: Location;
  readonly clients: ServiceWorkerClients;
  skipWaiting(): Promise<void>;
  addEventListener(
    type: "install" | "activate",
    listener: (event: ExtendableEvent) => void,
  ): void;
  addEventListener(
    type: "fetch",
    listener: (event: FetchEvent) => void,
  ): void;
}

declare const self: ServiceWorkerGlobalScope;

let appPromise: ReturnType<typeof getWorkerApplication> | null = null;

function getApp(): ReturnType<typeof getWorkerApplication> {
  appPromise ??= getWorkerApplication(settings);
  return appPromise;
}

self.addEventListener("install", (event: ExtendableEvent) => {
  event.waitUntil(
    (async () => {
      try {
        await getApp();
      } catch (error) {
        console.error("[SW] install failed:", error);
        throw error;
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event: ExtendableEvent) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event: FetchEvent) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.startsWith("/static/") ||
    url.pathname.startsWith("/uploads/") ||
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/admin/") ||
    url.pathname === "/hmr"
  ) {
    return;
  }
  event.respondWith(getApp().then((app) => app.handler(event.request)));
});
`;
}

/**
 * Convert kebab-case to PascalCase
 */
function toPascalCase(str: string): string {
  return str
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
}
