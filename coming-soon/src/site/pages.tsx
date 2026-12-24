/* The eight Hey Dovo pages (EN + FR via t()). Each page: SEO head, hero, channel strip, one product moment. */
import { Text } from "@astryxdesign/core/Text";
import { Icon } from "@astryxdesign/core/Icon";
import { Button } from "@astryxdesign/core/Button";
import {
  IChat,
  IStore,
  ITruck,
  IWallet,
  IMoneySafe,
  IAiChat,
  IStoreLoc,
  IPayout,
  IBasket,
  ICheck,
  ILang,
  ITap,
  IBulb,
  IClean,
  ILock,
  IIncognito,
  ICalendar,
  ICamera,
  IUpload,
  IStar,
  ITeam,
  IAnalytics,
  IDelivered,
  IPassword,
  IPin,
  IUserShield,
  IPhone,
  IMsgLock,
  IWrench,
} from "../icons";
import { t, href, type PageId } from "./i18n";
import {
  Head,
  Hero,
  ChannelStrip,
  Cols,
  Showcase,
  Half,
  Pledge,
  Faq,
  Lead,
  Closing,
  Footer,
  WaitlistForm,
  GroceryChat,
  TradesChat,
  TrackCard,
  PinCard,
  PayLinkCard,
  VendorCard,
  AskChat,
  Tile,
  PhotoArt,
  type QA,
} from "./parts";

