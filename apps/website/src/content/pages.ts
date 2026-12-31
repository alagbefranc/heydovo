import type { Language } from "@heydovo/ui";

/**
 * Copy for the pages built in step 4 part 2: `/start`, the legal pages' frame and the security
 * disclosure note, in English and French. English `/start` is the owner-approved mockup's
 * (artboard 3, "/start, mobile 390") word for word on phones, and research.md §5.2 on desktop; the
 * French was written for this build and waits for a native check [CONFIRM], like the landing page's.
 */

/**
 * The no-break space French puts before ? ! : ; and inside « » (research.md §5.5). U+00A0, not the
 * narrow U+202F: the subset font files have no U+202F glyph (test/fonts.test.ts reads their cmap),
 * so it would fall back to another face.
 */
const T = "\u00A0";

export interface StartCopy {
  meta: { title: string; description: string };
  eyebrow: string;
  phone: { lead: string; echo: string; intro: string };
  desktop: { lead: string; echo: string; intro: string; qrAlt: string; whatsapp: string };
  openMessages: string;
  openWhatsApp: string;
  /** The status line under the buttons, before and after a tap (research.md §5.2 "States"). */
  ready: string;
  retry: string;
  orTextOrCall: string;
  copy: string;
  /** The copy button's accessible name: stable, and it starts with the visible word (WCAG 2.5.3). */
  copyName: string;
  /** Announced (aria-live) and shown after a tap on Copy: done, or what to do instead. */
  copied: string;
  copyFallback: string;
  call: string;
  /** "Dovo is an AI assistant. Message and data rates may apply. Text STOP …" [CONFIRM carrier wording]. */
  smallPrint: string;
  terms: string;
  privacy: string;
  /** The other language's name, for the header's language link. */
  otherLanguage: string;
}

export interface LegalUiCopy {
  eyebrow: string;
  version: string;
  /** The version row while the approved text has not arrived. */
  underReview: string;
  effective: string;
  notInEffect: string;
  lastUpdated: string;
  /** "DRAFT, not in effect" (D-066), saying the approved text will appear here. */
  banner: { title: string; body: string };
  contents: string;
  earlierVersions: string;
  questions: string;
}

export interface SecurityCopy {
  meta: { title: string; description: string };
  eyebrow: string;
  title: string;
  lead: string;
  sections: readonly { heading: string; paragraphs: readonly string[] }[];
  machineReadable: string;
}

export interface StopCopy {
  meta: { title: string; description: string };
  eyebrow: string;
  title: string;
  /** Each has the word START once, printed bold. */
  lead: string;
  button: string;
  buttonNote: string;
  /** Before Dovo's number, on every device: a computer has no button. */
  number: string;
  sections: readonly { heading: string; paragraphs: readonly string[] }[];
  person: { heading: string; text: string };
  store: { heading: string; text: string; link: string };
}

export const START: Readonly<Record<Language, StartCopy>> = {
  en: {
    meta: {
      title: "Text Dovo: start a conversation | Hey Dovo",
      description: "Open a chat with Dovo by SMS, RCS or WhatsApp. No app to install.",
    },
    eyebrow: "No app to install",
    phone: {
      lead: "Start a chat with Dovo",
      echo: "in the app you already use.",
      intro: "Pick the app you use. Dovo replies in the same chat.",
    },
    desktop: {
      lead: "Text Dovo",
      echo: "from your phone.",
      intro:
        "Point your phone’s camera at the code. It opens this page on your phone, and one tap there opens your messages with your first message ready to send.",
      qrAlt: "QR code that opens a chat with Dovo on your phone.",
      whatsapp: "Open WhatsApp on this computer",
    },
    openMessages: "Open Messages",
    openWhatsApp: "Open WhatsApp",
    ready: "Your first message is ready to send.",
    retry: "Didn’t open? Tap again, or text the number below yourself.",
    orTextOrCall: "Or text or call",
    copy: "Copy",
    copyName: "Copy the number",
    copied: "Copied",
    copyFallback: "Select the number above to copy it.",
    call: "Call",
    smallPrint:
      "Dovo is an AI assistant. Message and data rates may apply. Text STOP at any time to stop messages.",
    terms: "Terms",
    privacy: "Privacy",
    otherLanguage: "Français",
  },
  fr: {
    meta: {
      title: `Texter Dovo${T}: commencer une conversation | Hey Dovo`,
      description: "Écrivez à Dovo par texto, RCS ou WhatsApp. Aucune appli à installer.",
    },
    eyebrow: "Aucune appli à installer",
    phone: {
      lead: "Écrivez à Dovo",
      echo: "dans l’appli que vous utilisez déjà.",
      intro: "Choisissez votre appli. Dovo vous répond dans la même conversation.",
    },
    desktop: {
      lead: "Textez Dovo",
      echo: "depuis votre téléphone.",
      intro:
        "Pointez l’appareil photo de votre téléphone vers le code. Il ouvre cette page sur votre téléphone, et une touche y ouvre vos messages avec votre premier message prêt à envoyer.",
      qrAlt: "Code QR qui ouvre une conversation avec Dovo sur votre téléphone.",
      whatsapp: "Ouvrir WhatsApp sur cet ordinateur",
    },
    openMessages: "Ouvrir Messages",
    openWhatsApp: "Ouvrir WhatsApp",
    ready: "Votre premier message est prêt à envoyer.",
    retry: `Rien ne s’est ouvert${T}? Touchez de nouveau, ou textez vous-même le numéro ci-dessous.`,
    orTextOrCall: "Ou textez ou appelez",
    copy: "Copier",
    copyName: "Copier le numéro",
    copied: "Copié",
    copyFallback: "Sélectionnez le numéro ci-dessus pour le copier.",
    call: "Appeler",
    smallPrint:
      "Dovo est un assistant IA. Des frais de messagerie et de données peuvent s’appliquer. Textez STOP à tout moment pour ne plus recevoir de messages.",
    terms: "Conditions",
    privacy: "Confidentialité",
    otherLanguage: "English",
  },
};

