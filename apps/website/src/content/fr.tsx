import type { LandingCopy } from "./types";

/**
 * The no-break space French puts before ? ! : ; and inside « » (research.md §5.5). U+00A0, not the
 * narrow U+202F: the subset font files have no U+202F glyph (test/fonts.test.ts reads their cmap),
 * so it would fall back to another face.
 */
const T = "\u00A0";

/**
 * French landing copy. The hero and the example order are the mockup's French artboard (HeroFR);
 * the rest is written in French for this build, not machine-translated, and waits for a native
 * check (apps/website/CLAUDE.md, "Open").
 */
export const fr: LandingCopy = {
  lang: "fr",
  htmlLang: "fr-CA",
  meta: {
    // research.md §8.2 as changed by D-070 (local stores for every community), 120 to 160 characters
    title: "Épicerie et réparations par texto | Hey Dovo",
    description:
      "Textez ou appelez un seul numéro. Dovo commande chez les épiceries et commerces spécialisés du quartier et réserve des gens de métier.",
    ogLocale: "fr_CA",
    ogAlternateLocale: "en_CA",
  },
  chrome: {
    skip: "Aller au contenu",
    homeSuffix: ", accueil",
    navLabel: "Principal",
    languageLabel: "Langue",
    cta: "Texter Dovo",
    nav: {
      how: "Comment ça marche",
      ask: "Ce que vous pouvez demander",
      vendors: "Commerces et métiers",
      questions: "Questions",
    },
  },
  hero: {
    lead: "Commandez à votre épicerie de quartier par texto.",
    echo: "Réservez un plombier de la même façon.",
    supportLead: "Textez ou appelez le ",
    supportTail:
      ". Dovo vous envoie d’abord le prix complet, et rien n’est débité avant votre oui et votre NIP.",
    howLink: "Comment ça marche",
    aiLine: "Dovo est un assistant IA. Il parle français et anglais.",
    notes: [
      "Chaque prix et chaque frais dans un seul message, avant tout débit.",
      "Votre NIP se saisit sur une page sécurisée de heydovo.com, jamais dans la conversation.",
    ],
    channels: {
      listLabel: "Pour joindre Dovo",
      labels: { text: "Texto", whatsapp: "WhatsApp", muse: "Muse", call: "Appel" },
      names: {
        text: "Envoyer un texto à Dovo",
        whatsapp: "Écrire à Dovo sur WhatsApp",
        call: "Appel à Dovo au",
      },
    },
  },
  thread: {
    name: "Dovo",
    subtitle: "Assistant IA",
    badge: "Exemple de commande",
    listLabel: "Exemple de commande, en conversation",
    senders: { customer: "Vous", dovo: "Dovo" },
    messages: [
      {
        from: "customer",
        text: `allô, est-ce que je peux avoir du lait, des œufs, du pain, des bananes et un sac de riz, livrés samedi matin${T}?`,
      },
      {
        from: "dovo",
        receipt: {
          intro: `Voici la commande chez une épicerie à 1,8\u00A0km de chez vous${T}:`,
          items: [
            { label: "Lait 2\u00A0%, 4\u00A0L", cents: 629 },
            { label: "Œufs gros, la douzaine", cents: 479 },
            { label: "Pain de blé entier", cents: 349 },
            { label: "Bananes, 1\u00A0kg", cents: 189 },
            { label: "Riz à grains longs, 2\u00A0kg", cents: 599 },
          ],
          fees: [
            { label: "Livraison, sam. 10\u00A0h à 12\u00A0h", cents: 799 },
            { label: "Frais de service", cents: 250 },
            { label: "Taxes", cents: 137 },
          ],
          totalLabel: "Total, du portefeuille",
          question: `Je passe la commande${T}?`,
        },
      },
      { from: "customer", text: "oui vas-y" },
      {
        from: "dovo",
        text: (
          <>
            Confirmez avec votre NIP sur cette page sécurisée{T}:{" "}
            <span className="hd-msg__url">heydovo.com/l/7Kq2Xw</span>
          </>
        ),
      },
      { from: "system", text: "NIP saisi sur heydovo.com" },
      {
        from: "dovo",
        text: "Payé et commandé. Livraison samedi entre 10\u00A0h et 12\u00A0h. Je vous écris quand le livreur est en route.",
      },
    ],
    caption: "Montants donnés à titre d’exemple, sauf les frais de service de 2,50\u00A0$.",
  },
  how: {
    eyebrow: "Comment ça marche",
    title: "Demandez, voyez le prix, approuvez.",
    intro: `Dovo fonctionne dans la messagerie que vous utilisez déjà${T}: SMS, RCS ou WhatsApp. Rien à installer.`,
    steps: [
      {
        title: "Dites ce qu’il vous faut",
        body: "Écrivez-le, envoyez un message vocal ou une photo de votre liste, ou appelez. Dites-le comme vous le diriez, en français ou en anglais.",
      },
      {
        title: "Voyez d’abord le prix complet",
        body: "Dovo répond avec le commerce, chaque article et son prix, la livraison, les frais de service de 2,50\u00A0$, les taxes, le total et l’heure.",
      },
      {
        title: "Dites oui, puis entrez votre NIP",
        body: "Répondez oui avec vos mots et confirmez avec votre NIP sur une page sécurisée de heydovo.com, ou payez une seule fois par carte grâce à un lien. Les nouvelles arrivent par texto jusqu’à la fin.",
      },
    ],
  },
  ask: {
    eyebrow: "Ce que vous pouvez demander",
    lead: "L’épicerie, en cueillette ou livrée.",
    echo: "Les réparations et le ménage à la maison.",
    groceries: {
      title: "Épicerie",
      quote: `«${T}un pot de kimchi et des gâteaux de riz frais de l’épicerie coréenne près de chez moi${T}»`,
      body: "Dovo cherche une épicerie près de chez vous qui les a et vous envoie chaque prix et les frais de livraison. Une fois que vous dites oui, un livreur vous l’apporte, ou vous passez la chercher sans frais de livraison.",
      extra: `Votre épicerie n’y est pas${T}? Textez son nom à Dovo.`,
    },
    trades: {
      title: "Gens de métier",
      quote: `«${T}ça coule sous l’évier de la cuisine. quelqu’un peut passer demain${T}?${T}»`,
      body: "Dovo vous pose les bonnes questions ou demande une photo, puis vérifie les plombiers, électriciens, bricoleurs et entreprises de ménage inscrits chez Hey Dovo, et vous dit qui peut venir et quand. Vous voyez les frais de déplacement avant de réserver.",
    },
  },
  money: {
    eyebrow: "Votre argent",
    lead: "Rien n’est débité",
    echo: "avant votre oui.",
    intro:
      "Dovo est un assistant IA, et il ne peut pas dépenser votre argent de lui-même. Chaque débit demande le résumé, votre oui, et votre NIP ou votre propre paiement par carte.",
    facts: [
      {
        term: "Vous voyez d’abord le prix complet",
        detail:
          "Le commerce, chaque article et son prix, la livraison, les frais de service de 2,50\u00A0$, les taxes et le total, en un seul message.",
      },
      {
        term: "Vous répondez avec vos mots",
        detail: `«${T}oui${T}», «${T}vas-y${T}», «${T}ok, commande${T}». Aucun mot-code à apprendre.`,
      },
      {
        term: "Votre NIP se saisit sur heydovo.com, jamais dans la conversation",
        detail:
          "Vous approvisionnez un portefeuille prépayé et approuvez chaque commande avec votre NIP sur une page sécurisée de heydovo.com. Ou payez une seule fois par carte grâce à un lien à usage unique.",
      },
      {
        term: "Nous ne demandons jamais votre NIP ni votre carte par message",
        detail: "Si un texto vous demande l’un ou l’autre, il ne vient pas de Dovo.",
      },
    ],
    footnote:
      "Les paiements par carte et les recharges du portefeuille sont traités par Stripe. Une personne de notre équipe peut se joindre à la même conversation.",
    refundsLink: "Remboursements et annulations",
  },
  where: {
    title: `Dovo ouvre ville par ville${T}: textez votre code postal pour savoir s’il est déjà offert chez vous.`,
  },
  vendors: {
    eyebrow: "Commerces et métiers",
    lead: "Prenez les commandes par texto.",
    echo: "Gardez votre comptoir tel qu’il est.",
    intro:
      "Pour les épiceries et commerces spécialisés de quartier, de tous horizons, et pour les plombiers, électriciens, bricoleurs et entreprises de ménage. Dovo vous apporte des commandes payées et des travaux réservés par des gens du quartier.",
    points: [
      "Acceptez une commande en répondant avec vos mots, ou dans le tableau de bord.",
      `Ni tablette ni autre application${T}: les commandes arrivent sur le téléphone que vous utilisez déjà.`,
      "La commission est de 5\u00A0% sur les produits et de 8\u00A0% sur les services, sur le sous-total avant taxes.",
      "Les frais et les versements sont expliqués en détail quand votre entreprise s’inscrit.",
    ],
    signUp: "Inscrire votre entreprise",
    terms: "Conditions des commerçants",
  },
  faq: {
    title: "Questions",
    intro: `Autre chose${T}? Textez Dovo pour lui demander.`,
    items: [
      {
        question: `Puis-je commander l’épicerie par texto au Canada${T}?`,
        answer: "Dans les villes où Dovo est ouvert. Textez votre code postal pour vérifier.",
      },
      {
        question: `Dois-je télécharger une application${T}?`,
        answer:
          "Non. Vous textez, utilisez WhatsApp ou appelez, et Dovo répond dans la même conversation.",
      },
      {
        question: `Dovo est-il une personne${T}?`,
        answer:
          "Non. Dovo est un assistant IA et le dit. Une personne de l’équipe Hey Dovo peut se joindre à la même conversation au besoin.",
      },
      {
        question: `Combien ça coûte${T}?`,
        answer:
          "Les prix du commerce, des frais de service de 2,50\u00A0$ par commande et, pour la livraison, les frais du livreur indiqués dans votre résumé. La cueillette n’a pas de frais de livraison. Aucun abonnement.",
      },
      {
        question: `Dovo me demandera-t-il un jour mon NIP ou mon numéro de carte par texto${T}?`,
        answer:
          "Non. Dovo ne demande, ne répète ni ne conserve jamais un NIP, un code ou un numéro de carte dans la conversation. Vous entrez votre NIP seulement sur heydovo.com.",
      },
      {
        question: `Puis-je texter en anglais${T}?`,
        answer: (
          <>
            <span lang="en">Yes.</span> Dovo parle français et anglais, et vous pouvez changer de
            langue à tout moment.
          </>
        ),
      },
    ],
  },
  close: {
    title: "Textez ou appelez Dovo",
    noteWide:
      "Sur un téléphone, ça ouvre vos messages. Sur un ordinateur, vous obtenez un code à balayer avec votre téléphone.",
    notePhone: "Ouvre vos messages, avec un premier message prêt à envoyer.",
  },
  footer: {
    about:
      "Dovo est un assistant IA. Il commande dans les commerces du quartier et réserve des gens de métier par texto, en français et en anglais.",
    dovoLabel: "Dovo",
    vendorsLabel: "Commerces et métiers",
    legalLabel: "Mentions légales",
    otherLanguage: "English",
    signUp: "Inscrire votre entreprise",
    signUpShort: "S’inscrire",
    signIn: "Connexion commerçants",
    vendorTerms: "Conditions des commerçants",
    terms: "Conditions d’utilisation",
    privacy: "Confidentialité",
    refunds: "Remboursements et annulations",
    refundsShort: "Remboursements",
    security: "Sécurité",
    stop: "Textez STOP à tout moment pour ne plus recevoir de messages.",
    photos:
      "Les photos sont des illustrations et ne montrent pas de clients, de commerçants ni d’employés de Dovo.",
  },
  placeholder: "provisoire",
  notFound: {
    title: "Page introuvable | Hey Dovo",
    eyebrow: "Page introuvable",
    lead: "Cette page est introuvable.",
    echo: "Dovo peut quand même vous aider par texto.",
    body: "L’adresse contient peut-être une faute, ou la page a été déplacée.",
    home: "Aller à l’accueil",
  },
  alt: {
    kitchen:
      "Une femme sort des plantains d’un sac d’épicerie en papier sur le comptoir de sa cuisine.",
    market:
      "Un commerçant dépose une botte de bok choy dans un sac en papier sur le comptoir de son magasin.",
    sink: "Une plombière, à genoux devant un meuble de cuisine ouvert, serre un raccord avec une pince.",
    hall: "Un livreur remet un sac d’épicerie en papier à un homme âgé, à la porte de son appartement.",
    dal: "Une épicière verse des lentilles jaunes d’une pelle d’acier dans le plateau d’une balance suspendue, l’autre main sur le comptoir.",
    bakery:
      "Un plateau de brioches et de petits pains croûtés sur un comptoir de boulangerie fariné, avec une pince et des sacs en papier.",
  },
};