/* ---------- shared FAQ answers (used on pages + FAQPage JSON-LD) ---------- */
const F = {
  cost: (): QA => [
    t("What does Hey Dovo cost?", "Combien coûte Hey Dovo?"),
    t(
      "No app fee and no subscription. You pay the store's or the trade's price, delivery at cost, and a flat $2.50 service fee per order, all shown in one summary before you say YES. The waitlist is free.",
      "Aucuns frais d’appli ni abonnement. Vous payez le prix du commerce ou du métier, la livraison au coût réel et 2,50 $ de frais de service fixes par commande, tous affichés avant votre OUI. La liste d’attente est gratuite.",
    ),
  ],
  cities: (): QA => [
    t("Where does Dovo open first?", "Où Dovo ouvre-t-il d’abord?"),
    t(
      "In one launch city first, then across Canada. Join the waitlist with your city so we know where people are waiting.",
      "Dans une première ville, puis partout au Canada. Inscrivez-vous avec votre ville pour qu’on sache où l’on vous attend.",
    ),
  ],
  person: (): QA => [
    t("Is Dovo a person?", "Dovo est-il une personne?"),
    t(
      "Dovo is an AI assistant and always says so. Reply AGENT and a person on the Hey Dovo team takes over the conversation.",
      "Dovo est un assistant IA et le dit toujours. Répondez AGENT et une personne de l’équipe Hey Dovo prend le relais.",
    ),
  ],
  french: (): QA => [
    t("Can I use it in French?", "Est-ce offert en français?"),
    t(
      "Yes. Dovo works in English and French everywhere in Canada, and you can switch at any time in the chat.",
      "Oui. Dovo fonctionne en français et en anglais partout au Canada, et vous pouvez changer de langue en tout temps.",
    ),
  ],
  app: (): QA => [
    t("Do I need to download an app?", "Faut-il télécharger une appli?"),
    t(
      "No. You message Dovo by text (SMS), RCS, WhatsApp, a phone call or Meta Muse where available. Setup takes under two minutes, and short secure links open in your browser for the PIN, payments and tracking.",
      "Non. Vous écrivez à Dovo par texto, RCS, WhatsApp, appel ou Meta Muse là où offert. L’inscription prend moins de deux minutes, et de courts liens sécurisés s’ouvrent dans le navigateur pour le NIP, les paiements et le suivi.",
    ),
  ],
  channels: (): QA => [
    t("Which channels can I use?", "Quels canaux puis-je utiliser?"),
    t(
      "Text message (SMS), RCS with rich cards and suggested replies, WhatsApp with quick replies and lists, a phone call, and Meta Muse where it is available. SMS works on any phone.",
      "Le texto (SMS), le RCS avec cartes et réponses suggérées, WhatsApp avec réponses rapides et listes, l’appel téléphonique, et Meta Muse là où offert. Le SMS fonctionne sur tous les téléphones.",
    ),
  ],
  match: (): QA => [
    t(
      "How does Dovo choose a store or a trade?",
      "Comment Dovo choisit-il un commerce ou un métier?",
    ),
    t(
      "Nearest first, by real travel time, among vendors that are open now, have it in stock and are verified; trades are licensed and insured. You get the top 2 or 3. Reply MORE for others, ask for the cheapest, fastest or best rated, or name the one you want.",
      "Le plus proche d’abord, selon le vrai temps de trajet, parmi les commerçants ouverts, qui ont l’article et sont vérifiés; les métiers sont licenciés et assurés. Vous recevez les 2 ou 3 meilleurs. Répondez PLUS, demandez le moins cher, le plus rapide ou le mieux noté, ou nommez celui que vous voulez.",
    ),
  ],
  wallet: (): QA => [
    t("How do I pay?", "Comment payer?"),
    t(
      "Two ways. Top up a prepaid Dovo wallet ($25, $50, $100 or any amount; it is optional) and approve each order with YES and your PIN. Or pay with a secure one-time link for the exact total by card, Apple Pay or Google Pay. If the wallet is short, it covers part and a link covers the rest.",
      "Deux façons. Rechargez un portefeuille Dovo prépayé (25 $, 50 $, 100 $ ou un montant au choix; c’est facultatif) et approuvez chaque commande avec OUI et votre NIP. Ou payez par lien unique sécurisé pour le montant exact : carte, Apple Pay ou Google Pay. Si le solde ne suffit pas, il paie une partie et un lien paie le reste.",
    ),
  ],
  paylink: (): QA => [
    t("How does a pay link work?", "Comment fonctionne un lien de paiement?"),
    t(
      "Dovo texts a one-time link for the exact amount. It opens a secure page for card, Apple Pay or Google Pay and expires after about 30 minutes. A pay link does not need your PIN, and each payment is processed once, so you are never charged twice.",
      "Dovo vous texte un lien unique pour le montant exact. Il ouvre une page sécurisée pour la carte, Apple Pay ou Google Pay et expire après environ 30 minutes. Pas besoin du NIP, et chaque paiement n’est traité qu’une fois : jamais de double facturation.",
    ),
  ],
  pin: (): QA => [
    t("What if someone guesses my PIN?", "Et si quelqu’un devine mon NIP?"),
    t(
      "Your 4 to 6 digit PIN is only ever entered on a secure page, never in the chat. Five wrong tries lock wallet spending until you reset it from a secure link.",
      "Votre NIP de 4 à 6 chiffres s’entre seulement sur une page sécurisée, jamais dans la conversation. Cinq essais erronés bloquent le portefeuille jusqu’à la réinitialisation par lien sécurisé.",
    ),
  ],
  privacy: (): QA => [
    t("Who sees my number and card?", "Qui voit mon numéro et ma carte?"),
    t(
      "Stores and trades never see your phone number or your card. Your data is kept in Canada and handled under PIPEDA and Quebec’s Law 25, and you can ask for a copy or deletion from a secure link.",
      "Les commerces et métiers ne voient jamais votre numéro ni votre carte. Vos données restent au Canada, encadrées par la LPRPDE et la Loi 25 du Québec, et vous pouvez en demander une copie ou la suppression par lien sécurisé.",
    ),
  ],
  stores: (): QA => [
    t("Which stores are on Dovo?", "Quels commerces sont sur Dovo?"),
    t(
      "Small independent stores near you that aren’t on Uber Eats or DoorDash, starting with African and other specialty grocers, then more local food and grocery shops. Store lists open city by city.",
      "Des commerces indépendants près de chez vous, absents d’Uber Eats et de DoorDash, en commençant par les épiceries africaines et spécialisées, puis d’autres commerces alimentaires locaux. Les listes ouvrent ville par ville.",
    ),
  ],
  near: (): QA => [
    t("Is there a store near me on Dovo?", "Y a-t-il un commerce près de chez moi?"),
    t(
      "Text Dovo what you need and it checks the stores closest to your address that are open and have it. Before launch, join the waitlist with your city so we sign up the stores you already use.",
      "Écrivez à Dovo ce qu’il vous faut et il vérifie les commerces ouverts les plus proches qui l’ont. D’ici le lancement, inscrivez votre ville pour qu’on recrute vos commerces habituels.",
    ),
  ],
  delivery: (): QA => [
    t("Who delivers, and can I track it?", "Qui livre, et puis-je suivre?"),
    t(
      "Couriers from DoorDash Drive or Uber Direct pick up from the store. The delivery fee is quoted before you confirm, and Dovo texts you when the order is accepted, picked up, arriving and delivered.",
      "Des coursiers DoorDash Drive ou Uber Direct récupèrent la commande. Les frais de livraison sont indiqués avant votre confirmation, et Dovo vous texte quand la commande est acceptée, ramassée, en approche et livrée.",
    ),
  ],
  missing: (): QA => [
    t("What if the store is missing an item?", "Et si un article manque?"),
    t(
      "Dovo tells you before you pay and offers a swap or another store. You only approve the final total.",
      "Dovo vous le dit avant de payer et propose un remplacement ou un autre commerce. Vous approuvez seulement le total final.",
    ),
  ],
  trades: (): QA => [
    t("Which home services are on Dovo?", "Quels services à domicile?"),
    t(
      "Plumbers, electricians, handypeople, cleaners and other trades, all local and verified, with trades licensed and insured, before they can take jobs.",
      "Plombiers, électriciens, hommes et femmes à tout faire, entretien ménager et autres métiers, tous locaux et vérifiés, licenciés et assurés, avant de recevoir des travaux.",
    ),
  ],
  urgent: (): QA => [
    t("Can Dovo find an emergency plumber?", "Dovo peut-il trouver un plombier d’urgence?"),
    t(
      "Dovo shows who can come soonest, with the price before you book. For a gas smell, fire, flooding near power or anything dangerous, call 911 or your utility first.",
      "Dovo montre qui peut venir le plus tôt, avec le prix avant de réserver. Pour une odeur de gaz, un feu, de l’eau près de l’électricité ou tout danger, appelez d’abord le 911 ou votre fournisseur.",
    ),
  ],
  jobpay: (): QA => [
    t("When do I pay for a job?", "Quand payer un travail?"),
    t(
      "You pick a trade and a time and say YES. A deposit is held when you book and the job is settled when it is done. If the work changes on site, Dovo sends a new quote for your YES first.",
      "Vous choisissez un métier et une heure, puis dites OUI. Un dépôt est retenu à la réservation et le travail est réglé une fois terminé. Si le travail change sur place, Dovo envoie un nouveau devis pour votre OUI.",
    ),
  ],
  vjoin: (): QA => [
    t("How does a store or trade join?", "Comment un commerce s’inscrit-il?"),
    t(
      "Sign up with your business documents and verify payouts with Stripe Connect. Then add your catalogue or your services, your hours and your area. Trades add their licence and insurance.",
      "Inscrivez-vous avec vos documents d’entreprise et vérifiez vos paiements avec Stripe Connect. Ajoutez ensuite votre catalogue ou vos services, vos heures et votre secteur. Les métiers ajoutent leur licence et leur assurance.",
    ),
  ],
  vfee: (): QA => [
    t("What does it cost a vendor?", "Combien ça coûte au commerçant?"),
    t(
      "A 5% commission on product orders and 8% on service jobs, against the 15–30% that big delivery apps usually charge. No listing fee.",
      "Une commission de 5 % sur les produits et de 8 % sur les services, contre 15 à 30 % pour les grandes applis de livraison. Aucuns frais d’inscription.",
    ),
  ],
  vapp: (): QA => [
    t("Do vendors need a website or an app?", "Faut-il un site ou une appli?"),
    t(
      "No. The vendor portal is a light web app that installs from the browser and works on low-cost Android phones over 4G.",
      "Non. Le portail est une appli web légère qui s’installe depuis le navigateur et fonctionne sur des téléphones Android économiques en 4G.",
    ),
  ],
  vpaid: (): QA => [
    t("How do vendors get paid?", "Comment les commerçants sont-ils payés?"),
    t(
      "Customers pay before you accept. Your earnings are paid out through Stripe Connect, and you see every order and payout in the portal.",
      "Le client paie avant que vous acceptiez. Vos revenus sont versés par Stripe Connect, et chaque commande et versement apparaît dans le portail.",
    ),
  ],
};

const Strip = ChannelStrip;

