import type { DisplayLocale, Language } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { ChannelId } from "../config/channels";

/** One line of the example order, in integer cents (CLAUDE.md rule 11). */
export interface OrderLine {
  label: string;
  cents: number;
}

/**
 * Dovo's order summary as an RCS rich card (D-155): a photo (an illustration), a bold title, the
 * store line, the items, then (after a hairline) delivery, the service fee and tax, the total
 * computed from every line, the question, and two of the summary's buttons (docs/CONVERSATION.md)
 * under the card.
 */
export interface OrderCard {
  title: string;
  store: string;
  items: readonly OrderLine[];
  fees: readonly OrderLine[];
  totalLabel: string;
  question: string;
  replies: readonly [string, string];
}

/** A message in the example conversation; `status` is the small line under a customer's bubble. */
export type PhoneMessage =
  | { from: "customer"; text: ReactNode; status?: string }
  | { from: "dovo"; text: ReactNode }
  | { from: "dovo"; card: OrderCard }
  | { from: "system"; text: ReactNode };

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
  /**
   * The statement under the hero (D-155): one sentence about what Dovo is, in large type, with a
   * small decorative picture of the dove after "neighbourhood" (groceries) and after the trades
   * (`afterGroceries` and `afterTrades` start right after each picture).
   */
  statement: { lead: string; afterGroceries: string; afterTrades: string };
  /**
   * The example order in an iPhone's Messages, over RCS (D-155): Dovo's name and line, the
   * channel and time above the first message, the conversation, the compose field's placeholder,
   * the photo's alt text, and under the phone the "Example order" badge and the small print.
   */
  thread: {
    name: string;
    subtitle: string;
    badge: string;
    listLabel: string;
    senders: { customer: string; dovo: string };
    channel: string;
    time: string;
    compose: string;
    repliesLabel: string;
    photoAlt: string;
    messages: readonly PhoneMessage[];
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
    /** The cards' button: the visible words, then words only screen readers hear, per card. */
    askLabel: string;
    groceries: { title: string; quote: string; body: string; extra: string; askSuffix: string };
    trades: { title: string; quote: string; body: string; askSuffix: string };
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
}
