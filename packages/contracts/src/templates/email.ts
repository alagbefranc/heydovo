import { z } from "zod";

import { HttpsUrl, OtpCode } from "../common/primitives";
import type { Locale } from "../common/primitives";
import type { ContractStatus } from "../events/define";

/**
 * Emails sent by notification-service through Cloudflare Email Service, never through Telnyx
 * (D-076, D-079, D-096 item 1). A registry of their own, apart from the chat templates: an email
 * may carry the emailed security code (D-081 C8), which no chat template ever does (D-074).
 * Each has a one-line subject and a complete plain-text body, in English and French, from one of
 * heydovo.com's own sender addresses. `sensitiveVars` are never logged or kept.
 */

/** The From addresses (services/notification-service/CLAUDE.md, Channels). */
export const EMAIL_SENDERS = {
  security: "security@heydovo.com",
  receipts: "receipts@heydovo.com",
  vendors: "vendors@heydovo.com",
  no_reply: "no-reply@heydovo.com",
} as const;

export type EmailSender = keyof typeof EMAIL_SENDERS;

interface Text<Vars> {
  en(vars: Vars): string;
  fr(vars: Vars): string;
}

export interface EmailTemplateDef<Key extends string = string, Vars extends z.ZodType = z.ZodType> {
  key: Key;
  from: EmailSender;
  vars: Vars;
  subject: Text<z.output<Vars>>;
  text: Text<z.output<Vars>>;
  sensitiveVars: readonly string[];
  status: ContractStatus;
}

interface EmailSpec<Vars extends z.ZodType> {
  from: EmailSender;
  vars: Vars;
  subject: Text<z.output<Vars>>;
  text: Text<z.output<Vars>>;
  sensitiveVars?: readonly string[];
}

function email<Vars extends z.ZodType>(spec: EmailSpec<Vars>): EmailSpec<Vars> {
  return spec;
}

function defineEmailTemplates<const Specs extends Record<string, EmailSpec<z.ZodType>>>(
  specs: Specs,
): { readonly [Key in keyof Specs & string]: EmailTemplateDef<Key, Specs[Key]["vars"]> } {
  const out: Record<string, EmailTemplateDef> = {};
  for (const [key, spec] of Object.entries(specs)) {
    out[key] = {
      key,
      from: spec.from,
      vars: spec.vars,
      subject: spec.subject,
      text: spec.text,
      sensitiveVars: spec.sensitiveVars ?? [],
      status: "draft",
    };
  }
  return out as never;
}

export interface RenderedEmail {
  subject: string;
  text: string;
}

/** Validates the variables, then builds the email in one language. */
export function renderEmail<Vars extends z.ZodType>(
  def: EmailTemplateDef<string, Vars>,
  locale: Locale,
  vars: z.input<Vars>,
): RenderedEmail {
  const parsed = def.vars.parse(vars);
  return { subject: def.subject[locale](parsed), text: def.text[locale](parsed) };
}

const CodePurpose = z.enum(["pin_reset", "unfreeze", "factor"]);
const purposeEn = {
  pin_reset: "reset your PIN",
  unfreeze: "unfreeze your account",
  factor: "change your security settings",
} as const;
const purposeFr = {
  pin_reset: "réinitialiser votre NIP",
  unfreeze: "débloquer votre compte",
  factor: "modifier vos paramètres de sécurité",
} as const;

const Factor = z.enum(["passkey", "email"]);
const Change = z.enum(["added", "removed"]);
const changedEn = {
  passkey: { added: "A passkey was added", removed: "Your passkeys were removed" },
  email: { added: "An email address was added", removed: "An email address was removed" },
} as const;
const changedFr = {
  passkey: { added: "Une clé d'accès a été ajoutée", removed: "Vos clés d'accès ont été retirées" },
  email: {
    added: "Une adresse courriel a été ajoutée",
    removed: "Une adresse courriel a été retirée",
  },
} as const;

const Minutes = z.int().min(1).max(60);
const Hours = z.int().min(1).max(72);