/* ---------- Home ---------- */
function Home() {
  const faq = [F.cost(), F.match(), F.cities(), F.person(), F.french()];
  return (
    <>
      <Head id="home" faq={faq} />
      <Hero
        id="home"
        h1={t(
          "Text one number for anything your home needs",
          "Un seul numéro pour tout ce dont votre maison a besoin",
        )}
        lede={t(
          "Groceries from local stores that aren’t on Uber Eats or DoorDash, or a plumber, electrician, handyperson or cleaner. Dovo, an AI household agent, finds the nearest, sends one clear quote and waits for your YES. Coming soon to Canada.",
          "L’épicerie de vos commerces locaux absents d’Uber Eats et de DoorDash, ou un plombier, un électricien, un homme à tout faire ou le ménage. Dovo, un agent IA pour la maison, trouve le plus proche, envoie un devis clair et attend votre OUI. Bientôt au Canada.",
        )}
        secondary={[t("See how it works", "Voir comment ça marche"), href("how")]}
      />
      <Strip />
      <Cols
        h2={t(
          "One number, and Dovo does the running around",
          "Un numéro, et Dovo fait les démarches",
        )}
        items={[
          [
            IChat,
            t("Text what you need", "Écrivez ce qu’il vous faut"),
            t(
              "“Bread and eggs tonight”, “my sink is leaking” or “a cleaner on Friday”. In English or French, with no app to download.",
              "« Du pain et des œufs ce soir », « mon évier fuit » ou « le ménage vendredi ». En français ou en anglais, sans appli.",
            ),
          ],
          [
            IStoreLoc,
            t("Dovo finds the nearest", "Dovo trouve le plus proche"),
            t(
              "Stores and trades that are open, have it and are verified. You get 2–3 options, or reply MORE.",
              "Des commerces et métiers ouverts, qui ont ce qu’il faut et sont vérifiés. Vous recevez 2 ou 3 options, ou répondez PLUS.",
            ),
          ],
          [
            IMoneySafe,
            t("Say YES, then pay", "Dites OUI, puis payez"),
            t(
              "From your wallet with your PIN, or a one-time link by card, Apple Pay or Google Pay. Then Dovo books the courier or the visit.",
              "Du portefeuille avec votre NIP, ou par lien unique : carte, Apple Pay ou Google Pay. Dovo réserve ensuite le coursier ou la visite.",
            ),
          ],
        ]}
      />
      <Showcase
        img="/img/pexels-6297619.jpg"
        label={t("Example conversation", "Exemple de conversation")}
      >
        <GroceryChat />
      </Showcase>
      <Half
        id="stores"
        h={t("Food and groceries from local stores", "L’épicerie de vos commerces locaux")}
        kicker={t(
          "Including the ones that aren't on Uber Eats or DoorDash",
          "Y compris ceux absents d’Uber Eats et de DoorDash",
        )}
        bullets={[
          t(
            "Your neighbourhood grocer, an African or Caribbean shop, an Asian market, the halal butcher or the bakery.",
            "Votre épicier de quartier, une épicerie africaine ou antillaise, un marché asiatique, la boucherie halal ou la boulangerie.",
          ),
          t(
            "Delivered by DoorDash Drive or Uber Direct couriers, tracked by text.",
            "Livré par des coursiers DoorDash Drive ou Uber Direct, suivi par texto.",
          ),
          t(
            "Delivery at cost plus a flat $2.50 fee, shown before you say YES.",
            "Livraison au coût réel et 2,50 $ de frais fixes, affichés avant votre OUI.",
          ),
        ]}
        more={[t("Local stores", "Commerces locaux"), href("stores")]}
        art={
          <PhotoArt
            src="/img/pexels-11479335.jpg"
            alt={t(
              "A market seller smiling beside baskets of produce",
              "Une marchande souriante près de paniers de produits",
            )}
            chips={[
              [IBasket, t("Groceries", "Épicerie")],
              [IStore, t("Specialty", "Spécialisée")],
              [IStoreLoc, t("Nearest first", "Le plus proche")],
              [ITruck, t("Delivered", "Livrée")],
            ]}
          />
        }
      />
      <Half
        flip
        id="services"
        h={t(
          "Plumbers, electricians, handypeople and cleaners",
          "Plombiers, électriciens, hommes à tout faire et ménage",
        )}
        kicker={t("Licensed, insured, with prices up front", "Licenciés, assurés, prix en main")}
        bullets={[
          t(
            "Describe the job or send a photo. Dovo asks a few quick questions.",
            "Décrivez le travail ou envoyez une photo. Dovo pose quelques questions.",
          ),
          t(
            "You get the 2–3 nearest trades with call-out fee, rating and earliest time.",
            "Vous recevez les 2 ou 3 métiers les plus proches avec frais de déplacement, note et première disponibilité.",
          ),
          t(
            "Pick one and say YES. Updates come by text: on the way, started, done.",
            "Choisissez et dites OUI. Les mises à jour arrivent par texto : en route, commencé, terminé.",
          ),
        ]}
        more={[t("Home services", "Services à domicile"), href("services")]}
        art={
          <PhotoArt
            src="/img/pexels-6196695.jpg"
            alt={t(
              "A tradesperson working on a kitchen wall",
              "Un ouvrier au travail dans une cuisine",
            )}
            chips={[
              [ITap, t("Plumbing", "Plomberie")],
              [IBulb, t("Electrical", "Électricité")],
              [IWrench, t("Handyperson", "Bricolage")],
              [IClean, t("Cleaning", "Ménage")],
            ]}
          />
        }
      />
      <Pledge
        id="pricing"
        h2={t("Simple pricing", "Des prix simples")}
        bullets={[
          t("No app fee and no subscription.", "Aucuns frais d’appli, aucun abonnement."),
          t(
            "The store's or trade's own price, and delivery at cost.",
            "Le prix du commerce ou du métier, et la livraison au coût réel.",
          ),
          t(
            "A flat $2.50 service fee per order, in every summary.",
            "2,50 $ de frais de service fixes par commande, dans chaque résumé.",
          ),
          t("Nothing is paid before your YES.", "Rien n’est payé avant votre OUI."),
        ]}
      />
      <Pledge
        id="trust"
        h2={t("Your card never goes to a store", "Votre carte ne va jamais au commerce")}
        bullets={[
          t(
            "Pay from a prepaid wallet with your PIN, or a one-time link by card, Apple Pay or Google Pay.",
            "Payez du portefeuille prépayé avec votre NIP, ou par lien unique : carte, Apple Pay ou Google Pay.",
          ),
          t(
            "Stores and trades never see your number or your card.",
            "Les commerces et métiers ne voient jamais votre numéro ni votre carte.",
          ),
          t(
            "Your data stays in Canada, under PIPEDA and Quebec’s Law 25.",
            "Vos données restent au Canada, selon la LPRPDE et la Loi 25 du Québec.",
          ),
          t(
            "Dovo always says it is an AI. Reply AGENT and a person takes over.",
            "Dovo dit toujours qu’il est une IA. Répondez AGENT et une personne prend le relais.",
          ),
        ]}
        more={[t("Safety & payments", "Sécurité et paiements"), href("safety")]}
      />
      <Lead />
      <Faq h2={t("Questions, answered", "Vos questions")} items={faq} />
      <Closing />
      <Footer id="home" />
    </>
  );
}

