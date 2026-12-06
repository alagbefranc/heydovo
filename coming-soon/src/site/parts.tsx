/* Shared chrome + product moments for every Hey Dovo page (v2). Cohere /security structure, Quiet Ledger tokens. */
import { useState, type ReactNode } from "react";
import { Theme } from "@astryxdesign/core/theme";
import { Button } from "@astryxdesign/core/Button";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Selector } from "@astryxdesign/core/Selector";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Heading } from "@astryxdesign/core/Heading";
import { Text } from "@astryxdesign/core/Text";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Card } from "@astryxdesign/core/Card";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Link } from "@astryxdesign/core/Link";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Icon } from "@astryxdesign/core/Icon";
import {
  ChatMessageList,
  ChatMessage,
  ChatMessageBubble,
  ChatSystemMessage,
} from "@astryxdesign/core/Chat";
import { heydovoTheme } from "../theme/heydovoTheme";
import { ICheck, ISms, IRcs, IWhatsApp, ICall, IMuse, ICamera } from "../icons";
import { t, lang, href, PATHS, ORIGIN, SEO, type PageId } from "./i18n";

export type IconC = React.ComponentType<React.SVGProps<SVGSVGElement>>;
export type QA = [string, string];

/* ---------- head: React 19 hoists <title>/<meta>/<link> into <head>; data-pr marks them so the client can drop the prerendered copies ---------- */
export function Head({ id, faq }: { id: PageId; faq?: QA[] }) {
  const l = lang();
  const { title, description } = SEO[id][l];
  const url = ORIGIN + PATHS[id][l];
  const org = {
    "@context": "https://schema.org",
    "@type": "Organization",
    name: "Hey Dovo",
    url: ORIGIN + "/",
    logo: ORIGIN + "/img/heydovo-symbol-light.svg",
    areaServed: { "@type": "Country", name: "Canada" },
    description: SEO.home[l].description,
  };
  const site = {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: "Hey Dovo",
    url: ORIGIN + "/",
    inLanguage: ["en-CA", "fr-CA"],
  };
  const faqLd = faq && {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    inLanguage: l === "fr" ? "fr-CA" : "en-CA",
    mainEntity: faq.map(([q, a]) => ({
      "@type": "Question",
      name: q,
      acceptedAnswer: { "@type": "Answer", text: a },
    })),
  };
  return (
    <>
      <title>{title}</title>
      <meta data-pr="" name="description" content={description} />
      <link data-pr="" rel="canonical" href={url} />
      <link data-pr="" rel="alternate" hrefLang="en-CA" href={ORIGIN + PATHS[id].en} />
      <link data-pr="" rel="alternate" hrefLang="fr-CA" href={ORIGIN + PATHS[id].fr} />
      <link data-pr="" rel="alternate" hrefLang="x-default" href={ORIGIN + PATHS[id].en} />
      <meta data-pr="" property="og:type" content="website" />
      <meta data-pr="" property="og:site_name" content="Hey Dovo" />
      <meta data-pr="" property="og:title" content={title} />
      <meta data-pr="" property="og:description" content={description} />
      <meta data-pr="" property="og:url" content={url} />
      <meta data-pr="" property="og:locale" content={l === "fr" ? "fr_CA" : "en_CA"} />
      <meta data-pr="" property="og:locale:alternate" content={l === "fr" ? "en_CA" : "fr_CA"} />
      <meta data-pr="" property="og:image" content={ORIGIN + "/img/og-heydovo.png"} />
      <meta data-pr="" name="twitter:card" content="summary_large_image" />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(id === "home" ? [org, site] : org) }}
      />
      {faqLd && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(faqLd) }}
        />
      )}
    </>
  );
}

/* ---------- small pieces ---------- */
export type Bullet = ReactNode | { ch: ChannelKey; text: ReactNode };
const isCh = (x: Bullet): x is { ch: ChannelKey; text: ReactNode } =>
  typeof x === "object" && x !== null && "ch" in (x as object);
export function Bullets({ items }: { items: Bullet[] }) {
  return (
    <ul className="bullets">
      {items.map((x, i) =>
        isCh(x) ? (
          <li key={i} className="ch-bullet">
            <ChannelMark k={x.ch} size={20} />
            <Text color="secondary">
              <span className="sr-only">{CHANNELS()[x.ch][1]}: </span>
              {x.text}
            </Text>
          </li>
        ) : (
          <li key={i}>
            <Icon icon={ICheck} size="sm" color="secondary" />
            <Text color="secondary">{x}</Text>
          </li>
        ),
      )}
    </ul>
  );
}
export function Arrow({ to, children }: { to: string; children: ReactNode }) {
  return (
    <span className="cta-row left">
      <Link href={to} color="inherit" className="arrow-link">
        {children} <span aria-hidden="true">→</span>
      </Link>
    </span>
  );
}
export function Replies({ items }: { items: string[] }) {
  return (
    <span className="replies" aria-hidden="true">
      {items.map((r, i) => (
        <span key={r} className={i === 0 ? "reply first" : "reply"}>
          {r}
        </span>
      ))}
    </span>
  );
}
export function Phone({
  children,
  label,
  channel,
}: {
  children: ReactNode;
  label: string;
  channel?: ChannelKey;
}) {
  return (
    <figure className="phone" aria-label={label}>
      <span className="phone-bar">
        <img src="/img/heydovo-symbol-dark.svg" alt="" className="phone-av" />
        <span>
          <b>Dovo</b>
          <span className="phone-meta">
            {channel ? (
              <>
                <ChannelMark k={channel} size={13} className="ch-mark ch-inline" />
                {t("AI assistant", "Assistant IA")}
              </>
            ) : (
              t(
                "AI assistant · usually replies in seconds",
                "Assistant IA · répond en quelques secondes",
              )
            )}
          </span>
        </span>
      </span>
      <span className="phone-body">{children}</span>
    </figure>
  );
}
export function Quote({
  store,
  sub,
  rows,
  total,
  eta,
}: {
  store: string;
  sub: string;
  rows: [string, string][];
  total: string;
  eta: string;
}) {
  return (
    <span className="quote">
      <span className="quote-head">
        <b>{store}</b>
        <span className="quote-sub">{sub}</span>
      </span>
      {rows.map(([k, v]) => (
        <span className="qrow" key={k}>
          <span>{k}</span>
          <span className="num">{v}</span>
        </span>
      ))}
      <span className="qrow total">
        <span>Total</span>
        <span className="num">{total}</span>
      </span>
      <span className="quote-sub">{eta}</span>
    </span>
  );
}
export function PinDots({ filled }: { filled: number }) {
  return (
    <span
      className="pindots"
      aria-label={t(`${filled} of 4 digits entered`, `${filled} chiffres sur 4`)}
    >
      {[0, 1, 2, 3].map((i) => (
        <i key={i} className={i < filled ? "on" : ""} />
      ))}
    </span>
  );
}

