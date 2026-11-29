/**
 * Alexi Forms - BoundField
 *
 * Represents a single {@link FormField} bound to a {@link Form} instance,
 * providing HTML rendering (`asWidget()`, `labelTag()`, `toString()`),
 * value resolution, and per-field errors.
 *
 * Mirrors `django.forms.boundfield.BoundField`.
 *
 * @module @alexi/core/forms/bound_field
 */

import { escapeHtml, markSafe, SafeString } from "../views/engine/safety.ts";
import type { FormField } from "./fields.ts";
import type { WidgetAttrs } from "./widgets.ts";

/**
 * Minimal parent Form shape needed by `BoundField` (avoids circular runtime import).
 */
export interface BoundFieldFormLike {
  readonly isBound: boolean;
  readonly data: Record<string, unknown>;
  readonly files: Record<string, unknown>;
  readonly initial: Record<string, unknown>;
  readonly errors: Record<string, string[]>;
  readonly autoId: string | boolean;
  readonly labelSuffix: string;
  addPrefix(fieldName: string): string;
}

/**
 * Convert a camelCase or snake_case field name into a human-friendly label
 * (e.g. `"firstName"` -> `"First name"`, `"email_address"` -> `"Email address"`).
 */
export function prettyFieldName(name: string): string {
  const spaced = name
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  if (!spaced) return "";
  return spaced[0].toUpperCase() + spaced.slice(1);
}

const SAFE_STRING_BRAND = Symbol.for("alexi.views.SafeString");

/**
 * A single field bound to a `Form` instance.
 *
 * Branded as HTML-safe for the DTL template engine so `{{ field }}` renders
 * the escaped widget HTML directly without double-escaping.
 */
export class BoundField {
  readonly [SAFE_STRING_BRAND] = true;

  readonly form: BoundFieldFormLike;
  // deno-lint-ignore no-explicit-any
  readonly field: FormField<any>;
  readonly name: string;
  readonly htmlName: string;
  readonly label: string;
  readonly helpText: string;

  constructor(
    form: BoundFieldFormLike,
    // deno-lint-ignore no-explicit-any
    field: FormField<any>,
    name: string,
  ) {
    this.form = form;
    this.field = field;
    this.name = name;
    this.htmlName = form.addPrefix(name);
    this.label = field.label ?? prettyFieldName(name);
    this.helpText = field.helpText;
  }

  /** Whether this field's widget is hidden (`HiddenInput`). */
  get isHidden(): boolean {
    return this.field.widget.isHidden;
  }

  /** HTML `id` attribute for this field's widget / `<label for="...">`. */
  get idForLabel(): string {
    const widgetId = this.field.widget.attrs.id;
    if (widgetId !== undefined && widgetId !== false) {
      return String(widgetId);
    }
    if (this.form.autoId === false || this.form.autoId === "") {
      return "";
    }
    if (
      typeof this.form.autoId === "string" && this.form.autoId.includes("%s")
    ) {
      return this.form.autoId.replace("%s", this.htmlName);
    }
    return `id_${this.htmlName}`;
  }

  /** Validation error messages for this field. */
  get errors(): string[] {
    return this.form.errors[this.name] ?? [];
  }

  /**
   * Return the value to display in the widget:
   * - For bound (non-disabled) fields: the raw submitted value
   * - Otherwise: `form.initial[name]` ?? `field.getInitial()`
   */
  value(): unknown {
    if (this.form.isBound && !this.field.disabled) {
      return this.field.widget.valueFromData(
        this.form.data,
        this.form.files,
        this.htmlName,
      );
    }
    if (this.name in this.form.initial) {
      return this.form.initial[this.name];
    }
    return this.field.getInitial();
  }

  /**
   * Render `<label for="...">Label:</label>` as a {@link SafeString}.
   */
  labelTag(
    contents: string | undefined = undefined,
    attrs: WidgetAttrs | undefined = undefined,
    labelSuffix: string | undefined = undefined,
  ): SafeString {
    const text = contents ?? this.label;
    const suffix = labelSuffix ?? this.form.labelSuffix;
    const needsSuffix = suffix &&
      !text.endsWith(":") &&
      !text.endsWith("?") &&
      !text.endsWith("!") &&
      !text.endsWith(".");
    const fullLabel = `${text}${needsSuffix ? suffix : ""}`;

    const id = this.idForLabel;
    const parts: string[] = [];
    if (id) {
      parts.push(`for="${escapeHtml(id)}"`);
    }
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === false) continue;
        parts.push(
          v === true
            ? escapeHtml(k)
            : `${escapeHtml(k)}="${escapeHtml(String(v))}"`,
        );
      }
    }
    const attrStr = parts.length > 0 ? " " + parts.join(" ") : "";
    return markSafe(`<label${attrStr}>${escapeHtml(fullLabel)}</label>`);
  }

  /**
   * Render the field's HTML widget as a {@link SafeString}.
   */
  asWidget(attrs: WidgetAttrs | undefined = undefined): SafeString {
    const fieldAttrs = this.field.widgetAttrs(this.field.widget);
    const id = this.idForLabel;
    const merged: WidgetAttrs = {
      ...fieldAttrs,
      ...(id ? { id } : {}),
      ...(attrs ?? {}),
    };
    return markSafe(
      this.field.widget.render(this.htmlName, this.value(), merged),
    );
  }

  /**
   * Render this field's errors as `<ul class="errorlist">...</ul>` (or empty
   * string if no errors).
   */
  renderErrors(): SafeString {
    const errs = this.errors;
    if (errs.length === 0) return markSafe("");
    const items = errs.map((e) => `<li>${escapeHtml(e)}</li>`).join("");
    return markSafe(`<ul class="errorlist">${items}</ul>`);
  }

  toString(): string {
    return this.asWidget().toString();
  }
}
