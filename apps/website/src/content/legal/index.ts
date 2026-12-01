import type { Language } from "@heydovo/ui";

import { SUPPORT_EMAIL } from "../../config/site";
import { type LegalText, isApproved, legalTextProblems, pending } from "./types";

export {
  type LegalText,
  OPEN_POINT,
  PENDING_VERSION,
  isApproved,
  legalTextProblems,
  pending,
} from "./types";

export type LegalSlug = "terms" | "privacy" | "refunds" | "vendor-terms";

/** The four legal pages (apps/website/CLAUDE.md "Routes"; research.md §5.3, §8.2). */
export interface LegalDocument {
  slug: LegalSlug;
  /** The page in each language: the same slug under /fr (research.md §8.1). */
  paths: Readonly<Record<Language, string>>;
  /** `<title>` and description per language (research.md §8.2). */
  meta: Readonly<Record<Language, { title: string; description: string }>>;
  /** The text in each language. The French is written from the approved English (D-064 item 4). */
  text: Readonly<Record<Language, LegalText>>;
}

function document(slug: LegalSlug, rest: Omit<LegalDocument, "slug" | "paths">): LegalDocument {
  return { slug, paths: { en: `/${slug}`, fr: `/fr/${slug}` }, ...rest };
}

/**
 * Every document is pending: the drafts are with the lawyer and are not kept in this public
 * repository (the owner, 2026-12-01). Put the approved text in place of `pending(…)`, with its
 * version, effective date and last update; the launch gate then lets it through.
 */
export const LEGAL_DOCUMENTS: readonly LegalDocument[] = [
  document("terms", {
    meta: {
      en: {
        title: "Terms of Service | Hey Dovo",
        description: "The terms for using Hey Dovo, with version and effective date.",
      },
      fr: {
        title: "Conditions d’utilisation | Hey Dovo",
        description:
          "Les conditions d’utilisation de Hey Dovo, avec leur version et leur date d’entrée en vigueur.",
      },
    },
    text: { en: pending("Terms of Service"), fr: pending("Conditions d’utilisation") },
  }),
  document("privacy", {
    meta: {
      en: {
        title: "Privacy Policy | Hey Dovo",
        description: "What Hey Dovo collects, why, where it is stored, and your choices.",
      },
      fr: {
        title: "Politique de confidentialité | Hey Dovo",
        description: "Ce que Hey Dovo recueille, pourquoi, où c’est conservé, et vos choix.",
      },
    },
    text: { en: pending("Privacy Policy"), fr: pending("Politique de confidentialité") },
  }),
  document("refunds", {
    meta: {
      en: {
        title: "Refunds and cancellations | Hey Dovo",
        description:
          "How refunds and cancellations work for orders and bookings made through Dovo.",
      },
      fr: {
        title: "Remboursements et annulations | Hey Dovo",
        description:
          "Comment fonctionnent les remboursements et les annulations des commandes et des réservations faites avec Dovo.",
      },
    },
    text: {
      en: pending("Refund and Cancellation Policy"),
      fr: pending("Politique de remboursement et d’annulation"),
    },
  }),
  document("vendor-terms", {
    meta: {
      en: {
        title: "Vendor Terms | Hey Dovo",
        description: "Terms for stores and tradespeople who sell through Hey Dovo.",
      },
      fr: {
        title: "Conditions des commerçants | Hey Dovo",
        description:
          "Les conditions pour les commerces et les gens de métier qui vendent avec Hey Dovo.",
      },
    },
    text: { en: pending("Vendor Terms"), fr: pending("Conditions des commerçants") },
  }),
];

/** Where questions about a legal page go while it is under review (an Email Routing forward, D-062). */
export const LEGAL_CONTACT = SUPPORT_EMAIL;

export function legalDocument(slug: LegalSlug): LegalDocument {
  const found = LEGAL_DOCUMENTS.find((d) => d.slug === slug);
  if (found === undefined) throw new Error(`No legal document ${slug}`);
  return found;
}

/**
 * What stands between the legal pages and production (src/config/launch.ts): every page, in each
 * language, needs approved text (D-066: production shows only the lawyer-approved text).
 */
export function legalBlockers(documents: readonly LegalDocument[] = LEGAL_DOCUMENTS): string[] {
  const blockers: string[] = [];
  for (const doc of documents) {
    for (const lang of ["en", "fr"] as const) {
      const problems = legalTextProblems(doc.text[lang]);
      if (problems.length > 0) {
        blockers.push(`legal page not approved: ${doc.slug} (${lang}): ${problems.join(", ")}`);
      }
    }
  }
  return blockers;
}

/** Whether a page may be indexed: approved text in that language. */
export function isPublishable(doc: LegalDocument, lang: Language): boolean {
  return isApproved(doc.text[lang]);
}
