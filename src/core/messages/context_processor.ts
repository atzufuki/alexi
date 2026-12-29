/**
 * Built-in DTL context processor for Alexi flash messages.
 *
 * Mirrors `django.contrib.messages.context_processors.messages`:
 * injects `{ messages, DEFAULT_MESSAGE_LEVELS }` into every rendered template
 * context when listed in `TEMPLATES[0].OPTIONS.contextProcessors`.
 *
 * @module @alexi/core/messages/context_processor
 */

import { getMessages } from "./api.ts";
import { DEFAULT_LEVELS } from "./constants.ts";

/**
 * Adds `{ messages, DEFAULT_MESSAGE_LEVELS }` to the template context.
 *
 * Mirrors `django.contrib.messages.context_processors.messages`.
 *
 * @example Configure in project/settings.ts
 * ```ts
 * import { messagesContextProcessor } from "@alexi/core/messages";
 *
 * export const TEMPLATES = [
 *   {
 *     APP_DIRS: true,
 *     OPTIONS: {
 *       contextProcessors: [messagesContextProcessor],
 *     },
 *   },
 * ];
 * ```
 */
export function messagesContextProcessor(
  request: Request,
): Record<string, unknown> {
  return {
    messages: getMessages(request),
    DEFAULT_MESSAGE_LEVELS: DEFAULT_LEVELS,
  };
}