/* ---------- nav ---------- */
const NAV: PageId[] = ["how", "stores", "services", "safety", "vendors", "faq"];
export const navLabel = (id: PageId) =>
  ({
    home: t("Home", "Accueil"),
    how: t("How it works", "Comment ça marche"),
    stores: t("Local stores", "Commerces locaux"),
    services: t("Home services", "Services à domicile"),
    safety: t("Safety", "Sécurité"),
    vendors: t("For vendors", "Commerçants"),
    faq: "FAQ",
    join: t("Early access", "Accès anticipé"),
  })[id];

function Nav({ id }: { id: PageId }) {
  const other = lang() === "fr" ? "en" : "fr";
  const sw = (
    <a
      href={PATHS[id][other]}
      hrefLang={other === "fr" ? "fr-CA" : "en-CA"}
      lang={other}
      className="lang-sw"
    >
      {other === "fr" ? "Français" : "English"}
    </a>
  );
  return (
    <header className="nav">
      <span className="wrap nav-in">
        <a
          href={href("home")}
          aria-label={t("Hey Dovo home", "Accueil Hey Dovo")}
          className="logo-link"
        >
          <img
            src="/img/heydovo-logo-dark-tight.svg"
            alt="hey dovo"
            className="logo nav-logo"
            width="148"
            height="27"
          />
        </a>
        <nav className="nav-links" aria-label={t("Main", "Principal")}>
          {NAV.map((n) => (
            <a key={n} href={href(n)} aria-current={n === id ? "page" : undefined}>
              {navLabel(n)}
            </a>
          ))}
        </nav>
        <span className="nav-right">
          {sw}
          <span className="nav-cta">
            <Button
              variant="primary"
              label={t("Join the waitlist", "Rejoindre la liste")}
              href={href("join")}
            />
          </span>
          <details className="mnav">
            <summary aria-label={t("Menu", "Menu")}>
              <span />
              <span />
            </summary>
            <span className="mnav-panel">
              <img
                src="/img/heydovo-logo-dark-tight.svg"
                alt=""
                className="mnav-logo"
                width="120"
                height="22"
              />
              {(["home", ...NAV, "join"] as PageId[]).map((n) => (
                <a key={n} href={href(n)} aria-current={n === id ? "page" : undefined}>
                  {navLabel(n)}
                </a>
              ))}
            </span>
          </details>
        </span>
      </span>
    </header>
  );
}

/* Home hero background: AI-generated overhead flat-lay (GPT Image 2.5 via Treg), cropped props at the edges, empty centre. */
function HeroPhoto() {
  return (
    <>
      <link
        rel="preload"
        as="image"
        type="image/avif"
        imageSrcSet="/img/hero/hero-desktop-1600.avif 1600w"
        imageSizes="100vw"
        media="(min-width: 700px)"
        fetchPriority="high"
      />
      <link
        rel="preload"
        as="image"
        type="image/avif"
        imageSrcSet="/img/hero/hero-mobile-900.avif 900w"
        imageSizes="100vw"
        media="(max-width: 699px)"
        fetchPriority="high"
      />
      <picture className="hero-photo" aria-hidden="true">
        <source
          media="(max-width: 699px)"
          type="image/avif"
          srcSet="/img/hero/hero-mobile-900.avif 900w"
          sizes="100vw"
        />
        <source
          media="(max-width: 699px)"
          srcSet="/img/hero/hero-mobile-900.jpg 900w"
          sizes="100vw"
        />
        <source type="image/avif" srcSet="/img/hero/hero-desktop-1600.avif 1600w" sizes="100vw" />
        <img src="/img/hero/hero-desktop-1600.jpg" alt="" fetchPriority="high" decoding="async" />
      </picture>
      <span className="hero-vignette" aria-hidden="true" />
    </>
  );
}

