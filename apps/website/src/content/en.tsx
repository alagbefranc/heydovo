import type { LandingCopy } from "./types";

/** English landing copy: the owner-approved mockup (Main and Mobile artboards), word for word. */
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
    eyebrow: "Text, WhatsApp or call",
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
  },
  thread: {
    name: "Dovo",
    subtitle: "AI assistant · by text",
    badge: "Example order",
    listLabel: "Example order, as a conversation",
    senders: { customer: "You", dovo: "Dovo" },
    messages: [
      { from: "customer", text: "hey, need jollof stuff for 8 people saturday. delivery pls" },
      {
        from: "dovo",
        receipt: {
          intro: "Here’s the order from a grocer 1.8 km from you:",
          items: [
            { label: "Parboiled rice, 5 kg", cents: 1499 },
            { label: "Tomato paste × 2", cents: 398 },
            { label: "Onions, 2 lb", cents: 249 },
            { label: "Scotch bonnets", cents: 199 },
            { label: "Plantain × 4", cents: 396 },
          ],
          fees: [
            { label: "Delivery, Sat 10–12", cents: 799 },
            { label: "Service fee", cents: 250 },
            { label: "Tax", cents: 136 },
          ],
          totalLabel: "Total, from your wallet",
          question: "Want me to place it?",
        },
      },
      { from: "customer", text: "yes go ahead" },
      {
        from: "dovo",
        text: (
          <>
            Confirm with your PIN on this secure page:{" "}
            <span className="hd-msg__url">heydovo.com/l/7Kq2Xw</span>
          </>
        ),
      },
      { from: "system", text: "PIN entered on heydovo.com" },
      {
        from: "dovo",
        text: "Paid and placed. Delivery Saturday between 10 and 12. I’ll text you when the courier is on the way.",
      },
    ],
    caption: "Amounts are examples, except the $2.50 service fee.",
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
    lead: "Groceries for pickup or delivery.",
    echo: "Repairs and cleaning at home.",
    groceries: {
      title: "Groceries",
      quote: "“garri, yam flour and smoked fish for the weekend”",
      body: "Dovo looks for a grocer near you that carries them and sends you every price and the delivery fee. Once you say yes, a courier brings it, or you pick it up with no delivery fee.",
      extra: "Don’t see your store? Text Dovo its name.",
    },
    trades: {
      title: "Trades",
      quote: "“water’s dripping under the kitchen sink. can someone come tomorrow?”",
      body: "Dovo asks what it needs, or for a photo, then checks plumbers, electricians, handypeople and cleaners registered with Hey Dovo and tells you who can come and when. You see the call-out fee before you book.",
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
          "You top up a prepaid wallet and approve each order with your PIN on a secure heydovo.com page. Or pay once by card through a one-time link.",
      },
      {
        term: "We never ask for your PIN or card in a message",
        detail: "If a text asks for either, it isn’t from Dovo.",
      },
    ],
    footnote:
      "Card payments and wallet top-ups are processed by Stripe. A person from our team can join the same conversation.",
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
    photos: "Photos are illustrative and don’t show Dovo customers, vendors or staff.",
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
  alt: {
    kitchen: "A woman lifts plantains out of a paper grocery bag on her kitchen counter.",
    stove: "A hand sets a phone face down on a kitchen counter beside a pot of tomato stew.",
    sink: "A plumber kneels at an open kitchen cabinet and tightens a pipe fitting with pliers.",
    door: "A courier hands a paper bag of groceries to a man holding his storm door open.",
    counter:
      "Plantains, yams, scotch bonnet peppers, a sack of rice and a bottle of palm oil on a shop counter.",
  },
};