export const LEGAL_UI: Readonly<Record<Language, LegalUiCopy>> = {
  en: {
    eyebrow: "Legal",
    version: "Version",
    underReview: "Under legal review",
    effective: "Effective",
    notInEffect: "Not in effect",
    lastUpdated: "Last updated",
    banner: {
      title: "DRAFT, not in effect",
      body: "This page is under legal review. The approved text, with its version and effective date, will appear here before Hey Dovo launches.",
    },
    contents: "Contents",
    earlierVersions: "Earlier versions",
    questions: "Questions about this page:",
  },
  fr: {
    eyebrow: "Juridique",
    version: "Version",
    underReview: "En cours de revue juridique",
    effective: "En vigueur le",
    notInEffect: "Pas en vigueur",
    lastUpdated: "Mise à jour",
    banner: {
      title: "ÉBAUCHE, pas en vigueur",
      body: "Cette page est en cours de revue juridique. Le texte approuvé, avec sa version et sa date d’entrée en vigueur, sera publié ici avant le lancement de Hey Dovo.",
    },
    contents: "Sommaire",
    earlierVersions: "Versions précédentes",
    questions: `Des questions sur cette page${T}:`,
  },
};

export const SECURITY: Readonly<Record<Language, SecurityCopy>> = {
  en: {
    meta: {
      title: "Reporting a security problem | Hey Dovo",
      description:
        "How to tell Hey Dovo about a security problem in its website, secure pages or messaging, and what to include.",
    },
    eyebrow: "Security",
    title: "Reporting a security problem",
    lead: "If you think you have found a security problem in Hey Dovo, please email security@heydovo.com.",
    sections: [
      {
        heading: "What it covers",
        paragraphs: [
          "This website, the secure pages on heydovo.com where people enter their PIN or pay, the vendor and staff portals, and Dovo’s messages and calls.",
        ],
      },
      {
        heading: "What to send",
        paragraphs: [
          "What you found, where, and the steps to see it again. Please leave out anyone else’s personal information, and never send a real PIN, code or card number.",
        ],
      },
      {
        heading: "While you look",
        paragraphs: [
          "Test only with your own phone number and account. Do not read, change or delete other people’s information, do not slow down or interrupt the service, and do not contact our customers, stores, tradespeople or staff.",
          "Please give us a reasonable time to fix a problem before you tell anyone else about it.",
        ],
      },
      {
        heading: "What we do",
        paragraphs: [
          "A person reads every report sent to this address. We do not run a paid bug bounty.",
        ],
      },
    ],
    machineReadable: "The same contact, for tools: /.well-known/security.txt (RFC 9116).",
  },
  fr: {
    meta: {
      title: "Signaler un problème de sécurité | Hey Dovo",
      description:
        "Comment signaler à Hey Dovo un problème de sécurité dans son site, ses pages sécurisées ou sa messagerie, et quoi inclure.",
    },
    eyebrow: "Sécurité",
    title: "Signaler un problème de sécurité",
    lead: "Si vous pensez avoir trouvé un problème de sécurité chez Hey Dovo, écrivez à security@heydovo.com.",
    sections: [
      {
        heading: "Ce qui est couvert",
        paragraphs: [
          "Ce site, les pages sécurisées de heydovo.com où l’on entre son NIP ou paie, les portails des commerçants et du personnel, ainsi que les messages et les appels de Dovo.",
        ],
      },
      {
        heading: "Quoi envoyer",
        paragraphs: [
          "Ce que vous avez trouvé, où, et les étapes pour le reproduire. N’incluez pas les renseignements personnels d’autres personnes, et n’envoyez jamais un vrai NIP, un code ou un numéro de carte.",
        ],
      },
      {
        heading: "Pendant vos recherches",
        paragraphs: [
          "Faites vos essais seulement avec votre propre numéro et votre propre compte. Ne consultez, ne modifiez ni ne supprimez les renseignements d’autres personnes, ne ralentissez ni n’interrompez le service, et ne contactez pas nos clients, commerces, gens de métier ou employés.",
          "Laissez-nous un délai raisonnable pour corriger un problème avant d’en parler à qui que ce soit.",
        ],
      },
      {
        heading: "Ce que nous faisons",
        paragraphs: [
          "Une personne lit chaque signalement envoyé à cette adresse. Nous n’offrons pas de prime aux bogues.",
        ],
      },
    ],
    machineReadable: `Le même contact, pour les outils${T}: /.well-known/security.txt (RFC 9116).`,
  },
};