/* ---------- How it works ---------- */
function How() {
  const faq = [F.app(), F.match(), F.channels(), F.person()];
  return (
    <>
      <Head id="how" faq={faq} />
      <Hero
        id="how"
        eyebrow={t("How it works", "Comment ça marche")}
        h1={t("One text, one quote, your YES", "Un texto, un devis, votre OUI")}
        lede={t(
          "No app to download. You message Dovo on the channel you already use, for groceries from a local store or a trade for a job, and short secure links handle the steps that need one.",
          "Aucune appli. Vous écrivez à Dovo sur le canal que vous utilisez déjà, pour l’épicerie d’un commerce local ou un métier pour un travail, et de courts liens sécurisés gèrent le reste.",
        )}
      />
      <Strip />
      <Cols
        h2={t("From message to doorstep in six steps", "Du message à la porte en six étapes")}
        items={[
          [
            IChat,
            t("1. Message Dovo", "1. Écrivez à Dovo"),
            t(
              "By text (SMS), RCS, WhatsApp, a phone call or Meta Muse, in English or French. First-time setup takes under 2 minutes.",
              "Par texto, RCS, WhatsApp, appel ou Meta Muse, en français ou en anglais. L’inscription prend moins de 2 minutes.",
            ),
          ],
          [
            IStoreLoc,
            t("2. Nearest options", "2. Les options les plus proches"),
            t(
              "Open now, in stock, verified, and trades licensed and insured. Top 2–3; reply MORE, or ask for cheapest, fastest or best rated.",
              "Ouverts, en stock, vérifiés, et métiers licenciés et assurés. Les 2 ou 3 meilleurs; répondez PLUS, ou demandez le moins cher, le plus rapide ou le mieux noté.",
            ),
          ],
          [
            ICheck,
            t("3. One clear summary", "3. Un résumé clair"),
            t(
              "Items or job, price, delivery fee, the flat $2.50 service fee, total and time. Reply YES, CHANGE or CANCEL.",
              "Articles ou travail, prix, livraison, 2,50 $ de frais fixes, total et heure. Répondez OUI, MODIFIER ou ANNULER.",
            ),
          ],
          [
            IPassword,
            t("4. YES, then pay", "4. OUI, puis payez"),
            t(
              "From your wallet with your PIN on a secure page, or with a one-time link by card, Apple Pay or Google Pay.",
              "Du portefeuille avec votre NIP sur une page sécurisée, ou par lien unique : carte, Apple Pay ou Google Pay.",
            ),
          ],
          [
            ITruck,
            t("5. Delivery or visit", "5. Livraison ou visite"),
            t(
              "DoorDash Drive or Uber Direct for orders, the trade for jobs. Updates come by text until it is done.",
              "DoorDash Drive ou Uber Direct pour les commandes, le métier pour les travaux. Les mises à jour arrivent par texto.",
            ),
          ],
          [
            IAiChat,
            t("6. A person when you need one", "6. Une personne au besoin"),
            t(
              "Dovo says it is an AI. Reply AGENT and our team steps into the conversation.",
              "Dovo dit qu’il est une IA. Répondez AGENT et notre équipe intervient.",
            ),
          ],
        ]}
      />
      <Half
        id="links"
        h={t("Secure links, only when needed", "Des liens sécurisés, au besoin seulement")}
        kicker={t(
          "They open in your browser. Nothing to install.",
          "Ils s’ouvrent dans le navigateur. Rien à installer.",
        )}
        bullets={[
          t(
            "First time, by text: your language, name and address, then a secure link for a one-time code, the terms, an unticked marketing box and a 4–6 digit PIN. Topping up the wallet is optional.",
            "La première fois, par texto : langue, nom et adresse, puis un lien sécurisé pour le code unique, les conditions, une case promotionnelle non cochée et un NIP de 4 à 6 chiffres. Recharger le portefeuille est facultatif.",
          ),
          t(
            "Pay from a link: your PIN for the wallet, or card, Apple Pay or Google Pay for a one-time pay link.",
            "Payez par lien : votre NIP pour le portefeuille, ou carte, Apple Pay ou Google Pay pour un lien unique.",
          ),
          t(
            "Track the order: accepted, picked up, arriving, delivered.",
            "Suivez la commande : acceptée, ramassée, en approche, livrée.",
          ),
          t(
            "Shortcuts any time: YES, NO, CHANGE, CANCEL, HELP, AGENT, BALANCE, STOP.",
            "Raccourcis en tout temps : OUI, NON, MODIFIER, ANNULER, AIDE, AGENT, SOLDE, ARRÊT.",
          ),
        ]}
        art={
          <Tile
            photo="/img/pexels-8798749.jpg"
            alt={t("A family cooking together at home", "Une famille qui cuisine ensemble")}
          >
            <TrackCard />
          </Tile>
        }
      />
      <Pledge
        id="channels"
        h2={t("Rich where your phone allows it", "Enrichi quand votre téléphone le permet")}
        bullets={[
          {
            ch: "rcs",
            text: t(
              "Rich cards with the quote and suggested replies to tap.",
              "Cartes enrichies avec le devis et réponses suggérées.",
            ),
          },
          {
            ch: "whatsapp",
            text: t(
              "Quick replies, list pickers and link buttons.",
              "Réponses rapides, listes et boutons de lien.",
            ),
          },
          {
            ch: "sms",
            text: t(
              "Works on any phone, as the fallback.",
              "Fonctionne sur tous les téléphones, en solution de repli.",
            ),
          },
          {
            ch: "call",
            text: t(
              "Talk it through if you would rather not type.",
              "Parlez si vous préférez ne pas écrire.",
            ),
          },
          {
            ch: "muse",
            text: t(
              "Ask your Muse agent to reach Dovo, where Muse is available.",
              "Demandez à votre agent Muse de joindre Dovo, là où Muse est offert.",
            ),
          },
        ]}
      />
      <Faq h2={t("Questions, answered", "Vos questions")} items={faq} />
      <Closing />
      <Footer id="how" />
    </>
  );
}

