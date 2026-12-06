import type { LandingCopy } from "./types";

/**
 * English landing copy: the owner-approved mockup (Main and Mobile artboards), word for word, except
 * where later decisions changed it (apps/website/CLAUDE.md, "How it is built").
 */
export const en: LandingCopy = {
  lang: "en",
  htmlLang: "en-CA",
  meta: {
    // research.md §8.2
    title: "Order groceries and book trades by text | Hey Dovo",
    description:
      "Text or call one number. Dovo orders from the grocers and specialty stores in your neighbourhood and books plumbers and electricians. You approve every charge.",
    ogLocale: "en_CA",
    ogAlternateLocale: "fr_CA",
  },
  chrome: {
    skip: "Skip to content",
    homeSuffix: ", home",
    navLabel: "Main",
    languageLabel: "Language",
    cta: "Text Dovo",
    nav: {
      how: "How it works",
      ask: "What you can ask",
      vendors: "For stores and trades",
      questions: "Questions",
    },
  },
  hero: {
    lead: "Order from your local store by text.",
    echo: "Book a plumber the same way.",
    supportLead: "Text or call ",
    supportTail:
      ". Dovo sends you the full price first, and nothing is charged until you say yes and enter your PIN.",
    howLink: "How it works",
    aiLine: "Dovo is an AI assistant. It speaks English and French.",
    notes: [
      "Every price and fee in one message, before anything is charged.",
      "Your PIN goes into a secure page on heydovo.com, never into the chat.",
    ],
    channels: {
      listLabel: "Ways to reach Dovo",
      labels: { text: "Text", whatsapp: "WhatsApp", muse: "Muse", call: "Call" },
      names: { text: "Text Dovo", whatsapp: "Message Dovo on WhatsApp", call: "Call Dovo at" },
    },
  },
  statement: {
    lead: "Dovo is an AI assistant you text like a friend. It orders from the grocers and specialty stores in your neighbourhood",
    afterGroceries: ", books the plumber, electrician or cleaner you need",
    afterTrades: ", and answers in English or French.",
  },
  thread: {
    name: "Dovo",
    subtitle: "AI assistant",
    badge: "Example order",
    listLabel: "Example order, as a conversation",
    senders: { customer: "You", dovo: "Dovo" },
    channel: "Text Message • RCS",
    time: "Today 9:41 AM",
    compose: "Text Message • RCS",
    repliesLabel: "Suggested replies",
    photoAlt: "Fresh bread rolls and sweet buns on a bakery tray",
    messages: [
      {
        from: "customer",
        text: "hi, can I get milk, eggs, bread, bananas and a bag of rice delivered saturday morning?",
      },
      {
        from: "dovo",
        card: {
          title: "Your order",
          store: "From a grocer 1.8\u00A0km from you",
          // An everyday order (docs/design/website/images-v2.md §3). Basic groceries are zero-rated,
          // so tax is on the two fees only, 13%, rounded half up on each line
          // (docs/ALGORITHMS.md): 799 → 104 and 250 → 33, so 137.
          items: [
            { label: "Milk, 2%, 4\u00A0L", cents: 629 },
            { label: "Eggs, large, dozen", cents: 479 },
            { label: "Whole wheat bread", cents: 349 },
            { label: "Bananas, 1\u00A0kg", cents: 189 },
            { label: "Long-grain rice, 2\u00A0kg", cents: 599 },
          ],
          fees: [
            { label: "Delivery, Sat 10–12", cents: 799 },
            { label: "Service fee", cents: 250 },
            { label: "Tax", cents: 137 },
          ],
          totalLabel: "Total, on your saved card",
          question: "Want me to place it?",
          replies: ["Place order", "Change"],
        },
      },
      { from: "customer", text: "yes go ahead", status: "Delivered" },
      {
        from: "dovo",
        text: (
          <>
            Confirm with your PIN on this secure page:{" "}
            <span className="ios-msg__link">heydovo.com/l/7Kq2Xw</span>
          </>
        ),
      },
      { from: "system", text: "PIN entered on heydovo.com" },
      {
        from: "dovo",
        text: "Order placed. Delivery Saturday between 10 and 12. I’ll text you when the courier is on the way.",
      },
    ],
    caption: "Amounts are examples, except the $2.50 service fee. The photo is an illustration.",
  },
  how: {
    eyebrow: "How it works",
    title: "Ask, see the price, approve.",
    intro:
      "Dovo works in the chat you already use: SMS, RCS or WhatsApp. There’s nothing to install.",
    steps: [
      {
        title: "Say what you need",
        body: "Text it, send a voice note or a photo of your list, or call. Write it the way you’d say it, in English or French.",
      },
      {
        title: "See the whole price first",
        body: "Dovo replies with the store, every item and its price, delivery, the $2.50 service fee, tax, the total and the time.",
      },
      {
        title: "Say yes, then enter your PIN",
        body: "Reply yes in your own words and confirm with your PIN on a secure heydovo.com page, or pay once by card through a link. Updates come by text until it’s done.",
      },
    ],
  },
  ask: {
    eyebrow: "What you can ask",
    askLabel: "Ask Dovo",
    lead: "Groceries for pickup or delivery.",
    echo: "Repairs and cleaning at home.",
    groceries: {
      title: "Groceries",
      quote: "“a jar of kimchi and fresh rice cakes from the Korean grocer near me”",
      body: "Dovo looks for a grocer near you that carries them and sends you every price and the delivery fee. Once you say yes, a courier brings it, or you pick it up with no delivery fee.",
      extra: "Don’t see your store? Text Dovo its name.",
      askSuffix: " for groceries",
    },
    trades: {
      title: "Trades",
      quote: "“water’s dripping under the kitchen sink. can someone come tomorrow?”",
      body: "Dovo asks what it needs, or for a photo, then checks plumbers, electricians, handypeople and cleaners registered with Hey Dovo and tells you who can come and when. You see the call-out fee before you book.",
      askSuffix: " to book a trade",
    },
  },
  money: {
    eyebrow: "Your money",
    lead: "Nothing is charged",
    echo: "until you say yes.",
    intro:
      "Dovo is an AI assistant, and it can’t spend your money on its own. Every charge needs the summary, your yes, and your PIN or your own card payment.",
    facts: [
      {
        term: "You see the whole price first",
        detail:
          "The store, each item and its price, delivery, the $2.50 service fee, tax and the total, in one message.",
      },
      {
        term: "You answer in your own words",
        detail: "“yes”, “go ahead”, “ok place it”. There’s no code word to learn.",
      },
      {
        term: "Your PIN goes into heydovo.com, never the chat",
        detail:
          "Your PIN, on a secure heydovo.com page, approves a hold on your saved card, kept by Stripe; the card is charged when the order is fulfilled. Or pay once by card through a one-time link.",
      },
      {
        term: "We never ask for your PIN or card in a message",
        detail: "If a text asks for either, it isn’t from Dovo.",
      },
    ],
    footnote:
      "Card payments are processed by Stripe. A person from our team can join the same conversation.",
    refundsLink: "Refunds and cancellations",
  },
  where: {
    title:
      "Dovo is opening city by city: text your postal code and it will tell you whether it serves you yet.",
  },
  vendors: {
    eyebrow: "For stores and trades",
    lead: "Take orders by text.",
    echo: "Keep your counter the way it is.",
    intro:
      "For neighbourhood grocers and specialty stores of every kind, and for plumbers, electricians, handypeople and cleaners. Dovo brings you paid orders and booked jobs from people nearby.",
    points: [
      "Accept an order by replying in your own words, or in the dashboard.",
      "No tablet and no extra app: orders come to the phone you already use.",
      "Commission is 5% on products and 8% on services, on the pre-tax subtotal.",
      "Fees and payouts are explained in full when your business applies.",
    ],
    signUp: "Sign up your business",
    terms: "Vendor terms",
  },
  faq: {
    title: "Questions",
    intro: "Something else? Text Dovo and ask.",
    items: [
      {
        question: "Can I order groceries by text in Canada?",
        answer: "In the cities where Dovo is open. Text your postal code to check.",
      },
      {
        question: "Do I need to download an app?",
        answer: "No. You text, use WhatsApp or call, and Dovo replies in the same chat.",
      },
      {
        question: "Is Dovo a person?",
        answer:
          "No. Dovo is an AI assistant and says so. A person from the Hey Dovo team can join the same conversation when you need one.",
      },
      {
        question: "What does it cost?",
        answer:
          "The store’s prices, a $2.50 service fee per order and, for delivery, the courier fee shown in your summary. Pickup has no delivery fee. There’s no subscription.",
      },
      {
        question: "Will Dovo ever ask for my PIN or card number by text?",
        answer:
          "No. Dovo never asks for, repeats or stores a PIN, a code or a card number in the chat. You enter your PIN only on heydovo.com.",
      },
      {
        question: "Can I text in French?",
        answer: (
          <>
            <span lang="fr">Oui.</span> Dovo speaks English and French, and you can switch at any
            time.
          </>
        ),
      },
    ],
  },
  close: {
    title: "Text or call Dovo",
    noteWide:
      "On a phone it opens your messages. On a computer you get a code to scan with your phone.",
    notePhone: "Opens your messages, with a first message ready to send.",
  },
  footer: {
    about:
      "Dovo is an AI assistant. It orders from local stores and books trades by text, in English and French.",
    dovoLabel: "Dovo",
    vendorsLabel: "Stores and trades",
    legalLabel: "Legal",
    otherLanguage: "Français",
    signUp: "Sign up your business",
    signUpShort: "Sign up",
    signIn: "Vendor sign-in",
    vendorTerms: "Vendor terms",
    terms: "Terms of service",
    privacy: "Privacy",
    refunds: "Refunds and cancellations",
    refundsShort: "Refunds",
    security: "Security",
    stop: "Text STOP at any time to stop messages.",
  },
  placeholder: "placeholder",
  notFound: {
    title: "Page not found | Hey Dovo",
    eyebrow: "Page not found",
    lead: "We can’t find that page.",
    echo: "Dovo can still help by text.",
    body: "The address may be mistyped, or the page has moved.",
    home: "Go to the home page",
  },
};
