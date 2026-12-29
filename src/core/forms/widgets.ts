/**
 * Alexi Forms - HTML Widgets
 *
 * Mirrors `django.forms.widgets`. Every rendered attribute name, value, and
 * text body is HTML-escaped using {@link escapeHtml}.
 *
 * Pure TypeScript — works in Deno, Deno Deploy, and Service Workers.
 *
 * @module @alexi/core/forms/widgets
 */

import { escapeHtml } from "../views/engine/safety.ts";

// =============================================================================
// Types
// =============================================================================

export type WidgetAttrs = Record<string, string | number | boolean | undefined>;
export type ChoiceOption = [string | number, string];

export interface WidgetOptions {
  /** Extra HTML attributes rendered onto the widget element. */
  attrs?: WidgetAttrs;
}

export interface ChoiceWidgetOptions extends WidgetOptions {
  /** `[value, label]` choice pairs. */
  choices?: ChoiceOption[];
}

export interface PasswordInputOptions extends WidgetOptions {
  /**
   * Whether to render the submitted password value back into the input.
   * Defaults to `false` (mirrors Django's `PasswordInput(render_value=False)`).
   */
  renderValue?: boolean;
}

// =============================================================================
// Attribute Serialization Helper
// =============================================================================

/**
 * Format an attributes dictionary into a safe HTML attribute string.
 */
export function formatHtmlAttrs(attrs: WidgetAttrs): string {
  const parts: string[] = [];
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === false) continue;
    const safeKey = escapeHtml(key);
    if (val === true) {
      parts.push(safeKey);
    } else {
      parts.push(`${safeKey}="${escapeHtml(String(val))}"`);
    }
  }
  return parts.length > 0 ? " " + parts.join(" ") : "";
}

// =============================================================================
// Base Widget
// =============================================================================

/**
 * Abstract base class for all HTML form widgets.
 *
 * Mirrors `django.forms.Widget`.
 */
export abstract class Widget {
  /** HTML `<input type="...">` attribute when applicable. */
  inputType: string | null = null;

  /** Whether this widget represents a hidden input (`<input type="hidden">`). */
  isHidden = false;

  /** Default HTML attributes merged on every render. */
  attrs: WidgetAttrs;

  constructor(options: WidgetOptions = {}) {
    this.attrs = { ...(options.attrs ?? {}) };
  }

  /**
   * Format a raw/cleaned JS value into a string suitable for HTML rendering.
   */
  formatValue(value: unknown): string {
    if (value === null || value === undefined) return "";
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? "" : value.toISOString();
    }
    return String(value);
  }

  /**
   * Extract this widget's value from submitted `data` / `files`.
   */
  valueFromData(
    data: Record<string, unknown>,
    _files: Record<string, unknown>,
    name: string,
  ): unknown {
    return data[name];
  }

  /**
   * Render the widget as an HTML string.
   */
  abstract render(
    name: string,
    value: unknown,
    attrs?: WidgetAttrs,
  ): string;

  /**
   * Merge base widget attrs with per-render overrides.
   */
  protected buildAttrs(
    baseAttrs: WidgetAttrs,
    extraAttrs?: WidgetAttrs,
  ): WidgetAttrs {
    return { ...this.attrs, ...baseAttrs, ...(extraAttrs ?? {}) };
  }
}

// =============================================================================
// Input Widgets
// =============================================================================

/**
 * Base class for `<input>` widgets.
 */
export class Input extends Widget {
  override inputType = "text";

  override render(
    name: string,
    value: unknown,
    attrs?: WidgetAttrs,
  ): string {
    const formatted = this.formatValue(value);
    const finalAttrs = this.buildAttrs(
      {
        type: this.inputType ?? "text",
        name,
        ...(formatted !== "" ? { value: formatted } : {}),
      },
      attrs,
    );
    return `<input${formatHtmlAttrs(finalAttrs)}>`;
  }
}

export class TextInput extends Input {
  override inputType = "text";
}

export class NumberInput extends Input {
  override inputType = "number";
}

export class EmailInput extends Input {
  override inputType = "email";
}

export class URLInput extends Input {
  override inputType = "url";
}

export class PasswordInput extends Input {
  override inputType = "password";
  readonly renderValue: boolean;

  constructor(options: PasswordInputOptions = {}) {
    super(options);
    this.renderValue = options.renderValue ?? false;
  }

  override render(
    name: string,
    value: unknown,
    attrs?: WidgetAttrs,
  ): string {
    return super.render(name, this.renderValue ? value : null, attrs);
  }
}

export class HiddenInput extends Input {
  override inputType = "hidden";
  override isHidden = true;
}

export class DateInput extends Input {
  override inputType = "date";

  override formatValue(value: unknown): string {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return value.toISOString().slice(0, 10);
    }
    return super.formatValue(value);
  }
}

export class DateTimeInput extends Input {
  override inputType = "datetime-local";

  override formatValue(value: unknown): string {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return value.toISOString().slice(0, 16);
    }
    return super.formatValue(value);
  }
}