/* ---------- Local stores ---------- */
function Stores() {
  const faq = [F.stores(), F.near(), F.delivery(), F.missing(), F.cost()];
  return (
    <>
      <Head id="stores" faq={faq} />
      <Hero
        id="stores"
        eyebrow={t("Local stores", "Commerces locaux")}
        h1={t(
          "Groceries from your local stores, delivered by text",
          "L’épicerie de vos commerces locaux, livrée par texto",
        )}
        lede={t(
          "Food and groceries from the independent stores near you, including the ones Uber Eats and DoorDash don’t carry. Dovo checks who is open and has it, then sends one quote.",
          "L’épicerie et les produits des commerces indépendants près de chez vous, y compris ceux absents d’Uber Eats et de DoorDash. Dovo vérifie qui est ouvert et a l’article, puis envoie un seul devis.",
        )}
        secondary={[t("How ordering works", "Comment commander"), href("how")]}
      />
      <Strip />
      <Showcase
        img="/img/pexels-11479335.jpg"
        pos="50% 40%"
        label={t("Example bakery order", "Exemple de commande à la boulangerie")}
      >
        <GroceryChat variant="stores" />
      </Showcase>
      <Cols
        h2={t("The stores you already like", "Les commerces que vous aimez déjà")}
        items={[
          [
            IStore,
            t("Neighbourhood stores", "Des commerces de quartier"),
            t(
              "Independent grocers and food shops near you, not a warehouse. Nearest open store first.",
              "Des épiciers et commerces alimentaires indépendants près de chez vous, pas un entrepôt. Le plus proche d’abord.",
            ),
          ],
          [
            IBasket,
            t("Order the way you talk", "Commandez comme vous parlez"),
            t(
              "“Plantain, a 4 kg bag of rice and the usual bread.” Dovo checks stock and asks about anything missing.",
              "« Du plantain, un sac de riz de 4 kg et le pain habituel. » Dovo vérifie le stock et signale ce qui manque.",
            ),
          ],
          [
            IDelivered,
            t("Delivered and tracked", "Livré et suivi"),
            t(
              "DoorDash Drive or Uber Direct couriers, fee quoted before you confirm, live updates by text.",
              "Coursiers DoorDash Drive ou Uber Direct, frais indiqués avant confirmation, suivi en direct par texto.",
            ),
          ],
        ]}
      />
      <Pledge
        id="examples"
        h2={t("What people text Dovo for", "Ce qu’on demande à Dovo")}
        bullets={[
          t(
            "Weekly groceries and fresh produce from the store down the street",
            "L’épicerie de la semaine et des produits frais du commerce du coin",
          ),
          t(
            "Plantain, garri and palm oil from an African grocer",
            "Plantain, gari et huile de palme d’une épicerie africaine",
          ),
          t(
            "Hard dough bread and seasonings from a Caribbean shop",
            "Pain et assaisonnements d’une épicerie antillaise",
          ),
          t(
            "Rice, noodles and greens from an Asian market",
            "Riz, nouilles et légumes d’un marché asiatique",
          ),
          t(
            "Halal meat from the butcher, bread and pastries from the bakery",
            "Viande halal de la boucherie, pain et viennoiseries de la boulangerie",
          ),
        ]}
      />
      <Half
        flip
        h={t("For busy households", "Pour les ménages occupés")}
        kicker={t(
          "The store you like, without the drive across town",
          "Votre commerce préféré, sans traverser la ville",
        )}
        bullets={[
          t(
            "Order for the weekend on a Thursday night, in one message.",
            "Commandez pour la fin de semaine le jeudi soir, en un message.",
          ),
          t(
            "See the price, delivery at cost and the flat $2.50 fee before you say YES.",
            "Voyez le prix, la livraison au coût réel et les 2,50 $ de frais avant votre OUI.",
          ),
          t(
            "Pay from your wallet with your PIN, or with a one-time pay link.",
            "Payez du portefeuille avec votre NIP, ou par lien de paiement unique.",
          ),
        ]}
        more={[t("Safety & payments", "Sécurité et paiements"), href("safety")]}
        art={
          <PhotoArt
            src="/img/pexels-6297619.jpg"
            alt={t("A mother and daughter cooking together", "Une mère et sa fille qui cuisinent")}
          />
        }
      />
      <Lead
        bullets={[
          t(
            "Tell us your city so we sign up the stores you already use.",
            "Indiquez votre ville pour qu’on recrute vos commerces habituels.",
          ),
          t(
            "Store owners: join as a vendor and get set up before launch.",
            "Commerçants : inscrivez-vous et soyez prêts avant le lancement.",
          ),
          t(
            "We only message you if you tick the box.",
            "On vous écrit seulement si vous cochez la case.",
          ),
        ]}
      />
      <Faq h2={t("Local store questions", "Questions sur les commerces")} items={faq} />
      <Closing />
      <Footer id="stores" />
    </>
  );
}