/* C1 hero band (dark). Home is taller; inner pages get an eyebrow. */
export function Hero({
  id,
  h1,
  lede,
  eyebrow,
  cta = true,
  secondary,
}: {
  id: PageId;
  h1: string;
  lede: string;
  eyebrow?: string;
  cta?: boolean;
  secondary?: [string, string];
}) {
  return (
    <Theme theme={heydovoTheme} mode="dark">
      <section className={id === "home" ? "hero" : "hero hero-inner"} id="top">
        {id === "home" ? <HeroPhoto /> : <span className="hero-pattern" aria-hidden="true" />}
        <Nav id={id} />
        <span className="wrap hero-in">
          {eyebrow && (
            <Text type="supporting" className="eyebrow">
              {eyebrow}
            </Text>
          )}
          <Heading level={1} type="display-1" className="h1">
            {h1}
          </Heading>
          <Text type="large" color="secondary" className="lede" display="block">
            {lede}
          </Text>
          {cta && (
            <span className="cta-row">
              <Button
                variant="primary"
                size="lg"
                label={t("Join the waitlist", "Rejoindre la liste")}
                href={href("join")}
              />
              {secondary && (
                <Link href={secondary[1]} color="inherit" hasUnderline>
                  {secondary[0]}
                </Link>
              )}
            </span>
          )}
          {id === "home" && (
            <span className="hero-info">
              <ChannelIcons size={20} />
              <span className="hero-info-sep" aria-hidden="true" />
              <span>{t("Coming soon across Canada", "Bientôt partout au Canada")}</span>
            </span>
          )}
        </span>
      </section>
    </Theme>
  );
}

/* Cohere certification row -> the five ways to reach Dovo. White band, equal cells, light hairlines, monochrome marks. No claims. */
export type ChannelKey = "sms" | "rcs" | "whatsapp" | "call" | "muse";
export const CHANNELS = (): Record<ChannelKey, [IconC, string]> => ({
  sms: [ISms, t("Text message (SMS)", "Texto (SMS)")],
  rcs: [IRcs, "RCS"],
  whatsapp: [IWhatsApp, "WhatsApp"],
  call: [ICall, t("Phone call", "Appel téléphonique")],
  muse: [IMuse, "Meta Muse"],
});
/* a channel shown as its icon only; the name stays for screen readers, search and hover */
export function ChannelMark({
  k,
  size = 20,
  className = "ch-mark",
}: {
  k: ChannelKey;
  size?: number;
  className?: string;
}) {
  const [Ic, name] = CHANNELS()[k];
  return (
    <span className={className} role="img" aria-label={name} title={name}>
      <Ic width={size} height={size} aria-hidden="true" />
    </span>
  );
}
export function ChannelIcons({ size = 20 }: { size?: number }) {
  const keys: ChannelKey[] = ["sms", "rcs", "whatsapp", "call", "muse"];
  return (
    <ul
      className="ch-icons"
      aria-label={t(
        "Channels: text, RCS, WhatsApp, call, Meta Muse",
        "Canaux : texto, RCS, WhatsApp, appel, Meta Muse",
      )}
    >
      {keys.map((k) => (
        <li key={k}>
          <ChannelMark k={k} size={size} />
        </li>
      ))}
    </ul>
  );
}

