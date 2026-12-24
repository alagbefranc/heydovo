// One page per load, so the language is a module-level value set by the router before render.
export type Lang = "en" | "fr";
export type PageId = "home" | "how" | "stores" | "services" | "safety" | "vendors" | "faq" | "join";
let LANG: Lang = "en";
export const setLang = (l: Lang) => {
  LANG = l;
};
export const lang = () => LANG;
export const t = (en: string, fr: string) => (LANG === "fr" ? fr : en);

export const ORIGIN = "https://heydovo.com";
export const PATHS: Record<PageId, Record<Lang, string>> = {
  home: { en: "/", fr: "/fr/" },
  how: { en: "/how-it-works", fr: "/fr/comment-ca-marche" },
  stores: { en: "/stores", fr: "/fr/commerces" },
  services: { en: "/home-services", fr: "/fr/services-a-domicile" },
  safety: { en: "/safety", fr: "/fr/securite" },
  vendors: { en: "/vendors", fr: "/fr/commercants" },
  faq: { en: "/faq", fr: "/fr/faq" },
  join: { en: "/early-access", fr: "/fr/acces-anticipe" },
};
export const href = (id: PageId, l: Lang = LANG) => PATHS[id][l];

/* old routes kept working (the Worker also answers them with a 301) */
export const OLD: Record<string, string> = {
  "/groceries": "/stores",
  "/fr/epicerie": "/fr/commerces",
};

export function resolve(pathname: string): { id: PageId; lang: Lang } | null {
  let p = pathname.replace(/\/index\.html$/, "").replace(/\/+$/, "") || "/";
  p = OLD[p] ?? p;
  for (const id of Object.keys(PATHS) as PageId[]) {
    for (const l of ["en", "fr"] as Lang[]) {
      const q = PATHS[id][l].replace(/\/+$/, "") || "/";
      if (q === p) return { id, lang: l };
    }
  }
  return null;
}

/* Titles <= 60 chars, descriptions <= 160, from the Treg / DataForSEO Canada keyword pull v3 (comps/landing/seo/v3). */
export const SEO: Record<PageId, Record<Lang, { title: string; description: string }>> = {
  home: {
    en: {
      title: "Hey Dovo: local stores and home services, by text",
      description:
        "Text one number for groceries from local stores, or a plumber, electrician, handyman or cleaner near you. One quote, a flat $2.50 fee, no app. Coming soon.",
    },
    fr: {
      title: "Hey Dovo : commerces locaux et services à domicile",
      description:
        "Un seul numéro pour l’épicerie de vos commerces locaux, un plombier, un électricien, un homme à tout faire ou le ménage. Un devis, 2,50 $ de frais, sans appli.",
    },
  },
  how: {
    en: {
      title: "How Hey Dovo works: order by text, WhatsApp or call",
      description:
        "No app. Message Dovo by text, RCS, WhatsApp, a call or Meta Muse. Dovo finds the nearest store or trade, sends one clear quote and waits for your YES.",
    },
    fr: {
      title: "Comment ça marche : commandez par texto ou WhatsApp",
      description:
        "Aucune appli. Écrivez à Dovo par texto, RCS, WhatsApp, appel ou Meta Muse. Il trouve le commerce ou le métier le plus proche et attend votre OUI.",
    },
  },
  stores: {
    en: {
      title: "Local grocery delivery from stores near you | Hey Dovo",
      description:
        "Groceries from local stores that aren’t on Uber Eats or DoorDash: African, Caribbean and Asian grocers, halal butchers, bakeries. Tracked by text.",
    },
    fr: {
      title: "Livraison d’épicerie de vos commerces locaux | Hey Dovo",
      description:
        "L’épicerie de vos commerces de quartier absents d’Uber Eats et de DoorDash : épicerie africaine, antillaise, asiatique, boucherie halal, boulangerie.",
    },
  },
  services: {
    en: {
      title: "Plumber, electrician, handyman or cleaner near me | Hey Dovo",
      description:
        "Describe the job or send a photo. Dovo sends the 2–3 nearest licensed, insured plumbers, electricians, handypeople or cleaners, with prices.",
    },
    fr: {
      title: "Plombier, électricien, homme à tout faire, ménage | Hey Dovo",
      description:
        "Décrivez le travail ou envoyez une photo. Dovo propose les 2 ou 3 plombiers, électriciens, hommes à tout faire ou entreprises de ménage les plus proches.",
    },
  },
  safety: {
    en: {
      title: "Safety & payments: wallet, pay links and PIN | Hey Dovo",
      description:
        "Pay from a prepaid wallet with your PIN, or by a one-time link with card, Apple Pay or Google Pay. Vendors never see your card or number. Data stays in Canada.",
    },
    fr: {
      title: "Sécurité et paiements : portefeuille, lien, NIP | Hey Dovo",
      description:
        "Payez du portefeuille prépayé avec votre NIP, ou par lien unique : carte, Apple Pay ou Google Pay. Les commerçants ne voient ni carte ni numéro.",
    },
  },
  vendors: {
    en: {
      title: "For local stores and trades: 5–8% commission | Hey Dovo",
      description:
        "Independent stores and trades get paid orders and jobs by text. 5% on products, 8% on services, against 15–30% on big apps. Light Android web app.",
    },
    fr: {
      title: "Commerces et métiers locaux : 5 à 8 % de commission",
      description:
        "Commerces indépendants et métiers : des commandes et travaux déjà payés, par texto. 5 % sur les produits, 8 % sur les services, contre 15 à 30 % ailleurs.",
    },
  },
  faq: {
    en: {
      title: "Hey Dovo FAQ: fees, payments, channels and French",
      description:
        "What Hey Dovo costs, how stores and trades are chosen, how the wallet, pay links and PIN work, which channels you can use, and how vendors join.",
    },
    fr: {
      title: "FAQ Hey Dovo : frais, paiements, canaux et français",
      description:
        "Les frais, le choix des commerces et métiers, le portefeuille, les liens de paiement, le NIP, les canaux et l’inscription des commerçants.",
    },
  },
  join: {
    en: {
      title: "Join the Hey Dovo waitlist: early access in Canada",
      description:
        "Free to join and no card needed. Households hear first when Dovo reaches their city; stores and trades get set up before customers arrive.",
    },
    fr: {
      title: "Liste d’attente Hey Dovo : accès anticipé au Canada",
      description:
        "Gratuit et sans carte. Les ménages sont avertis dès que Dovo arrive dans leur ville; les commerces et métiers sont configurés avant les clients.",
    },
  },
};