/* ---------- Home services ---------- */
function Services() {
  const faq = [F.trades(), F.match(), F.urgent(), F.jobpay(), F.cost()];
  return (
    <>
      <Head id="services" faq={faq} />
      <Hero
        id="services"
        eyebrow={t("Home services", "Services à domicile")}
        h1={t(
          "A plumber, electrician, handyperson or cleaner, booked by text",
          "Un plombier, un électricien, un homme à tout faire ou le ménage, par texto",
        )}
        lede={t(
          "Describe the job or send a photo. Dovo sends the 2–3 nearest licensed, insured trades with the call-out fee and the earliest time, and books the one you pick after your YES.",
          "Décrivez le travail ou envoyez une photo. Dovo propose les 2 ou 3 métiers licenciés et assurés les plus proches, avec frais de déplacement et première disponibilité, et réserve votre choix après votre OUI.",
        )}
        secondary={[t("How booking works", "Comment réserver"), href("how")]}
      />
      <Strip />
      <Showcase
        img="/img/pexels-6196695.jpg"
        pos="50% 30%"
        label={t("Example plumber booking", "Exemple de réservation d’un plombier")}
      >
        <TradesChat />
      </Showcase>
      <Cols
        h2={t("Local trades, chosen by you", "Des métiers locaux, choisis par vous")}
        items={[
          [
            ITap,
            t("Plumbers", "Plombiers"),
            t(
              "Leaks, blocked drains, taps, toilets and water heaters.",
              "Fuites, drains bouchés, robinets, toilettes et chauffe-eau.",
            ),
          ],
          [
            IBulb,
            t("Electricians", "Électriciens"),
            t(
              "Outlets, lights, breakers and small installs.",
              "Prises, luminaires, disjoncteurs et petites installations.",
            ),
          ],
          [
            IWrench,
            t("Handypeople", "Hommes et femmes à tout faire"),
            t(
              "Mounting, assembly, small repairs and odd jobs around the house.",
              "Fixations, montage, petites réparations et menus travaux.",
            ),
          ],
          [
            IClean,
            t("Cleaners", "Entretien ménager"),
            t(
              "Regular house cleaning, move-out cleans and deep cleans.",
              "Ménage régulier, nettoyage de déménagement et grand ménage.",
            ),
          ],
          [
            ITeam,
            t("Other trades", "Autres métiers"),
            t(
              "More local trades join city by city.",
              "D’autres métiers locaux s’ajoutent ville par ville.",
            ),
          ],
          [
            IUserShield,
            t("Licensed and insured", "Licenciés et assurés"),
            t(
              "Trades are verified, licensed and insured before they can take a job.",
              "Les métiers sont vérifiés, licenciés et assurés avant tout travail.",
            ),
          ],
        ]}
      />
      <Half
        h={t("How a job gets booked", "Comment un travail est réservé")}
        kicker={t("Prices before anyone comes over", "Le prix avant toute visite")}
        bullets={[
          t(
            "Tell Dovo what is wrong in your own words. It asks a few quick questions and may ask for a photo.",
            "Expliquez le problème dans vos mots. Dovo pose quelques questions et peut demander une photo.",
          ),
          t(
            "You get the 2–3 nearest trades with call-out fee, rating and earliest time. Reply MORE, or ask for the cheapest or fastest.",
            "Vous recevez les 2 ou 3 métiers les plus proches avec frais de déplacement, note et disponibilité. Répondez PLUS, ou demandez le moins cher ou le plus rapide.",
          ),
          t(
            "Pick one and a time and say YES. A deposit is held until the job is done.",
            "Choisissez un métier et une heure, puis OUI. Un dépôt est retenu jusqu’à la fin du travail.",
          ),
          t(
            "Updates by text: on the way, started, done. For gas, fire or danger, call 911 first.",
            "Mises à jour par texto : en route, commencé, terminé. Gaz, feu ou danger : appelez d’abord le 911.",
          ),
        ]}
        more={[t("Trades: join as a vendor", "Métiers : inscrivez-vous"), href("vendors")]}
        art={
          <PhotoArt
            src="/img/pexels-8798749.jpg"
            alt={t("A family in their kitchen", "Une famille dans sa cuisine")}
            chips={[
              [ICamera, t("Photo quotes", "Devis photo")],
              [IStar, t("Ratings", "Notes")],
              [ICalendar, t("Earliest visit", "Première visite")],
              [IUserShield, t("Licensed", "Licencié")],
            ]}
          />
        }
      />
      <Lead />
      <Faq h2={t("Home service questions", "Questions sur les services")} items={faq} />
      <Closing />
      <Footer id="services" />
    </>
  );
}

/* ---------- Safety & payments ---------- */
function Safety() {
  const faq = [F.wallet(), F.paylink(), F.pin(), F.privacy(), F.person()];
  return (
    <>
      <Head id="safety" faq={faq} />
      <Hero
        id="safety"
        eyebrow={t("Safety & payments", "Sécurité et paiements")}
        h1={t("Your card never goes to a store", "Votre carte ne va jamais au commerce")}
        lede={t(
          "Pay from a prepaid wallet with your YES and PIN, or by a one-time link with card, Apple Pay or Google Pay. Stores and trades never see your card or your number.",
          "Payez du portefeuille prépayé avec votre OUI et votre NIP, ou par lien unique : carte, Apple Pay ou Google Pay. Les commerces et métiers ne voient ni votre carte ni votre numéro.",
        )}
      />
      <Strip />
      <Half
        h={t("Wallet payments need your PIN", "Le portefeuille exige votre NIP")}
        level={2}
        kicker={t(
          "On a secure page, never inside the chat",
          "Sur une page sécurisée, jamais dans la conversation",
        )}
        bullets={[
          t(
            "You see the vendor, the amount and your balance before you enter it.",
            "Vous voyez le commerçant, le montant et votre solde avant de l’entrer.",
          ),
          t(
            "Five wrong tries lock wallet spending until you reset your PIN.",
            "Cinq essais erronés bloquent le portefeuille jusqu’à la réinitialisation du NIP.",
          ),
          t(
            "Forgot it? Reset your PIN from a new secure link.",
            "Oublié? Réinitialisez votre NIP par un nouveau lien sécurisé.",
          ),
        ]}
        art={
          <Tile
            photo="/img/pexels-5234820.jpg"
            alt={t(
              "A young woman smiling while on the phone in her kitchen",
              "Une jeune femme souriante au téléphone dans sa cuisine",
            )}
          >
            <PinCard />
          </Tile>
        }
      />
      <Half
        flip
        h={t("A wallet, a pay link, or both", "Portefeuille, lien de paiement, ou les deux")}
        kicker={t("The wallet is optional", "Le portefeuille est facultatif")}
        bullets={[
          t(
            "Top up $25, $50, $100 or a custom amount through Stripe Checkout, or skip it.",
            "Rechargez 25 $, 50 $, 100 $ ou un montant au choix avec Stripe Checkout, ou passez.",
          ),
          t(
            "No wallet, or not enough in it? Dovo texts a one-time link for the exact total: card, Apple Pay or Google Pay. It expires in about 30 minutes.",
            "Pas de portefeuille, ou pas assez? Dovo texte un lien unique pour le montant exact : carte, Apple Pay ou Google Pay. Il expire après environ 30 minutes.",
          ),
          t(
            "Short balance: the wallet covers part and the link covers the rest.",
            "Solde insuffisant : le portefeuille paie une partie et le lien, le reste.",
          ),
          t(
            "Each payment is processed once, so a retry never charges you twice.",
            "Chaque paiement n’est traité qu’une fois : jamais de double facturation.",
          ),
        ]}
        art={
          <Tile>
            <PayLinkCard />
          </Tile>
        }
      />
      <Cols
        id="privacy"
        h2={t("Private by design", "Confidentiel dès la conception")}
        items={[
          [
            IIncognito,
            t("Your number stays yours", "Votre numéro reste privé"),
            t(
              "Stores, trades and couriers never see your phone number.",
              "Commerces, métiers et coursiers ne voient jamais votre numéro.",
            ),
          ],
          [
            IWallet,
            t("Your card stays private", "Votre carte reste privée"),
            t(
              "Cards are entered on the secure payment page, never shared with a store or trade.",
              "La carte s’entre sur la page de paiement sécurisée, jamais transmise au commerce.",
            ),
          ],
          [
            ILock,
            t("YES before every payment", "OUI avant chaque paiement"),
            t(
              "Nothing is paid without your YES. Wallet spending also needs your PIN.",
              "Rien n’est payé sans votre OUI. Le portefeuille exige aussi votre NIP.",
            ),
          ],
          [
            IAiChat,
            t("An honest AI", "Une IA honnête"),
            t(
              "Dovo says it is an AI. Reply AGENT and a person takes over.",
              "Dovo dit qu’il est une IA. Répondez AGENT et une personne prend le relais.",
            ),
          ],
          [
            IAnalytics,
            t("No third-party analytics", "Aucune analyse tierce"),
            t(
              "We do not put outside tracking tools on your conversations or pages.",
              "Aucun outil de suivi externe sur vos conversations ou nos pages.",
            ),
          ],
          [
            IUserShield,
            t("Data kept in Canada", "Données au Canada"),
            t(
              "Handled under PIPEDA and Quebec’s Law 25. Ask for a copy or deletion any time.",
              "Selon la LPRPDE et la Loi 25 du Québec. Demandez une copie ou la suppression en tout temps.",
            ),
          ],
        ]}
      />
      <Faq h2={t("Safety questions", "Questions de sécurité")} items={faq} />
      <Closing />
      <Footer id="safety" />
    </>
  );
}

