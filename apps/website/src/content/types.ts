import type { DisplayLocale, Language, ThreadMessage } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { ChannelId } from "../config/channels";

/** Everything the landing page prints in one language. EN and FR are written separately (§5.5). */
export interface LandingCopy {
  lang: Language;
  htmlLang: DisplayLocale;
  meta: {
    title: string;
    description: string;
    ogLocale: "en_CA" | "fr_CA";
    ogAlternateLocale: "en_CA" | "fr_CA";
  };
  chrome: {
    skip: string;
    homeSuffix: string;
    navLabel: string;
    languageLabel: string;
    cta: string;
    nav: { how: string; ask: string; vendors: string; questions: string };
  };
  hero: {
    lead: string;
    echo: string;
    /** The support sentence, around Dovo's number (rendered from config, src/components/Placeholder.tsx). */
    supportLead: string;
    supportTail: string;
    howLink: string;
    aiLine: string;
    /** The two annotations beside the thread on wide screens. */
    notes: readonly [string, string];
    /**
     * The channel row under the actions (docs/design/website/channels-v1.md §1, D-071): the list's
     * name, each channel's visible word (the brand names exactly as written by their owners), and
     * the links' accessible names, each containing its visible word (WCAG 2.5.3); the call's is
     * followed by Dovo's number. Muse is not a link yet.
     */
    channels: {
      listLabel: string;
      labels: Readonly<Record<ChannelId, string>>;
      names: { text: string; whatsapp: string; call: string };
    };
  };
  thread: {
    name: string;
    subtitle: string;
    badge: string;
    listLabel: string;
    senders: { customer: string; dovo: string };
    messages: readonly ThreadMessage[];
    caption: string;
  };
  how: {
    eyebrow: string;
    title: string;
    intro: string;
    steps: readonly { title: string; body: string }[];
  };
  ask: {
    eyebrow: string;
    lead: string;
    echo: string;
    groceries: { title: string; quote: string; body: string; extra: string };
    trades: { title: string; quote: string; body: string };
  };
  money: {
    eyebrow: string;
    lead: string;
    echo: string;
    intro: string;
    facts: readonly { term: string; detail: ReactNode }[];
    footnote: string;
    refundsLink: string;
  };
  where: { title: string };
  vendors: {
    eyebrow: string;
    lead: string;
    echo: string;
    intro: string;
    points: readonly string[];
    signUp: string;
    terms: string;
  };
  faq: {
    title: string;
    intro: string;
    items: readonly { question: string; answer: ReactNode }[];
  };
  close: { title: string; noteWide: string; notePhone: string };
  footer: {
    about: string;
    dovoLabel: string;
    vendorsLabel: string;
    legalLabel: string;
    otherLanguage: string;
    signUp: string;
    signUpShort: string;
    signIn: string;
    vendorTerms: string;
    terms: string;
    privacy: string;
    refunds: string;
    refundsShort: string;
    security: string;
    stop: string;
    photos: string;
  };
  /** The visible marker beside a value that is still a placeholder (src/config/site.ts). */
  placeholder: string;
  /** The 404 page. */
  notFound: {
    title: string;
    eyebrow: string;
    lead: string;
    echo: string;
    body: string;
    home: string;
  };
  /**
   * One sentence per photograph, in this language (research.md §8.6): the scene, never "our
   * customer", a vendor or a name (D-065). The line drawings are decorative and have none.
   */
  alt: {
    kitchen: string;
    market: string;
    sink: string;
    hall: string;
    dal: string;
    bakery: string;
  };
}