export class TimeInput extends Input {
  override inputType = "time";
}

export class FileInput extends Input {
  override inputType = "file";

  override valueFromData(
    data: Record<string, unknown>,
    files: Record<string, unknown>,
    name: string,
  ): unknown {
    return files[name] ?? data[name];
  }

  override render(
    name: string,
    _value: unknown,
    attrs?: WidgetAttrs,
  ): string {
    // Browsers disallow setting `value` on `<input type="file">`
    return super.render(name, null, attrs);
  }
}

// =============================================================================
// Textarea
// =============================================================================

export class Textarea extends Widget {
  constructor(options: WidgetOptions = {}) {
    super({
      attrs: { cols: 40, rows: 10, ...(options.attrs ?? {}) },
    });
  }

  override render(
    name: string,
    value: unknown,
    attrs?: WidgetAttrs,
  ): string {
    const finalAttrs = this.buildAttrs({ name }, attrs);
    const content = escapeHtml(this.formatValue(value));
    return `<textarea${formatHtmlAttrs(finalAttrs)}>${content}</textarea>`;
  }
}

// =============================================================================
// CheckboxInput
// =============================================================================

export class CheckboxInput extends Widget {
  override inputType = "checkbox";

  override valueFromData(
    data: Record<string, unknown>,
    _files: Record<string, unknown>,
    name: string,
  ): boolean {
    const val = data[name];
    if (val === undefined || val === null || val === false) return false;
    if (typeof val === "string") {
      const lower = val.trim().toLowerCase();
      return !(
        lower === "" ||
        lower === "false" ||
        lower === "0" ||
        lower === "off" ||
        lower === "no"
      );
    }
    return Boolean(val);
  }

  override render(
    name: string,
    value: unknown,
    attrs?: WidgetAttrs,
  ): string {
    const checked = Boolean(value) && value !== "false" && value !== "0";
    const finalAttrs = this.buildAttrs(
      {
        type: "checkbox",
        name,
        ...(checked ? { checked: true } : {}),
      },
      attrs,
    );
    return `<input${formatHtmlAttrs(finalAttrs)}>`;
  }
}

// =============================================================================
// Choice Widgets: Select, SelectMultiple, RadioSelect
// =============================================================================

export class Select extends Widget {
  choices: ChoiceOption[];

  constructor(options: ChoiceWidgetOptions = {}) {
    super(options);
    this.choices = options.choices ? [...options.choices] : [];
  }

  override render(
    name: string,
    value: unknown,
    attrs?: WidgetAttrs,
  ): string {
    const selected = value === null || value === undefined ? "" : String(value);
    const finalAttrs = this.buildAttrs({ name }, attrs);
    const optionsHtml = this.choices
      .map(([optVal, optLabel]) => {
        const valStr = String(optVal);
        const selAttr = valStr === selected ? " selected" : "";
        return `<option value="${escapeHtml(valStr)}"${selAttr}>${
          escapeHtml(optLabel)
        }</option>`;
      })
      .join("");
    return `<select${formatHtmlAttrs(finalAttrs)}>${optionsHtml}</select>`;
  }
}

export class SelectMultiple extends Select {
  override valueFromData(
    data: Record<string, unknown>,
    _files: Record<string, unknown>,
    name: string,
  ): unknown[] {
    const val = data[name];
    if (val === undefined || val === null) return [];
    return Array.isArray(val) ? val : [val];
  }

  override render(
    name: string,
    value: unknown,
    attrs?: WidgetAttrs,
  ): string {
    const selectedSet = new Set(
      (Array.isArray(value)
        ? value
        : value === null || value === undefined
        ? []
        : [value]).map(String),
    );
    const finalAttrs = this.buildAttrs({ name, multiple: true }, attrs);
    const optionsHtml = this.choices
      .map(([optVal, optLabel]) => {
        const valStr = String(optVal);
        const selAttr = selectedSet.has(valStr) ? " selected" : "";
        return `<option value="${escapeHtml(valStr)}"${selAttr}>${
          escapeHtml(optLabel)
        }</option>`;
      })
      .join("");
    return `<select${formatHtmlAttrs(finalAttrs)}>${optionsHtml}</select>`;
  }
}

export class RadioSelect extends Select {
  override render(
    name: string,
    value: unknown,
    attrs?: WidgetAttrs,
  ): string {
    const selected = value === null || value === undefined ? "" : String(value);
    const baseId = attrs?.id ? String(attrs.id) : `id_${name}`;
    const items = this.choices.map(([optVal, optLabel], idx) => {
      const valStr = String(optVal);
      const checked = valStr === selected ? " checked" : "";
      const itemId = `${baseId}_${idx}`;
      return `<li><label for="${
        escapeHtml(itemId)
      }"><input type="radio" name="${escapeHtml(name)}" value="${
        escapeHtml(valStr)
      }" id="${escapeHtml(itemId)}"${checked}> ${
        escapeHtml(optLabel)
      }</label></li>`;
    });
    return `<ul id="${escapeHtml(baseId)}">${items.join("")}</ul>`;
  }
}
