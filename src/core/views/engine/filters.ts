/**
 * Alexi Template Engine - Built-in DTL Filters & Filter Registry
 *
 * Implements Django Template Language (DTL) built-in filters and provides
 * quote-aware filter chain parsing (properly handling whitespace around
 * `|` pipes and `:` arguments, e.g. `{{ value | default : "a | b" | upper }}`).
 *
 * No Deno-specific APIs — compatible with Service Workers and browsers.
 *
 * @module @alexi/core/views/engine/filters
 */

import { escapeHtml, isSafeString, markSafe, SafeString } from "./safety.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * A parsed filter invocation in a variable or expression chain.
 */
export interface ParsedFilterCall {
  /** Filter name (e.g. `"upper"`, `"default"`, `"truncatechars"`). */
  name: string;
  /** Optional raw argument expression (literal or context variable path). */
  arg?: string;
}

/**
 * Context passed to filter functions.
 */
export interface FilterExecutionContext {
  /** Whether autoescaping is currently active in the rendering block. */
  autoescape: boolean;
}

/**
 * Signature for a DTL template filter function.
 */
export type TemplateFilterFn = (
  value: unknown,
  arg: unknown,
  options: FilterExecutionContext,
) => unknown;

// =============================================================================
// Quote-aware filter chain parsing
// =============================================================================

/**
 * Split a variable/filter expression into its base expression and filter calls,
 * respecting quoted strings and arbitrary whitespace around `|` and `:`.
 *
 * Examples:
 * - `"value | escape"` -> `{ expression: "value", filters: [{ name: "escape" }] }`
 * - `'name | default:"a | b" | upper'` -> `{ expression: "name", filters: [{ name: "default", arg: '"a | b"' }, { name: "upper" }] }`
 * - `'text | truncatechars : 20'` -> `{ expression: "text", filters: [{ name: "truncatechars", arg: "20" }] }`
 */
export function splitFilterExpression(rawExpr: string): {
  expression: string;
  filters: ParsedFilterCall[];
} {
  const segments = splitOutsideQuotes(rawExpr, "|");
  const expression = (segments[0] ?? rawExpr).trim();
  const filters: ParsedFilterCall[] = [];

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i].trim();
    if (!seg) continue;

    const colonIdx = indexOfOutsideQuotes(seg, ":");
    if (colonIdx === -1) {
      filters.push({ name: seg });
    } else {
      const name = seg.slice(0, colonIdx).trim();
      const arg = seg.slice(colonIdx + 1).trim();
      filters.push(arg.length > 0 ? { name, arg } : { name });
    }
  }

  return { expression, filters };
}

/**
 * Split a string by a single-character delimiter, ignoring delimiters inside
 * single- or double-quoted strings (with backslash escape handling).
 */
export function splitOutsideQuotes(input: string, delimiter: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote: string | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote !== null) {
      current += ch;
      if (ch === "\\" && i + 1 < input.length) {
        current += input[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === delimiter) {
      result.push(current);
      current = "";
    } else {
      current += ch;
    }
  }

  result.push(current);
  return result;
}

function indexOfOutsideQuotes(input: string, target: string): number {
  let quote: string | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < input.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === target) {
      return i;
    }
  }
  return -1;
}

// =============================================================================
// Helpers
// =============================================================================

function toStr(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

function isFalsy(value: unknown): boolean {
  if (
    value === false ||
    value === null ||
    value === undefined ||
    value === 0 ||
    value === ""
  ) {
    return true;
  }
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object" && !isSafeString(value)) {
    if (value instanceof Date) return false;
    if (value instanceof Map || value instanceof Set) return value.size === 0;
    return Object.keys(value as object).length === 0;
  }
  return false;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === "string" || typeof value === "number") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const LONG_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const LONG_DAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/**
 * Format a `Date` using Django-style date/time format tokens (UTC for ISO
 * consistency unless local is preferred — uses UTC when constructed from ISO
 * date-only strings or standard local getters? Uses UTC getters for
 * deterministic cross-timezone output when formatting dates, matching
 * ISO-8601 `YYYY-MM-DD` dates cleanly).
 */
