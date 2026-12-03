import type { z } from "zod";

import type { Locale } from "../common/primitives";
import type { ContractStatus } from "../events/define";

/**
 * Message templates are code, not model output (docs/CONVERSATION.md). Each has typed variables
 * and the same text in English and French.
 */

export type Audience = "customer" | "vendor";

/**
 * A button on WhatsApp or RCS. The sender attaches the id: `confirm:<summaryHash>` for a customer
 * confirmation, `va:<buttonToken>` for a vendor action (docs/ALGORITHMS.md §4, §17).
 */
export type ButtonKind =
  | "confirm"
  | "change"
  | "cancel"
  | "pickup"
  | "open_link"
  | "accept"
  | "decline"
  | "mark_ready"
  | "pause"
  | "confirm_pause"
  | "resume"
  | "not_me"
  /**
   * Customer: "Yes, it was me" on a "Was this you?" alert. It unlocks nothing on its own; at most it
   * continues to the secure link + OTP / PIN step (docs/CONVERSATION.md §6).
   */
  | "was_me"
  | "as_vendor"
  /** Customer: keep the order instead of cancelling it (cancel.confirm). */
  | "keep"
  /** Vendor: confirm the action a re-prompt names (the button token does the work, no code). */
  | "confirm_action"
  /** Vendor: open the vendor portal; the sender attaches the link to the order or page. */
  | "open_dashboard";

export interface ButtonSpec {
  kind: ButtonKind;
  label: Record<Locale, string>;
}

/**
 * One function per language. Written as methods so that a spec with typed variables still fits
 * the generic `TemplateSpec` that `defineTemplates` accepts.
 */
interface Text<Vars> {
  en(vars: Vars): string;
  fr(vars: Vars): string;
}

export interface TemplateSpec<Vars extends z.ZodType = z.ZodType> {
  audience: Audience;
  vars: Vars;
  /**
   * The complete plain-text form. It must work alone on SMS: all the details, and a natural question
   * where an answer is needed ("Want me to place the order?", "New order D4821 … Can you take it?").
   * It never tells anyone to type a keyword; the exceptions are `marketing.footer_stop` and the opt-in reply `messaging.start_confirmed` (D-113). A reply
   * code the step needs is written in plain words ("When it's ready, just tell me and add 4F9.").
   */
  text: Text<z.output<Vars>>;
  /** The rich form for WhatsApp and RCS: text plus buttons. Every vendor template has one. */
  rich?: { text: Text<z.output<Vars>>; buttons: readonly ButtonSpec[] };
  /** Also needs an approved WhatsApp UTILITY template, to be sent outside the 24-hour window. */
  whatsappUtility?: boolean;
  /** Variables that must be masked in the stored copy of the message (for example a pickup code). */
  sensitiveVars?: readonly string[];
  status?: ContractStatus;
}

/**
 * Wraps one spec so its text functions are typed from its own variables:
 * `defineTemplates({ "order.delivered": template({ vars: ..., text: { en: (v) => ... } }) })`.
 */
export function template<Vars extends z.ZodType>(spec: TemplateSpec<Vars>): TemplateSpec<Vars> {
  return spec;
}

export interface TemplateDef<Key extends string = string, Vars extends z.ZodType = z.ZodType> {
  key: Key;
  audience: Audience;
  vars: Vars;
  text: Text<z.output<Vars>>;
  rich: { text: Text<z.output<Vars>>; buttons: readonly ButtonSpec[] } | undefined;
  whatsappUtility: boolean;
  sensitiveVars: readonly string[];
  status: ContractStatus;
}

export function defineTemplates<const Specs extends Record<string, TemplateSpec>>(
  specs: Specs,
): { readonly [Key in keyof Specs & string]: TemplateDef<Key, Specs[Key]["vars"]> } {
  const out: Record<string, TemplateDef> = {};
  for (const [key, spec] of Object.entries(specs)) {
    out[key] = {
      key,
      audience: spec.audience,
      vars: spec.vars,
      text: spec.text,
      rich: spec.rich,
      whatsappUtility: spec.whatsappUtility ?? false,
      sensitiveVars: spec.sensitiveVars ?? [],
      status: spec.status ?? "draft",
    };
  }
  return out as { readonly [Key in keyof Specs & string]: TemplateDef<Key, Specs[Key]["vars"]> };
}

export interface Rendered {
  /** The complete plain-text form. */
  text: string;
  rich?: { text: string; buttons: { kind: ButtonKind; label: string }[] };
}

/** Validates the variables, then builds the message in one language. */
export function render<Vars extends z.ZodType>(
  def: TemplateDef<string, Vars>,
  locale: Locale,
  vars: z.input<Vars>,
): Rendered {
  const parsed = def.vars.parse(vars);
  const rendered: Rendered = { text: def.text[locale](parsed) };
  if (def.rich !== undefined) {
    rendered.rich = {
      text: def.rich.text[locale](parsed),
      buttons: def.rich.buttons.map((button) => ({
        kind: button.kind,
        label: button.label[locale],
      })),
    };
  }
  return rendered;
}

/** "$1,284.49" in English; in French the comma and the dollar sign swap places, with non-breaking spaces. */
export function money(cents: number, locale: Locale): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toString();
  const fraction = (abs % 100).toString().padStart(2, "0");
  if (locale === "fr") {
    return `${sign}${dollars.replace(/\B(?=(\d{3})+(?!\d))/g, "\u202f")},${fraction}\u00a0$`;
  }
  return `${sign}$${dollars.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction}`;
}