/* ---------- Vendors ---------- */
function Vendors() {
  const faq = [F.vfee(), F.vjoin(), F.vapp(), F.vpaid(), F.trades()];
  return (
    <>
      <Head id="vendors" faq={faq} />
      <Hero
        id="vendors"
        eyebrow={t("For vendors", "Commerçants")}
        h1={t(
          "Paid orders and jobs for local stores and trades",
          "Des commandes payées pour les commerces et métiers locaux",
        )}
        lede={t(
          "Hey Dovo brings you nearby customers who already said YES and paid. 5% commission on products and 8% on services, against 15–30% on the big apps. Run it all from a light web app.",
          "Hey Dovo vous amène des clients proches qui ont déjà dit OUI et payé. 5 % de commission sur les produits et 8 % sur les services, contre 15 à 30 % ailleurs. Tout se gère dans une appli web légère.",
        )}
        cta={false}
      />
      <Strip />
      <Half
        id="vendor-moment"
        h={t("Accept in one tap", "Acceptez d’un geste")}
        level={2}
        kicker={t("Orders arrive priced and paid", "Les commandes arrivent chiffrées et payées")}
        bullets={[
          t(
            "A live inbox for orders and jobs, with an accept or decline countdown.",
            "Une boîte de réception en direct, avec compte à rebours pour accepter ou refuser.",
          ),
          t(
            "DoorDash Drive or Uber Direct couriers collect orders with a pickup code.",
            "Des coursiers DoorDash Drive ou Uber Direct récupèrent les commandes avec un code.",
          ),
          t(
            "You never see customers’ phone numbers; you talk through Dovo.",
            "Vous ne voyez jamais le numéro du client; tout passe par Dovo.",
          ),
          t(
            "Earnings are paid out through Stripe Connect.",
            "Les revenus sont versés par Stripe Connect.",
          ),
        ]}
        art={
          <PhotoArt
            src="/img/pexels-30020992.jpg"
            alt={t(
              "A grocer smiling behind the counter of his shop",
              "Un épicier souriant derrière son comptoir",
            )}
          >
            <VendorCard />
          </PhotoArt>
        }
      >
        <span className="cta-row left">
          <Button
            href={href("join") + "?aud=vendor"}
            variant="primary"
            size="lg"
            label={t("Join as a vendor", "M’inscrire comme commerçant")}
          />
        </span>
      </Half>
      <Pledge
        id="fees"
        h2={t("Fair, simple fees", "Des frais justes et simples")}
        bullets={[
          t("5% commission on product orders.", "5 % de commission sur les commandes de produits."),
          t("8% commission on service jobs.", "8 % de commission sur les travaux."),
          t(
            "Big delivery apps usually take 15–30%.",
            "Les grandes applis de livraison prennent souvent 15 à 30 %.",
          ),
          t(
            "No listing fee, and customers pay before you accept.",
            "Aucuns frais d’inscription, et le client paie avant que vous acceptiez.",
          ),
        ]}
      />
      <Cols
        h2={t("Everything in the vendor portal", "Tout le portail commerçant")}
        items={[
          [
            IStore,
            t("Orders and jobs inbox", "Commandes et travaux"),
            t(
              "Live list with an accept or decline countdown.",
              "Liste en direct avec compte à rebours.",
            ),
          ],
          [
            IUpload,
            t("Catalogue", "Catalogue"),
            t(
              "Add products one by one or by bulk upload.",
              "Ajoutez vos produits un à un ou en lot.",
            ),
          ],
          [
            ICamera,
            t("Services and quotes", "Services et devis"),
            t(
              "Quote jobs from the customer’s description and photos.",
              "Chiffrez à partir de la description et des photos.",
            ),
          ],
          [
            ICalendar,
            t("Availability and area", "Disponibilités et secteur"),
            t(
              "Set your calendar and draw your service area on a map.",
              "Réglez votre calendrier et tracez votre secteur sur une carte.",
            ),
          ],
          [
            IPayout,
            t("Earnings and payouts", "Revenus et versements"),
            t(
              "Every order and payout, through Stripe Connect.",
              "Chaque commande et versement, via Stripe Connect.",
            ),
          ],
          [
            IStar,
            t("Reviews and disputes", "Avis et litiges"),
            t(
              "See what customers say and resolve issues with our team.",
              "Lisez les avis et réglez les litiges avec notre équipe.",
            ),
          ],
          [
            IAnalytics,
            t("Insights", "Statistiques"),
            t(
              "What sells, when, and where your customers are.",
              "Ce qui se vend, quand, et où sont vos clients.",
            ),
          ],
          [
            ITeam,
            t("Team", "Équipe"),
            t(
              "Add staff so orders get picked up when you are busy.",
              "Ajoutez du personnel pour ne rien manquer.",
            ),
          ],
          [
            IUserShield,
            t("Two-step sign-in", "Connexion en deux étapes"),
            t(
              "2FA on every account, plus notifications and help.",
              "2FA pour chaque compte, avec notifications et aide.",
            ),
          ],
        ]}
      />
      <Pledge
        h2={t("Getting set up", "Pour commencer")}
        bullets={[
          t(
            "Sign up with your business documents.",
            "Inscrivez-vous avec vos documents d’entreprise.",
          ),
          t(
            "Verify payouts with Stripe Connect. Trades add their licence and insurance.",
            "Vérifiez vos versements avec Stripe Connect. Les métiers ajoutent licence et assurance.",
          ),
          t(
            "Add your catalogue or services, your hours and your area.",
            "Ajoutez votre catalogue ou vos services, vos heures et votre secteur.",
          ),
          t(
            "We start with African and other specialty grocers, independent food stores, plumbers, electricians, handypeople and cleaners.",
            "On commence par les épiceries africaines et spécialisées, les commerces alimentaires indépendants, les plombiers, les électriciens, les hommes à tout faire et l’entretien ménager.",
          ),
        ]}
        more={[t("Join as a vendor", "M’inscrire comme commerçant"), href("join") + "?aud=vendor"]}
      />
      <Faq id="vendors" h2={t("Vendor questions", "Questions des commerçants")} items={faq} />
      <Closing />
      <Footer id="vendors" />
    </>
  );
}