function formatDjangoDate(date: Date, format: string): string {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth(); // 0-11
  const day = date.getUTCDate(); // 1-31
  const dow = date.getUTCDay(); // 0-6
  const hours24 = date.getUTCHours();
  const hours12 = hours24 % 12 || 12;
  const minutes = date.getUTCMinutes();
  const seconds = date.getUTCSeconds();

  const pad2 = (n: number) => String(n).padStart(2, "0");

  let out = "";
  for (let i = 0; i < format.length; i++) {
    const ch = format[i];
    if (ch === "\\" && i + 1 < format.length) {
      out += format[++i];
      continue;
    }
    switch (ch) {
      case "Y":
        out += String(year).padStart(4, "0");
        break;
      case "y":
        out += String(year).slice(-2);
        break;
      case "m":
        out += pad2(month + 1);
        break;
      case "n":
        out += String(month + 1);
        break;
      case "d":
        out += pad2(day);
        break;
      case "j":
        out += String(day);
        break;
      case "M":
      case "N":
        out += SHORT_MONTHS[month];
        break;
      case "b":
        out += SHORT_MONTHS[month].toLowerCase();
        break;
      case "F":
        out += LONG_MONTHS[month];
        break;
      case "D":
        out += SHORT_DAYS[dow];
        break;
      case "l":
        out += LONG_DAYS[dow];
        break;
      case "H":
        out += pad2(hours24);
        break;
      case "G":
        out += String(hours24);
        break;
      case "h":
        out += pad2(hours12);
        break;
      case "g":
        out += String(hours12);
        break;
      case "i":
        out += pad2(minutes);
        break;
      case "s":
        out += pad2(seconds);
        break;
      case "A":
        out += hours24 < 12 ? "AM" : "PM";
        break;
      case "a":
        out += hours24 < 12 ? "a.m." : "p.m.";
        break;
      case "c":
        out += date.toISOString();
        break;
      case "r":
        out += date.toUTCString();
        break;
      default:
        out += ch;
    }
  }
  return out;
}

/**
 * Apply Python/Django slice notation (`":2"`, `"1:3"`, `"-2:"`, `"1:"`, `"::2"`)
 * to an array or string.
 */
function applySlice<T>(seq: T[] | string, spec: string): T[] | string {
  const parts = spec.split(":").map((p) => p.trim());
  const len = seq.length;

  const parseBound = (raw: string | undefined, fallback: number): number => {
    if (!raw) return fallback;
    const n = parseInt(raw, 10);
    if (Number.isNaN(n)) return fallback;
    return n < 0 ? Math.max(0, len + n) : Math.min(len, n);
  };

  if (parts.length === 1) {
    const idx = parseInt(parts[0], 10);
    if (Number.isNaN(idx)) return seq;
    const norm = idx < 0 ? len + idx : idx;
    if (typeof seq === "string") return seq[norm] ?? "";
    return norm >= 0 && norm < len ? [seq[norm]] : [];
  }

  const start = parseBound(parts[0], 0);
  const end = parseBound(parts[1], len);
  const step = parts[2] ? parseInt(parts[2], 10) : 1;

  if (step === 1 || Number.isNaN(step) || step <= 0) {
    return seq.slice(start, end);
  }

  if (typeof seq === "string") {
    let out = "";
    for (let i = start; i < end; i += step) {
      out += seq[i];
    }
    return out;
  }

  const out: T[] = [];
  for (let i = start; i < end; i += step) {
    out.push(seq[i]);
  }
  return out;
}