/**
 * `/stop` (D-111 item 3): what the reply to STOP links to. START is the only word that brings the
 * texts back, in French too (D-114), and a lone CANCEL, END or QUIT is a STOP (D-059).
 */
export const STOP: Readonly<Record<Language, StopCopy>> = {
  en: {
    meta: {
      title: "Stopping and starting texts | Hey Dovo",
      description:
        "How to get texts from Dovo again after you sent STOP, what STOP does, and how to reach a person.",
    },
    eyebrow: "Texts from Dovo",
    title: "Stopping and starting texts",
    lead: "If you texted STOP, Dovo no longer texts you. To come back, text START to the same number.",
    button: "Text START",
    buttonNote: "It opens your messages with START ready to send.",
    number: "Dovo’s number:",
    sections: [
      {
        heading: "Didn’t mean to stop?",
        paragraphs: [
          "A text that says only CANCEL, END, QUIT or UNSUBSCRIBE counts as STOP too. Text START, then tell Dovo in your own words what you want to cancel or change.",
        ],
      },
      {
        heading: "What STOP does",
        paragraphs: [
          "Dovo sends nothing more to your number, not even news about an order. An order waiting for your answer is cancelled. An order you already approved goes ahead.",
        ],
      },
      {
        heading: "What START does",
        paragraphs: [
          "START brings the texts back. A cancelled order does not come back with it: ask Dovo for it again.",
        ],
      },
      {
        heading: "Your information",
        paragraphs: [
          "STOP does not close your account or erase what we keep about you. To ask for either, email us at the address below.",
        ],
      },
    ],
    person: {
      heading: "Talk to a person",
      text: "Email support@heydovo.com. Never put a PIN, a code or a card number in an email.",
    },
    store: {
      heading: "If you run a store with Dovo",
      text: "The same words stop the order texts to your phone. Your orders are still in your store dashboard.",
      link: "Open your store dashboard",
    },
  },
  fr: {
    meta: {
      title: "Arrêter et reprendre les textos | Hey Dovo",
      description:
        "Comment recevoir de nouveau les textos de Dovo après avoir envoyé STOP, ce que fait STOP et comment joindre une personne.",
    },
    eyebrow: "Les textos de Dovo",
    title: "Arrêter et reprendre les textos",
    lead: "Si vous avez texté STOP ou ARRÊT, Dovo ne vous texte plus. Pour revenir, textez START au même numéro.",
    button: "Texter START",
    buttonNote: "Vos messages s’ouvrent avec START prêt à envoyer.",
    number: `Le numéro de Dovo${T}:`,
    sections: [
      {
        heading: `Vous ne vouliez pas arrêter${T}?`,
        paragraphs: [
          "Un texto qui dit seulement CANCEL, END, QUIT ou UNSUBSCRIBE compte aussi comme STOP. Textez START, puis dites à Dovo, dans vos propres mots, ce que vous voulez annuler ou changer.",
        ],
      },
      {
        heading: "Ce que fait STOP",
        paragraphs: [
          "Dovo n’envoie plus rien à votre numéro, pas même des nouvelles d’une commande. Une commande qui attend votre réponse est annulée. Une commande déjà approuvée suit son cours.",
        ],
      },
      {
        heading: "Ce que fait START",
        paragraphs: [
          `START fait revenir les textos. Le mot est le même en français${T}: «${T}Reprendre${T}» ne fonctionne pas. Une commande annulée ne revient pas avec lui${T}: redemandez-la à Dovo.`,
        ],
      },
      {
        heading: "Vos renseignements",
        paragraphs: [
          "STOP ne ferme pas votre compte et n’efface pas ce que nous gardons à votre sujet. Pour demander l’un ou l’autre, écrivez-nous à l’adresse ci-dessous.",
        ],
      },
    ],
    person: {
      heading: "Parler à une personne",
      text: "Écrivez à support@heydovo.com. Ne mettez jamais un NIP, un code ou un numéro de carte dans un courriel.",
    },
    store: {
      heading: "Si vous tenez un commerce avec Dovo",
      text: "Les mêmes mots arrêtent les textos de commandes envoyés à votre téléphone. Vos commandes restent dans votre tableau de bord.",
      link: "Ouvrir votre tableau de bord",
    },
  },
};