export const EMAIL_TEMPLATES = defineEmailTemplates({
  /** The emailed code (D-076, D-081 C8, D-094): `sendSecurityCode`. */
  "email.security_code": email({
    from: "security",
    vars: z.strictObject({ purpose: CodePurpose, code: OtpCode, minutes: Minutes }),
    subject: {
      en: () => "Your Hey Dovo security code",
      fr: () => "Votre code de sécurité Hey Dovo",
    },
    text: {
      en: (v) =>
        `Your Hey Dovo code to ${purposeEn[v.purpose]} is ${v.code}.\n\nIt works for ${v.minutes} minutes, only on the Hey Dovo page you opened from our text. Nobody from Hey Dovo will ever ask you for it.\n\nDidn't ask for it? You can ignore this email: nothing changes without the code.`,
      fr: (v) =>
        `Votre code Hey Dovo pour ${purposeFr[v.purpose]} est ${v.code}.\n\nIl fonctionne pendant ${v.minutes} minutes, seulement sur la page Hey Dovo ouverte depuis notre texto. Personne chez Hey Dovo ne vous le demandera jamais.\n\nVous ne l'avez pas demandé? Ignorez ce courriel : rien ne change sans le code.`,
    },
    sensitiveVars: ["code"],
  }),

  /** The email-confirm link (D-094 item 3, D-096 item 1): `sendEmailConfirm`. */
  "email.email_confirm": email({
    from: "security",
    vars: z.strictObject({ confirmUrl: HttpsUrl, hours: Hours }),
    subject: {
      en: () => "Confirm your email for Hey Dovo",
      fr: () => "Confirmez votre courriel pour Hey Dovo",
    },
    text: {
      en: (v) =>
        `To confirm this email for your Hey Dovo account, open this link and tap Confirm:\n${v.confirmUrl}\n\nThe link works for ${v.hours} hours. Didn't add this email to Hey Dovo? Ignore this message: nothing changes.`,
      fr: (v) =>
        `Pour confirmer ce courriel pour votre compte Hey Dovo, ouvrez ce lien et touchez Confirmer :\n${v.confirmUrl}\n\nLe lien fonctionne pendant ${v.hours} heures. Vous n'avez pas ajouté ce courriel à Hey Dovo? Ignorez ce message : rien ne change.`,
    },
    sensitiveVars: ["confirmUrl"],
  }),

  /**
   * "Your security settings changed. Not you? Tap here." to the old address (D-079, D-096 item 6,
   * D-099 item 1): the `factor_undo` link, whose page freezes the account (staff-only) and never
   * reverts the change on one tap (D-082 3.7).
   */
  "email.security_changed": email({
    from: "security",
    vars: z.strictObject({ factor: Factor, change: Change, undoUrl: HttpsUrl }),
    subject: {
      en: () => "Your Hey Dovo security settings changed",
      fr: () => "Vos paramètres de sécurité Hey Dovo ont changé",
    },
    text: {
      en: (v) =>
        `${changedEn[v.factor][v.change]} on your Hey Dovo account.\n\nNot you? Tap here: ${v.undoUrl}\nWe'll lock the account until our team checks it with you. The link works for 72 hours.`,
      fr: (v) =>
        `${changedFr[v.factor][v.change]} à votre compte Hey Dovo.\n\nCe n'était pas vous? Touchez ici : ${v.undoUrl}\nNous verrouillerons le compte jusqu'à ce que notre équipe vérifie avec vous. Le lien fonctionne pendant 72 heures.`,
    },
    sensitiveVars: ["undoUrl"],
  }),

  /**
   * "Your PIN was reset. Not you? Tap here." (step 17; CLAUDE.md Events `pin.reset`, §18): to the
   * person's confirmed address, with the `not_me` link from auth-security. Sent in both languages:
   * `pin.reset` carries no locale.
   */
  "email.pin_reset": email({
    from: "security",
    vars: z.strictObject({ notMeUrl: HttpsUrl }),
    subject: {
      en: () => "Your Hey Dovo PIN was reset",
      fr: () => "Votre NIP Hey Dovo a été réinitialisé",
    },
    text: {
      en: (v) =>
        `The PIN on your Hey Dovo account was just reset.\n\nNot you? Tap here: ${v.notMeUrl}\nWe'll lock the account until our team checks it with you.`,
      fr: (v) =>
        `Le NIP de votre compte Hey Dovo vient d'être réinitialisé.\n\nCe n'était pas vous? Touchez ici : ${v.notMeUrl}\nNous verrouillerons le compte jusqu'à ce que notre équipe vérifie avec vous.`,
    },
    sensitiveVars: ["notMeUrl"],
  }),
});

export type EmailTemplateKey = keyof typeof EMAIL_TEMPLATES;