function getKeyPath(obj: unknown, keyPath: string): unknown {
  let cur: unknown = obj;
  for (const part of keyPath.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

// =============================================================================
// Built-in DTL Filters
// =============================================================================

export const builtinFilters: Record<string, TemplateFilterFn> = {
  // ---------------------------------------------------------------------------
  // Escaping & Safety
  // ---------------------------------------------------------------------------

  safe(value) {
    if (value === null || value === undefined) return markSafe("");
    if (isSafeString(value)) return value;
    return markSafe(String(value));
  },

  escape(value) {
    if (value === null || value === undefined) return markSafe("");
    if (isSafeString(value)) return value;
    return markSafe(escapeHtml(String(value)));
  },

  force_escape(value) {
    if (value === null || value === undefined) return markSafe("");
    return markSafe(escapeHtml(String(value)));
  },

  striptags(value) {
    return toStr(value).replace(/<[^>]*?>/g, "");
  },

  urlencode(value) {
    return encodeURIComponent(toStr(value));
  },

  linebreaks(value, _arg, { autoescape }) {
    const raw = toStr(value).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const safe = isSafeString(value);
    const paragraphs = raw.split(/\n{2,}/);
    const rendered = paragraphs.map((p) => {
      const content = autoescape && !safe ? escapeHtml(p) : p;
      return `<p>${content.replace(/\n/g, "<br>")}</p>`;
    });
    return markSafe(rendered.join("\n\n"));
  },

  linebreaksbr(value, _arg, { autoescape }) {
    const raw = toStr(value).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const safe = isSafeString(value);
    const content = autoescape && !safe ? escapeHtml(raw) : raw;
    return markSafe(content.replace(/\n/g, "<br>"));
  },

  // ---------------------------------------------------------------------------
  // String Formatting
  // ---------------------------------------------------------------------------

  lower(value) {
    return toStr(value).toLowerCase();
  },

  upper(value) {
    return toStr(value).toUpperCase();
  },

  capfirst(value) {
    const s = toStr(value);
    return s.length > 0 ? s[0].toUpperCase() + s.slice(1) : "";
  },

  title(value) {
    return toStr(value).replace(
      /\b([a-zA-Z])([a-zA-Z']*)/g,
      (_, first: string, rest: string) =>
        first.toUpperCase() + rest.toLowerCase(),
    );
  },

  slugify(value) {
    return toStr(value)
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/[-\s]+/g, "-");
  },

  trim(value) {
    return toStr(value).trim();
  },

  strip(value) {
    return toStr(value).trim();
  },

  cut(value, arg) {
    const needle = toStr(arg);
    if (!needle) return toStr(value);
    return toStr(value).split(needle).join("");
  },

  addslashes(value) {
    return toStr(value)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/'/g, "\\'");
  },

  truncatechars(value, arg) {
    const s = toStr(value);
    const limit = parseInt(toStr(arg), 10);
    if (Number.isNaN(limit) || limit < 0) return s;
    if (s.length <= limit) return s;
    if (limit === 0) return "";
    return s.slice(0, limit - 1) + "…";
  },

  truncatewords(value, arg) {
    const s = toStr(value).trim();
    const limit = parseInt(toStr(arg), 10);
    if (Number.isNaN(limit) || limit < 0 || !s) return s;
    const words = s.split(/\s+/);
    if (words.length <= limit) return s;
    if (limit === 0) return "";
    return words.slice(0, limit).join(" ") + " …";
  },

  wordcount(value) {
    const s = toStr(value).trim();
    if (!s) return 0;
    return s.split(/\s+/).length;
  },

  // ---------------------------------------------------------------------------
  // Defaults & Booleans
  // ---------------------------------------------------------------------------

  default(value, arg) {
    return isFalsy(value) ? (arg ?? "") : value;
  },

  default_if_none(value, arg) {
    return value === null || value === undefined ? (arg ?? "") : value;
  },

  yesno(value, arg) {
    const labels = toStr(arg || "yes,no,maybe").split(",");
    const yesLabel = labels[0] ?? "yes";
    const noLabel = labels[1] ?? "no";
    const maybeLabel = labels[2] ?? noLabel;

    if (value === null || value === undefined) return maybeLabel;
    return isFalsy(value) ? noLabel : yesLabel;
  },

  // ---------------------------------------------------------------------------
  // Collections & Sequences
  // ---------------------------------------------------------------------------

  length(value) {
    if (value === null || value === undefined) return 0;
    if (typeof value === "string" || Array.isArray(value)) return value.length;
    if (value instanceof Map || value instanceof Set) return value.size;
    if (typeof value === "object") {
      if (Symbol.iterator in value) {
        const len = (value as unknown as { length?: unknown }).length;
        if (typeof len === "number") {
          return len;
        }
      }
      return Object.keys(value as object).length;
    }
    return 0;
  },

  length_is(value, arg) {
    const expected = parseInt(toStr(arg), 10);
    if (Number.isNaN(expected)) return false;
    return builtinFilters.length(value, undefined, { autoescape: true }) ===
      expected;
  },

  first(value) {
    if (Array.isArray(value)) return value.length > 0 ? value[0] : "";
    if (typeof value === "string") return value.length > 0 ? value[0] : "";
    return "";
  },

  last(value) {
    if (Array.isArray(value)) {
      return value.length > 0 ? value[value.length - 1] : "";
    }
    if (typeof value === "string") {
      return value.length > 0 ? value[value.length - 1] : "";
    }
    return "";
  },

  join(value, arg, { autoescape }) {
    if (!Array.isArray(value)) return toStr(value);
    const sep = toStr(arg);
    if (!autoescape) {
      return value.map((item) => toStr(item)).join(sep);
    }
    const escapedSep = isSafeString(arg) ? String(arg) : escapeHtml(sep);
    const escapedItems = value.map((item) =>
      isSafeString(item) ? String(item) : escapeHtml(toStr(item))
    );
    return markSafe(escapedItems.join(escapedSep));
  },

  slice(value, arg) {
    const spec = toStr(arg);
    if (!spec) return value;
    if (Array.isArray(value) || typeof value === "string") {
      return applySlice(value, spec);
    }
    return value;
  },

  dictsort(value, arg) {
    if (!Array.isArray(value)) return value;
    const key = toStr(arg);
    return [...value].sort((a, b) => {
      const va = getKeyPath(a, key);
      const vb = getKeyPath(b, key);
      if (va === vb) return 0;
      if (va === undefined || va === null) return 1;
      if (vb === undefined || vb === null) return -1;
      if (typeof va === "number" && typeof vb === "number") return va - vb;
      return String(va).localeCompare(String(vb));
    });
  },

  dictsortreversed(value, arg) {
    const sorted = builtinFilters.dictsort(value, arg, { autoescape: false });
    return Array.isArray(sorted) ? sorted.reverse() : sorted;
  },

  make_list(value) {
    if (value === null || value === undefined) return [];
    return Array.from(String(value));
  },

  // ---------------------------------------------------------------------------
  // Numbers & Math
  // ---------------------------------------------------------------------------

  add(value, arg) {
    const leftNum = toNumber(value);
    const rightNum = toNumber(arg);
    if (leftNum !== null && rightNum !== null) {
      return leftNum + rightNum;
    }
    if (Array.isArray(value) && Array.isArray(arg)) {
      return [...value, ...arg];
    }
    return toStr(value) + toStr(arg);
  },

  divisibleby(value, arg) {
    const left = toNumber(value);
    const right = toNumber(arg);
    if (left === null || right === null || right === 0) return false;
    return left % right === 0;
  },

  floatformat(value, arg) {
    const num = toNumber(value);
    if (num === null) return "";
    const spec = arg === undefined || arg === ""
      ? -1
      : parseInt(toStr(arg), 10);
    if (Number.isNaN(spec)) return String(num);

    if (spec === 0) {
      return String(Math.round(num));
    }
    const decimals = Math.abs(spec);
    const fixed = num.toFixed(decimals);
    if (spec < 0) {
      // Negative spec strips decimal part if all fractional digits are zero
      if (Number(fixed) === Math.trunc(Number(fixed))) {
        return String(Math.trunc(Number(fixed)));
      }
    }
    return fixed;
  },

  filesizeformat(value) {
    const bytes = toNumber(value);
    if (bytes === null) return "0 bytes";
    const abs = Math.abs(bytes);
    if (abs === 1) return `${bytes} byte`;
    if (abs < 1024) return `${bytes} bytes`;
    const units = ["KB", "MB", "GB", "TB", "PB"];
    let size = bytes / 1024;
    let unitIdx = 0;
    while (Math.abs(size) >= 1024 && unitIdx < units.length - 1) {
      size /= 1024;
      unitIdx++;
    }
    return `${size.toFixed(1)} ${units[unitIdx]}`;
  },

  pluralize(value, arg) {
    const count = Array.isArray(value) ? value.length : (toNumber(value) ?? 0);
    const suffixSpec = toStr(arg || "s");
    const parts = suffixSpec.split(",");
    if (parts.length >= 2) {
      return count === 1 ? parts[0] : parts[1];
    }
    return count === 1 ? "" : parts[0];
  },

  // ---------------------------------------------------------------------------
  // Dates & JSON
  // ---------------------------------------------------------------------------

  date(value, arg) {
    const d = toDate(value);
    if (!d) return "";
    const fmt = toStr(arg || "M j, Y");
    return formatDjangoDate(d, fmt);
  },

  time(value, arg) {
    const d = toDate(value);
    if (!d) return "";
    const fmt = toStr(arg || "H:i");
    return formatDjangoDate(d, fmt);
  },

  json_script(value, arg) {
    const elementId = toStr(arg);
    const json = JSON.stringify(value)
      .replace(/</g, "\\u003C")
      .replace(/>/g, "\\u003E")
      .replace(/&/g, "\\u0026");
    if (elementId) {
      return markSafe(
        `<script id="${
          escapeHtml(elementId)
        }" type="application/json">${json}</script>`,
      );
    }
    return markSafe(`<script type="application/json">${json}</script>`);
  },
};

// =============================================================================
// Custom Filter Registry
// =============================================================================

const _customFilters = new Map<string, TemplateFilterFn>();

/**
 * Register a custom template filter by name.
 */
export function registerFilter(name: string, fn: TemplateFilterFn): void {
  _customFilters.set(name, fn);
}

/**
 * Unregister a custom template filter (useful in tests).
 */
export function unregisterFilter(name: string): void {
  _customFilters.delete(name);
}

/**
 * Look up a filter by name (checks custom registry first, then built-in DTL filters).
 */
export function getFilter(name: string): TemplateFilterFn | undefined {
  return _customFilters.get(name) ?? builtinFilters[name];
}

/**
 * Return `SafeString` re-export convenience for filter authors.
 */
export { SafeString };