export function ChannelStrip() {
  const items: [IconC, string, string][] = [
    [ISms, t("Text", "Texto"), t("Text message (SMS)", "Texto (SMS)")],
    [IRcs, "RCS", t("RCS chat with rich cards", "Clavardage RCS avec cartes enrichies")],
    [IWhatsApp, "WhatsApp", "WhatsApp"],
    [ICall, t("Call", "Appel"), t("Phone call", "Appel téléphonique")],
    [IMuse, "Muse", t("Meta Muse, where available", "Meta Muse, là où offert")],
  ];
  return (
    <section className="strip" aria-labelledby="strip-h">
      <h2 id="strip-h" className="sr-only">
        {t(
          "Reach Dovo by text, RCS, WhatsApp, phone call or Meta Muse",
          "Joignez Dovo par texto, RCS, WhatsApp, appel ou Meta Muse",
        )}
      </h2>
      <ul className="strip-row">
        {items.map(([Ic, label, full]) => (
          <li key={label} className="strip-cell" title={full}>
            <Ic width={64} height={64} className="strip-mark" />
            <span className="strip-label">
              {label}
              <span className="sr-only"> · {full}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* C2 centred H2 + icon columns (3 or 6) */
export function Cols({
  h2,
  items,
  kicker,
  id,
}: {
  h2: string;
  items: [IconC, string, string][];
  kicker?: string;
  id?: string;
}) {
  return (
    <section className="sec sec-centre" id={id}>
      <span className="wrap">
        <Heading level={2} type="display-2" className="centre-h">
          {h2}
        </Heading>
        {kicker && (
          <Text type="large" color="secondary" display="block" className="centre-k">
            {kicker}
          </Text>
        )}
        <ul className={items.length > 3 ? "cols3 six" : "cols3"}>
          {items.map(([ic, h, b]) => (
            <li key={h}>
              <Icon icon={ic} size="lg" color="primary" />
              <Text display="block" className="card-h">
                {h}
              </Text>
              <Text color="secondary" display="block">
                {b}
              </Text>
            </li>
          ))}
        </ul>
      </span>
    </section>
  );
}

/* C3 full-bleed rounded photo panel with a product moment on it */
export function Showcase({
  img,
  children,
  label,
  pos = "50% 12%",
}: {
  img: string;
  children: ReactNode;
  label: string;
  pos?: string;
}) {
  return (
    <section className="showcase-sec" aria-label={label}>
      <span className="wrap">
        <span className="showcase">
          <img src={img} alt="" className="showcase-img" style={{ objectPosition: pos }} />
          <span className="showcase-phone">{children}</span>
        </span>
      </span>
    </section>
  );
}

/* C4/C5/C6 50/50 row: copy one side, art the other */
export function Half({
  h,
  level = 3,
  kicker,
  bullets,
  more,
  art,
  flip,
  id,
  children,
}: {
  h: string;
  level?: 2 | 3;
  kicker?: string;
  bullets?: ReactNode[];
  more?: [string, string];
  art: ReactNode;
  flip?: boolean;
  id?: string;
  children?: ReactNode;
}) {
  return (
    <section className="sec" id={id}>
      <span className={flip ? "wrap half mid flip" : "wrap half mid"}>
        <VStack gap={3} className="col-copy">
          <Heading level={level} type="display-3">
            {h}
          </Heading>
          {kicker && (
            <Text color="secondary" display="block" className="kicker">
              {kicker}
            </Text>
          )}
          {bullets && <Bullets items={bullets} />}
          {children}
          {more && <Arrow to={more[1]}>{more[0]}</Arrow>}
        </VStack>
        <span className="half-art">{art}</span>
      </span>
    </section>
  );
}

/* C4 H2 left, ticks right */
export function Pledge({
  h2,
  bullets,
  more,
  id,
}: {
  h2: string;
  bullets: Bullet[];
  more?: [string, string];
  id?: string;
}) {
  return (
    <section className="sec" id={id}>
      <span className="wrap half">
        <Heading level={2} type="display-2">
          {h2}
        </Heading>
        <VStack gap={3}>
          <Bullets items={bullets} />
          {more && <Arrow to={more[1]}>{more[0]}</Arrow>}
        </VStack>
      </span>
    </section>
  );
}

/* C8 FAQ: H2 left, accordion right; periwinkle rule marks the open item */
export function Faq({
  h2,
  items,
  id = "faq",
  first = true,
}: {
  h2: string;
  items: QA[];
  id?: string;
  first?: boolean;
}) {
  return (
    <section className="sec" id={id}>
      <span className="wrap half">
        <Heading level={2} type="display-2">
          {h2}
        </Heading>
        <span className="faq-list">
          {items.map(([q, a], i) => (
            <span key={q} className="faq-item">
              <Collapsible
                defaultIsOpen={first && i === 0}
                trigger={
                  <span className="faq-q">
                    <Text type="large">{q}</Text>
                  </span>
                }
              >
                <Text color="secondary" display="block" className="faq-a">
                  {a}
                </Text>
              </Collapsible>
            </span>
          ))}
        </span>
      </span>
    </section>
  );
}

/* ---------- waitlist form: client-side only, never posts ---------- */
type Aud = "household" | "vendor";
const CITIES = [
  "Toronto",
  "Brampton / Mississauga",
  "Ottawa",
  "Montréal",
  "Calgary",
  "Edmonton",
  "Winnipeg",
  "Halifax",
  "Vancouver",
];
export function WaitlistForm({ showHead = true }: { showHead?: boolean }) {
  const q =
    typeof location !== "undefined" ? new URLSearchParams(location.search) : new URLSearchParams();
  const [aud, setAud] = useState<Aud>(q.get("aud") === "vendor" ? "vendor" : "household");
  const [name, setName] = useState("");
  const [contact, setContact] = useState("");
  const [city, setCity] = useState<string | null>(null);
  const [kind, setKind] = useState<string | null>(null);
  const [consent, setConsent] = useState(false);
  const [state, setState] = useState<"idle" | "error" | "success">(
    (q.get("state") as "success") === "success" ? "success" : "idle",
  );
  const hh = aud === "household";
  const valid = /\S+@\S+\.\S+/.test(contact) || contact.replace(/\D/g, "").length >= 10;
  const vendorTypes = [
    t("Grocery or food store", "Épicerie ou commerce alimentaire"),
    t(
      "Specialty grocer (African, Caribbean, Asian…)",
      "Épicerie spécialisée (africaine, antillaise, asiatique…)",
    ),
    t("Butcher or bakery", "Boucherie ou boulangerie"),
    t("Plumber", "Plombier"),
    t("Electrician", "Électricien"),
    t("Handyperson", "Homme ou femme à tout faire"),
    t("Cleaner", "Entretien ménager"),
    t("Other trade", "Autre métier"),
  ];
  const cities = [...CITIES, t("Somewhere else", "Ailleurs")].map((c) => ({ value: c, label: c }));
  return (
    <Card padding={5} elevation="none" className="formcard" id="waitlist">
      <VStack gap={4}>
        {showHead && (
          <VStack gap={1}>
            <Heading level={2} type="display-3">
              {t("Get early access", "Accès anticipé")}
            </Heading>
            <Text color="secondary">
              {t(
                "Free to join. We'll tell you when Dovo reaches your city.",
                "Gratuit. On vous avertit quand Dovo arrive dans votre ville.",
              )}
            </Text>
          </VStack>
        )}
        <SegmentedControl
          label={t("I'm signing up as", "Je m’inscris comme")}
          value={aud}
          onChange={(v) => setAud(v as Aud)}
          size="lg"
        >
          <SegmentedControlItem value="household" label={t("Household", "Ménage")} />
          <SegmentedControlItem value="vendor" label={t("Store or trade", "Commerce ou métier")} />
        </SegmentedControl>
        {state === "success" ? (
          <Banner
            status="success"
            title={t("You're on the list", "Vous êtes sur la liste")}
            description={
              hh
                ? t(
                    "We'll text or email you before Dovo opens near you.",
                    "On vous écrira avant l’ouverture de Dovo près de chez vous.",
                  )
                : t(
                    "We'll be in touch to set up your store or trade before customers arrive.",
                    "On vous contactera pour configurer votre commerce avant l’arrivée des clients.",
                  )
            }
          />
        ) : (
          <VStack gap={3}>
            <TextInput
              label={hh ? t("Your name", "Votre nom") : t("Business name", "Nom de l’entreprise")}
              value={name}
              onChange={setName}
              placeholder={hh ? "Adaeze Okafor" : "Mama's Market"}
              size="lg"
            />
            {!hh && (
              <Selector
                label={t("Type of business", "Type d’entreprise")}
                options={vendorTypes.map((v) => ({ value: v, label: v }))}
                value={kind}
                onChange={setKind}
                hasClear
                placeholder={t("Choose one", "Choisir")}
                size="lg"
              />
            )}
            <TextInput
              label={t("Email or mobile number", "Courriel ou cellulaire")}
              value={contact}
              onChange={(v) => {
                setContact(v);
                if (state === "error") setState("idle");
              }}
              placeholder={t("you@email.com or 204 555 0134", "vous@courriel.com ou 514 555 0134")}
              size="lg"
              status={
                state === "error"
                  ? {
                      type: "error",
                      message: t(
                        "Add a full email or a 10-digit mobile number.",
                        "Entrez un courriel complet ou un numéro à 10 chiffres.",
                      ),
                    }
                  : undefined
              }
            />
            <Selector
              label={t("City", "Ville")}
              options={cities}
              value={city}
              onChange={setCity}
              hasClear
              placeholder={t("Choose your city", "Choisissez votre ville")}
              size="lg"
            />
            <CheckboxInput
              value={consent}
              onChange={setConsent}
              label={t(
                "Yes, Hey Dovo can email or text me about the launch. I can unsubscribe anytime.",
                "Oui, Hey Dovo peut m’écrire au sujet du lancement. Je peux me désabonner en tout temps.",
              )}
            />
            <Button
              variant="primary"
              size="lg"
              label={
                hh
                  ? t("Join the waitlist", "Rejoindre la liste")
                  : t("Join as a vendor", "M’inscrire comme commerçant")
              }
              width="100%"
              onClick={() => setState(valid ? "success" : "error")}
            />
            <Text type="supporting" color="secondary">
              {t(
                "Preview only: nothing is sent yet. No spam and no card needed.",
                "Aperçu seulement : rien n’est envoyé pour l’instant. Pas de pourriel, pas de carte.",
              )}
            </Text>
          </VStack>
        )}
      </VStack>
    </Card>
  );
}

/* C7 lead band: mist field, invitation left, white form right */
export function Lead({ h2, sub, bullets }: { h2?: string; sub?: string; bullets?: string[] }) {
  return (
    <section className="lead" id="join">
      <span className="wrap half">
        <VStack gap={4} className="col-copy">
          <Heading level={2} type="display-2">
            {h2 ?? t("Get early access", "Accès anticipé")}
          </Heading>
          <Text type="large" color="secondary">
            {sub ?? t("Free to join, and no card needed.", "Gratuit, et sans carte.")}
          </Text>
          <Bullets
            items={
              bullets ?? [
                t(
                  "Households hear first when Dovo reaches their city.",
                  "Les ménages sont avertis dès que Dovo arrive dans leur ville.",
                ),
                t(
                  "Stores and trades get set up before customers arrive.",
                  "Les commerces et métiers sont configurés avant les clients.",
                ),
                t(
                  "We open in one city first, then across Canada, so tell us where you are.",
                  "On ouvre d’abord dans une ville, puis partout au Canada : dites-nous où vous êtes.",
                ),
              ]
            }
          />
        </VStack>
        <span className="lead-panel">
          <WaitlistForm showHead={false} />
        </span>
      </span>
    </section>
  );
}

/* C10 closing band + C11 footer */
export function Closing() {
  return (
    <section className="closing">
      <span className="closing-field" aria-hidden="true" />
      <span className="wrap closing-in">
        <Heading level={2} type="display-1" className="closing-h">
          {t("Ready when your city is", "Prêt quand votre ville l’est")}
        </Heading>
        <span className="cta-row left">
          <Button
            variant="primary"
            size="lg"
            label={t("Join the waitlist", "Rejoindre la liste")}
            href={href("join")}
          />
          <Link href={href("vendors")} color="inherit" hasUnderline>
            {t("I run a store or a trade", "J’ai un commerce ou un métier")}
          </Link>
        </span>
      </span>
      <img src="/img/dovo.svg" alt="" className="closing-art" aria-hidden="true" />
    </section>
  );
}

export function Footer({ id }: { id: PageId }) {
  const col = (title: string, links: [string, string][]) => (
    <span className="fcol">
      <Text type="supporting" color="secondary" className="fcap">
        {title}
      </Text>
      {links.map(([l, h]) => (
        <a key={l} href={h}>
          {l}
        </a>
      ))}
    </span>
  );
  return (
    <Theme theme={heydovoTheme} mode="dark">
      <footer className="footer">
        <span className="wrap">
          <span className="ftop">
            <img src="/img/heydovo-symbol-dark.svg" alt="" className="fmark" />
            <span className="fgrid">
              {col(t("Households", "Ménages"), [
                [navLabel("how"), href("how")],
                [navLabel("stores"), href("stores")],
                [navLabel("services"), href("services")],
                [t("Safety & payments", "Sécurité et paiements"), href("safety")],
              ])}
              {col(t("Vendors", "Commerçants"), [
                [t("Stores and trades", "Commerces et métiers"), href("vendors")],
                [t("Join as a vendor", "S’inscrire"), href("join") + "?aud=vendor"],
                [t("Vendor FAQ", "FAQ commerçants"), href("faq") + "#vendors"],
              ])}
              {col(t("Help", "Aide"), [
                ["FAQ", href("faq")],
                [t("Early access", "Accès anticipé"), href("join")],
                [t("Privacy", "Confidentialité"), href("safety") + "#privacy"],
              ])}
              {col(t("Language", "Langue"), [
                ["English", PATHS[id].en],
                ["Français", PATHS[id].fr],
              ])}
            </span>
          </span>
          <span className="fbase">
            <img
              src="/img/heydovo-logo-dark-tight.svg"
              alt="hey dovo"
              className="logo foot-logo"
              width="142"
              height="26"
            />
            <Text type="supporting" color="secondary">
              {t(
                "© 2026 Hey Dovo · Dovo is an AI assistant · Example prices are illustrative · Coming soon in Canada",
                "© 2026 Hey Dovo · Dovo est un assistant IA · Prix donnés à titre d’exemple · Bientôt au Canada",
              )}
            </Text>
          </span>
        </span>
      </footer>
    </Theme>
  );
}

/* ---------- product moments ---------- */
export function GroceryChat({ variant = "home" }: { variant?: "home" | "stores" }) {
  const home = variant === "home";
  const fee: [string, string] = [t("Service fee (flat)", "Frais de service (fixes)"), "$2.50"];
  const rows: [string, string][] = home
    ? [
        [t("Plantain × 6", "Plantain × 6"), "$5.94"],
        [t("Long-grain rice, 4 kg", "Riz à grain long, 4 kg"), "$11.49"],
        [t("Onions, 3 lb", "Oignons, 3 lb"), "$3.99"],
        [t("Sandwich bread", "Pain tranché"), "$3.49"],
        [t("Delivery tonight", "Livraison ce soir"), "$6.50"],
        fee,
      ]
    : [
        [t("Sourdough loaf", "Pain au levain"), "$7.50"],
        [t("Croissants × 6", "Croissants × 6"), "$15.00"],
        [t("Eggs, dozen", "Œufs, douzaine"), "$5.49"],
        [t("Delivery Sat 9–10 am", "Livraison sam. 9 h–10 h"), "$6.50"],
        fee,
      ];
  const total = home ? "$33.91" : "$36.99";
  return (
    <Phone
      label={t("Example conversation with Dovo", "Exemple de conversation avec Dovo")}
      channel={home ? undefined : "whatsapp"}
    >
      <ChatMessageList gap={2} density="compact">
        <ChatMessage sender="user">
          <ChatMessageBubble>
            {home
              ? t(
                  "Hi Dovo, plantain, a 4 kg bag of rice, onions and bread tonight please",
                  "Salut Dovo, du plantain, un sac de riz de 4 kg, des oignons et du pain ce soir svp",
                )
              : t(
                  "Sourdough, 6 croissants and a dozen eggs from a bakery near me, Saturday morning",
                  "Un pain au levain, 6 croissants et une douzaine d’œufs d’une boulangerie près de chez moi, samedi matin",
                )}
          </ChatMessageBubble>
        </ChatMessage>
        <ChatMessage sender="assistant">
          <ChatMessageBubble group="first">
            {home
              ? t(
                  "Hi Adaeze, Dovo here (I'm an AI). Nearest open store with everything:",
                  "Bonjour Adaeze, ici Dovo (je suis une IA). Le commerce ouvert le plus proche a tout :",
                )
              : t(
                  "Nearest bakery with all three. Reply MORE for 2 others:",
                  "La boulangerie la plus proche a les trois. Répondez PLUS pour 2 autres :",
                )}
          </ChatMessageBubble>
          <ChatMessageBubble group="last">
            <Quote
              store={home ? "Mama's Market" : "Rise Bakery"}
              sub={
                home
                  ? t("2.8 km · open now", "2,8 km · ouvert")
                  : t("1.4 km · opens 7 am", "1,4 km · ouvre à 7 h")
              }
              rows={rows}
              total={total}
              eta={
                home
                  ? t(
                      "Arrives 6:30–7:30 pm · tracked by text",
                      "Arrivée 18 h 30–19 h 30 · suivi par texto",
                    )
                  : t(
                      "Arrives Sat 9–10 am · tracked by text",
                      "Arrivée sam. 9 h–10 h · suivi par texto",
                    )
              }
            />
          </ChatMessageBubble>
        </ChatMessage>
        <Replies
          items={[
            t(`YES, pay ${total}`, `OUI, payer ${total}`),
            t("More", "Plus"),
            t("Change", "Modifier"),
          ]}
        />
        <ChatMessage sender="user">
          <ChatMessageBubble>{t("YES", "OUI")}</ChatMessageBubble>
        </ChatMessage>
        <ChatMessage sender="assistant">
          <ChatMessageBubble>
            {home
              ? t(
                  "Approve with your PIN and I'll book the courier: heydovo.com/l/••••",
                  "Approuvez avec votre NIP et je réserve le coursier : heydovo.com/l/••••",
                )
              : t(
                  "Your wallet is empty, so here is a one-time pay link for $36.99 (card, Apple Pay or Google Pay): heydovo.com/p/••••",
                  "Votre portefeuille est vide : voici un lien de paiement unique de 36,99 $ (carte, Apple Pay ou Google Pay) : heydovo.com/p/••••",
                )}
          </ChatMessageBubble>
        </ChatMessage>
        <ChatSystemMessage>
          {home
            ? t(
                "Paid $33.91 from your wallet · courier on the way, 6:52 pm",
                "Payé 33,91 $ du portefeuille · coursier en route, 18 h 52",
              )
            : t(
                "Paid $36.99 by link · booked for Saturday",
                "Payé 36,99 $ par lien · prévu samedi",
              )}
        </ChatSystemMessage>
      </ChatMessageList>
    </Phone>
  );
}

export function TradesChat() {
  const opts: [string, string, string][] = [
    ["FixRight Plumbing", t("★ 4.8 · tonight 8:15 pm", "★ 4,8 · ce soir 20 h 15"), "$95"],
    ["AquaPro Plumbing", t("★ 4.9 · tonight 7:40 pm", "★ 4,9 · ce soir 19 h 40"), "$110"],
  ];
  return (
    <Phone
      label={t("Example: booking a plumber with Dovo", "Exemple : réserver un plombier avec Dovo")}
      channel="rcs"
    >
      <ChatMessageList gap={2} density="compact">
        <ChatMessage sender="user">
          <ChatMessageBubble group="first">
            {t(
              "My kitchen sink is leaking under the cabinet",
              "L’évier de la cuisine fuit sous l’armoire",
            )}
          </ChatMessageBubble>
          <ChatMessageBubble group="last">
            <span className="photo-msg">
              <Icon icon={ICamera} size="sm" color="secondary" />
              <span>{t("Photo · under-sink.jpg", "Photo · sous-evier.jpg")}</span>
            </span>
          </ChatMessageBubble>
        </ChatMessage>
        <ChatMessage sender="assistant">
          <ChatMessageBubble group="first">
            {t(
              "Thanks for the photo. Nearest licensed, insured plumbers free tonight, with call-out fee:",
              "Merci pour la photo. Les plombiers licenciés et assurés les plus proches, libres ce soir, avec frais de déplacement :",
            )}
          </ChatMessageBubble>
          <ChatMessageBubble group="last">
            <span className="choices">
              {opts.map(([n, m, p], i) => (
                <span key={n} className={i === 0 ? "choice on" : "choice"}>
                  <span>
                    <b>{n}</b>
                    <span className="quote-sub">{m}</span>
                  </span>
                  <span className="num">{p}</span>
                </span>
              ))}
            </span>
          </ChatMessageBubble>
        </ChatMessage>
        <Replies
          items={[t("FixRight", "FixRight"), t("Fastest", "Le plus rapide"), t("More", "Plus")]}
        />
        <ChatMessage sender="user">
          <ChatMessageBubble>{t("FixRight", "FixRight")}</ChatMessageBubble>
        </ChatMessage>
        <ChatMessage sender="assistant">
          <ChatMessageBubble>
            {t(
              "FixRight Plumbing, tonight 8:15 pm, $95 call-out. A deposit is held until the job is done. YES to book?",
              "FixRight Plumbing, ce soir 20 h 15, 95 $ de déplacement. Un dépôt est retenu jusqu’à la fin du travail. OUI pour réserver?",
            )}
          </ChatMessageBubble>
        </ChatMessage>
        <Replies
          items={[
            t("YES, book it", "OUI, réserver"),
            t("Change", "Modifier"),
            t("Cancel", "Annuler"),
          ]}
        />
      </ChatMessageList>
    </Phone>
  );
}

export function TrackCard() {
  const steps: [string, string, boolean][] = [
    [t("Paid from wallet", "Payé du portefeuille"), "6:02 pm", true],
    [t("Mama's Market accepted", "Mama's Market a accepté"), "6:04 pm", true],
    [t("Courier picked up", "Coursier en route"), "6:31 pm", true],
    [t("Arriving", "Arrivée"), t("about 6:52 pm", "vers 18 h 52"), false],
  ];
  return (
    <Card padding={5} elevation="none" className="mcard" id="track-card">
      <VStack gap={4}>
        <HStack justify="between" vAlign="center">
          <Text type="label" color="secondary">
            heydovo.com/l/••••
          </Text>
          <Badge variant="info" label={t("On the way", "En route")} />
        </HStack>
        <VStack gap={0.5}>
          <Text weight="medium">
            {t("Order from Mama’s Market", "Commande chez Mama’s Market")}
          </Text>
          <Text type="supporting" color="secondary">
            {t("Courier ETA 6:52 pm · 1.2 km away", "Arrivée prévue 18 h 52 · à 1,2 km")}
          </Text>
        </VStack>
        <ol className="timeline">
          {steps.map(([s, tm, done]) => (
            <li key={s} className={done ? "done" : ""}>
              <span className="dot" />
              <Text>{s}</Text>
              <Text type="supporting" color="secondary" className="num">
                {tm}
              </Text>
            </li>
          ))}
        </ol>
        <span className="pickup">
          <Text type="supporting" color="secondary">
            {t("Pickup code", "Code de remise")}
          </Text>
          <span className="code num">4 8 1 7</span>
        </span>
      </VStack>
    </Card>
  );
}

export function PinCard({ locked = false }: { locked?: boolean }) {
  return (
    <Card padding={5} elevation="none" className="mcard" id="pin-card">
      <VStack gap={4}>
        <Text type="label" color="secondary">
          heydovo.com/l/••••
        </Text>
        <VStack gap={0.5}>
          <Text weight="medium">
            {t("Approve $33.91 to Mama's Market", "Approuver 33,91 $ à Mama's Market")}
          </Text>
          <Text type="supporting" color="secondary">
            {t("From your Dovo wallet · balance $100.00", "Du portefeuille Dovo · solde 100,00 $")}
          </Text>
        </VStack>
        {locked ? (
          <Banner
            status="warning"
            title={t("Payments locked", "Paiements bloqués")}
            description={t(
              "Five wrong tries. Reset your PIN to pay from the wallet again.",
              "Cinq essais erronés. Réinitialisez votre NIP pour payer du portefeuille.",
            )}
          />
        ) : (
          <VStack gap={2}>
            <Text type="supporting" color="secondary">
              {t("Enter your PIN", "Entrez votre NIP")}
            </Text>
            <PinDots filled={3} />
          </VStack>
        )}
        <Button variant="secondary" label={t("Forgot PIN?", "NIP oublié?")} />
      </VStack>
    </Card>
  );
}

export function TopUpCard() {
  return (
    <Card padding={5} elevation="none" className="mcard wallet">
      <VStack gap={3}>
        <Text type="label" color="secondary">
          {t("Wallet balance", "Solde du portefeuille")}
        </Text>
        <span className="money num">
          {lang() === "fr" ? (
            <>
              66<small>,09</small> <sup>$</sup>
            </>
          ) : (
            <>
              <sup>$</sup>66<small>.09</small>
            </>
          )}
        </span>
        <SegmentedControl
          label={t("Top up amount", "Montant de la recharge")}
          value="50"
          onChange={() => {}}
        >
          <SegmentedControlItem value="25" label={t("$25", "25 $")} />
          <SegmentedControlItem value="50" label={t("$50", "50 $")} />
          <SegmentedControlItem value="100" label={t("$100", "100 $")} />
          <SegmentedControlItem value="custom" label={t("Custom", "Autre")} />
        </SegmentedControl>
        <Button
          label={t("Top up $50 with Stripe Checkout", "Recharger 50 $ avec Stripe Checkout")}
          width="100%"
        />
      </VStack>
    </Card>
  );
}

export function PayLinkCard() {
  const rows: [string, string][] = [
    [t("Order total", "Total de la commande"), "$42.10"],
    [t("From your wallet", "Du portefeuille"), "−$15.00"],
  ];
  return (
    <Card padding={5} elevation="none" className="mcard" id="paylink-card">
      <VStack gap={4}>
        <HStack justify="between" vAlign="center">
          <Text type="label" color="secondary">
            heydovo.com/p/••••
          </Text>
          <Badge variant="info" label={t("Expires in 30 min", "Expire dans 30 min")} />
        </HStack>
        <span className="quote">
          {rows.map(([k, v]) => (
            <span className="qrow" key={k}>
              <span>{k}</span>
              <span className="num">{v}</span>
            </span>
          ))}
          <span className="qrow total">
            <span>{t("Pay now", "À payer")}</span>
            <span className="num">$27.10</span>
          </span>
        </span>
        <VStack gap={2}>
          <Button
            label={t("Pay $27.10 with Apple Pay", "Payer 27,10 $ avec Apple Pay")}
            width="100%"
          />
          <Button
            variant="secondary"
            label={t("Card or Google Pay", "Carte ou Google Pay")}
            width="100%"
          />
        </VStack>
        <Text type="supporting" color="secondary">
          {t(
            "One-time link for the exact amount. No PIN needed; the store never sees your card.",
            "Lien unique pour le montant exact. Sans NIP; le commerce ne voit jamais votre carte.",
          )}
        </Text>
      </VStack>
    </Card>
  );
}

export function VendorCard() {
  return (
    <Card padding={4} elevation="none" className="vcard" id="vendor-card">
      <VStack gap={3}>
        <HStack justify="between" vAlign="center">
          <Badge variant="info" label={t("New order · paid", "Nouvelle commande · payée")} />
          <Text type="supporting" color="secondary" className="num">
            {t("Accept in 0:45", "Accepter 0:45")}
          </Text>
        </HStack>
        <VStack gap={0.5}>
          <Text weight="medium">
            {t("Plantain × 6 · Rice 4 kg · 2 more", "Plantain × 6 · Riz 4 kg · 2 autres")}
          </Text>
          <Text type="supporting" color="secondary">
            {t(
              "Adaeze O. · courier pickup 6:15 pm · number hidden",
              "Adaeze O. · ramassage 18 h 15 · numéro masqué",
            )}
          </Text>
        </VStack>
        <ProgressBar
          label={t("Time left to accept", "Temps pour accepter")}
          isLabelHidden
          value={45}
          max={60}
        />
        <HStack gap={2}>
          <Button label={t("Decline", "Refuser")} variant="secondary" />
          <span className="grow">
            <Button label={t("Accept $24.91", "Accepter 24,91 $")} width="100%" />
          </span>
        </HStack>
      </VStack>
    </Card>
  );
}

export function AskChat() {
  return (
    <Phone
      label={t("Example: asking Dovo a question", "Exemple : poser une question à Dovo")}
      channel="sms"
    >
      <ChatMessageList gap={2} density="compact">
        <ChatMessage sender="user">
          <ChatMessageBubble>
            {t("Are you a real person?", "Êtes-vous une vraie personne?")}
          </ChatMessageBubble>
        </ChatMessage>
        <ChatMessage sender="assistant">
          <ChatMessageBubble>
            {t(
              "No, I'm Dovo, an AI assistant 🙂 A person from the Hey Dovo team can join this chat any time you ask.",
              "Non, je suis Dovo, un assistant IA 🙂 Une personne de l’équipe peut se joindre à la conversation quand vous voulez.",
            )}
          </ChatMessageBubble>
        </ChatMessage>
        <ChatMessage sender="user">
          <ChatMessageBubble>
            {t("Can we continue in French?", "Et en anglais, ça marche aussi?")}
          </ChatMessageBubble>
        </ChatMessage>
        <ChatMessage sender="assistant">
          <ChatMessageBubble>
            {t(
              "Bien sûr. On continue en français.",
              "Of course. We can switch to English any time.",
            )}
          </ChatMessageBubble>
        </ChatMessage>
      </ChatMessageList>
    </Phone>
  );
}

/* Generic mist tile holding a product card (Cohere C5 collage) */
export function Tile({
  children,
  photo,
  alt,
}: {
  children: ReactNode;
  photo?: string;
  alt?: string;
}) {
  return (
    <span className="collage">
      <span className="tile tile-main">{children}</span>
      {photo && <img src={photo} alt={alt ?? ""} className="tile tile-photo" />}
    </span>
  );
}
export function PhotoArt({
  src,
  alt,
  children,
  chips,
}: {
  src: string;
  alt: string;
  children?: ReactNode;
  chips?: [IconC, string][];
}) {
  return (
    <span className="vend-art">
      <span className="vend-photo-wrap">
        <img src={src} alt={alt} className="vend-photo" />
        {children}
      </span>
      {chips && (
        <span className="chips">
          {chips.map(([ic, c]) => (
            <span key={c} className="chip">
              <Icon icon={ic} size="sm" color="secondary" />
              <Text type="supporting">{c}</Text>
            </span>
          ))}
        </span>
      )}
    </span>
  );
}