/* ---------- FAQ ---------- */
function FaqPage() {
  const hh = [
    F.cost(),
    F.match(),
    F.app(),
    F.channels(),
    F.cities(),
    F.french(),
    F.person(),
    F.stores(),
    F.delivery(),
    F.missing(),
    F.trades(),
    F.urgent(),
  ];
  const pay = [F.wallet(), F.paylink(), F.pin(), F.privacy(), F.jobpay()];
  const ven = [F.vfee(), F.vjoin(), F.vapp(), F.vpaid()];
  return (
    <>
      <Head id="faq" faq={[...hh, ...pay, ...ven]} />
      <Hero
        id="faq"
        eyebrow="FAQ"
        h1={t("Questions, answered", "Vos questions, nos réponses")}
        lede={t(
          "Fees, how stores and trades are chosen, payments, channels, cities and how vendors join. Still curious? Ask Dovo itself once you are in.",
          "Frais, choix des commerces et métiers, paiements, canaux, villes et inscription des commerçants. Une autre question? Demandez à Dovo une fois inscrit.",
        )}
      />
      <Strip />
      <Faq id="households" h2={t("Using Dovo", "Utiliser Dovo")} items={hh} />
      <Showcase
        img="/img/pexels-5234820.jpg"
        pos="50% 20%"
        label={t("Example: asking Dovo", "Exemple : demander à Dovo")}
      >
        <AskChat />
      </Showcase>
      <Faq
        id="payments"
        h2={t("Payments and safety", "Paiements et sécurité")}
        items={pay}
        first={false}
      />
      <Faq
        id="vendors"
        h2={t("Stores and trades", "Commerces et métiers")}
        items={ven}
        first={false}
      />
      <Closing />
      <Footer id="faq" />
    </>
  );
}

/* ---------- Early access ---------- */
function Join() {
  return (
    <>
      <Head id="join" />
      <Hero
        id="join"
        eyebrow={t("Early access", "Accès anticipé")}
        h1={t("Get early access to Hey Dovo", "Accès anticipé à Hey Dovo")}
        lede={t(
          "Free to join and no card needed. Households hear first when Dovo reaches their city; stores and trades get set up before customers arrive.",
          "Gratuit et sans carte. Les ménages sont avertis dès que Dovo arrive dans leur ville; les commerces et métiers sont configurés avant les clients.",
        )}
        cta={false}
      />
      <Strip />
      <section className="lead lead-page" id="join">
        <span className="wrap half">
          <span className="col-copy join-copy">
            <Text type="large" display="block">
              {t("What happens next", "La suite")}
            </Text>
            <ol className="steps">
              <li>
                <Icon2 i={IMsgLock} />
                <span>
                  <Text display="block" weight="medium">
                    {t("We confirm your spot", "On confirme votre place")}
                  </Text>
                  <Text color="secondary">
                    {t(
                      "By email or text, only if you tick the box.",
                      "Par courriel ou texto, seulement si vous cochez la case.",
                    )}
                  </Text>
                </span>
              </li>
              <li>
                <Icon2 i={IPin} />
                <span>
                  <Text display="block" weight="medium">
                    {t("One city first", "Une ville d’abord")}
                  </Text>
                  <Text color="secondary">
                    {t("Then across Canada.", "Puis partout au Canada.")}
                  </Text>
                </span>
              </li>
              <li>
                <Icon2 i={IPhone} />
                <span>
                  <Text display="block" weight="medium">
                    {t("You get the number", "Vous recevez le numéro")}
                  </Text>
                  <Text color="secondary">
                    {t(
                      "Save it, then text, WhatsApp or call Dovo. No app.",
                      "Enregistrez-le, puis écrivez, WhatsApp ou appelez Dovo. Sans appli.",
                    )}
                  </Text>
                </span>
              </li>
              <li>
                <Icon2 i={ILang} />
                <span>
                  <Text display="block" weight="medium">
                    {t("English or French", "Français ou anglais")}
                  </Text>
                  <Text color="secondary">
                    {t(
                      "Dovo answers in the language you write in.",
                      "Dovo répond dans la langue que vous utilisez.",
                    )}
                  </Text>
                </span>
              </li>
            </ol>
          </span>
          <span className="lead-panel">
            <WaitlistForm />
          </span>
        </span>
      </section>
      <Closing />
      <Footer id="join" />
    </>
  );
}
function Icon2({ i }: { i: React.ComponentType<React.SVGProps<SVGSVGElement>> }) {
  return <Icon icon={i} size="lg" color="primary" />;
}

export const PAGES: Record<PageId, () => React.ReactElement> = {
  home: Home,
  how: How,
  stores: Stores,
  services: Services,
  safety: Safety,
  vendors: Vendors,
  faq: FaqPage,
  join: Join,
};
