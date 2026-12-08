import { customerTemplates } from "./customer";
import type { TemplateDef } from "./define";
import { vendorTemplates } from "./vendor";

export * from "./customer";
export * from "./define";
export * from "./email";
export * from "./todo";
export * from "./vendor";

/** Every message template, by key. */
export const TEMPLATES = { ...customerTemplates, ...vendorTemplates } as const;

export type TemplateKey = keyof typeof TEMPLATES;

export const ALL_TEMPLATES: readonly TemplateDef[] = Object.values(TEMPLATES);

/**
 * The French copy is not yet reviewed by a native speaker. These command words are fixed by the
 * docs but still [CONFIRM] (docs/OPEN_ITEMS.md).
 */
export const FRENCH_COPY = {
  reviewedByNativeSpeaker: false,
  wordsToConfirm: ["RAMASSAGE", "PLUS", "REPRENDRE", "PRÊT", "REMIS", "AIDE", "PAS MOI"],
} as const;
