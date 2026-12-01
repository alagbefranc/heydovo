# Hey Dovo public website: design research

For docs/BUILD_PLAN.md step 4 (`packages/ui` + `apps/website`). Research only: nothing here is code for the product. Date: 2026-12-01. The owner's decisions on it are D-065 (docs/DECISIONS.md); the colour values are in §4.0.

Method: the `refero-design` skill (styles, then screens, then flows; reference lock; decision ledger), all eight of its craft references, and the SEO skill. Every choice below names its source: a Refero style, screen or flow with its id, a craft rule, or a constraint from the repo docs.

Three things to know before reading:

(Decided since: the owner's answers to the conflicts below are D-065; the colour values are §4.0.)

1. **The Refero MCP tool could not return the primary style.** `refero_get_style` answered `INVALID_STYLE_UUIDS` for `c6136c4a-9e89-4dc5-93d3-e1adf58dbc2f`, and no search surfaced it. Its full text was taken from the public style page instead; it is kept outside this public repository (Refero's terms of use).
2. **The style's own text misdescribes its main typeface.** It calls Apk Galeria "serif-influenced" and suggests serif substitutes. The style's preview image shows a regular-weight grotesque sans. The font plan follows the image.
3. **Two conflicts need the owner's decision** (open questions 1 and 2): the chosen style against the brand tokens recorded in `docs/design/VENDOR_PORTAL.md`, and the style's "never realistic photography" rule against the request for photographs. Each has a recommended resolution below, and the plan is written to that recommendation.

---

## 1. Brief

```text
Designing the public website (landing page, /start, legal pages, vendor call to action)
for Canadian households, with African-Canadian households and the owners of African and
specialty grocery stores first, plus tradespeople, on web (phone first: a cheap Android on 4G).
Goal: understand Dovo in one screen and start a text conversation in one tap.
Tone: a capable friend who runs errands. Plain, warm, exact about money. Not a tech pitch.
Main objection/risk: "Is it safe to pay by text, and is anyone real behind this?" Also the
provider reviewers (Stripe, Meta, Google RCS) who look for a real business with clear terms.
Must remember: the conversation is the product. The page shows a real-looking exchange that
ends in a summary, a yes and a PIN, never in a command word.
Constraints: Invisibletech style as the primary source (owner's choice). Static pages, no forms,
no logins, no cookies, CSP without inline scripts, EN and FR, WCAG 2.2 AA, 44 px touch targets,
Astryx components themed through packages/ui, token names from docs/design/VENDOR_PORTAL.md.
Copy says Dovo is an AI assistant. No vendor or customer phone numbers.
Research needed: styles, screens, flows.
Path: visual exploration (three options on one base, section 9), then direct build of the chosen one.
```

---

## 2. Research summary

| Layer | Searched | Opened in full |
|---|---|---|
| Styles | 5 queries, about 50 previews | 3: the primary (from its public page), WhatsApp, Airmee |
| Screens (web) | 5 queries, about 50 previews | 6 |
| Flows (web) | 1 query, 10 previews | 2 |
| Craft references | all 8 bundled files | anti-ai-slop, typography, color, copywriting, craft-details, icons, motion, visual-workflow |
| SEO skill | `SKILL.md` | its `references/` files are not installed, so only the rules in `SKILL.md` were applied |

What each reference contributed:

| Reference | Id | Contribution |
|---|---|---|
| **Invisibletech, "Editorial sketchbook on graph paper"** (style, primary) | `c6136c4a-9e89-4dc5-93d3-e1adf58dbc2f` | Everything structural: white dot-grid canvas, near-monochrome palette, two-tone headline, uppercase mono eyebrow with a blue dot, pills and 1 px hairlines, no shadows or gradients, lime for the one conversion action, small framed tiles scattered around a centred hero, two-column section rhythm |
| WhatsApp, "everyday closeness, vivid green" (style) | `62fda8fb-276b-4e38-a3e5-ed58d3e7fcb2` | One detail: message fragments that overlap the edge of a real photograph, so the person and the product share a frame |
| Airmee, "speed in soft focus" (style) | `22e4f98f-f432-45ce-af9e-519015b95a7c` | One detail: how photographs sit in a black, white and grey system (evidence of use, each in a different framing, restrained cool exposure, subject reaching the frame edge). It also confirms the primary's two-tone statement and mono eyebrow in a delivery business |
| Square, text message marketing intro (screen) | `d18c51a0-581f-4f2f-9789-137cb12c19c9` | A sample message shown as the product evidence beside the promise, with one primary action |
| Hers, "here's what's next" (screen) | `7d3715c9-223b-4413-a764-15a066f92a1c` | Three steps as a vertical connected list: number, title, one line, a photo per step |
| ClassPass, partners (screen) | `f9db95d8-7819-4b66-b845-abef67c649a7` | Vendor page logic: who it is for, how it works, the kinds of business that fit, then the sign-up action |
| Lovable, Terms of Service (screen) | `26ce925b-a5f6-4d07-8a77-4ba25b5762b8` | Legal header: version, title, last updated and effective date, then one narrow reading column with no cards |
| Outchat, Terms of Service (screen) | `39aac8a9-45d2-429d-b08c-4ff2e507b509` | Effective date directly under the title, numbered sections, spacing instead of rules or boxes |
| Revolut, get the app (screen) | `16ed4656-eadb-4762-81f2-2677ff2b5a91` | Desktop hand-off to the phone: one heading, one instruction, a centred QR code, then "or" a second route |
| Revolut, "Download app via SMS or QR" (flow) | `79` | Two routes offered together, an error state, and a plain confirmation at the end |
| Douze, "Suggest a spot" (flow) | `6736` | A customer suggesting a store the brand should carry. Dovo does this by text, not by form (the site has no forms), so only the idea is used: "Don't see your store? Text us its name." |

Seen in search but not opened (preview level only): Square merchant onboarding (flow `1952`) and Shopify merchant signup (flow `5390`), both starting from a marketing call to action that leads straight to account creation, which is what the vendor callout does by linking to the vendor portal. Skillshare terms (`d2712129-bad7-45d7-9ac4-5257d073bad8`) for a table of contents. Square "here is your number" (`94aecfab-b1f1-4c50-b52c-138f03b167bf`) for a large number with a copy button. Wealthsimple QR page (`33f722e6-78a2-4caa-8627-1b24f7c2ff89`).

---

## 3. Reference lock

```text
Primary reference/direction:
  Invisibletech, "Editorial sketchbook on graph paper" (c6136c4a-9e89-4dc5-93d3-e1adf58dbc2f).
  Adapted, not cloned: its structure and role rules are kept; its exact hex values and its
  two proprietary typefaces are replaced by Hey Dovo's own (section 4), and its drawings of
  basketball players, cars and a globe are replaced by Hey Dovo's subjects.

Preserve:
  1. White canvas with a faint dot grid; small framed tiles pinned asymmetrically around the hero.
  2. Near-monochrome page: ink and stepped greys do almost all the work. Exactly two colours
     carry meaning: blue for wayfinding, lime for the one conversion action.
  3. Two-tone headline: first phrase in ink, the next phrase in grey, same face, size and weight.
  4. Two voices in type: a sans for everything a person would say; uppercase, wide-tracked mono
     for labels (eyebrows, nav, tabs, badges, button labels), never longer than four words.
     A 6 px blue dot before every section eyebrow.
  5. Pills (9999 px) for buttons and badges, 12 px cards and panels, 1 px hairlines, no shadows,
     no gradients. Sections in two columns (about 40 / 50), card grids in twos, never threes.

Borrow only:
  1. WhatsApp (62fda8fb): message fragments overlapping the edge of a photograph.
  2. Airmee (22e4f98f): photographs as evidence of use, in clearly different framings, cool and
     restrained, subject reaching the frame edge, clipped at the card corner.

Role rules:
  - Lime (#DCF58F) is the "Text Dovo" action and nothing else. Once per viewport. Never a
    background, border, badge, icon, hover state or a colour staged in a photograph's frame.
  - Blue is wayfinding only: eyebrow dots, link text, small icons, hand-drawn marks. Never a
    button fill or a large surface.
  - The lime pill and the black pill never sit in the same row.
  - The mono face is never used for a sentence. The sans is never set in capitals.
  - The pale blue panel frames a product preview or a walkthrough banner. It is not a generic card.
  - Periwinkle (#9FB2F0, the brand's "message" colour) appears only inside the conversation
    mock-up, as it does in the vendor dashboard design.
  - Ink (#111B28), never #000000.

Media strategy:
  Three kinds, as in the source: (1) small framed tiles, (2) a product preview drawn in code,
  (3) a plain proof strip. The source fills the tiles with flat drawings and says "never
  realistic photography". The owner asked for photographs. Resolution (open question 2):
  photographs take the tile role, flat on the page (12 px corners, 1 px hairline, no shadow),
  graded cool and quiet so the page stays monochrome first; thin single-line drawn marks in blue
  (a circle round an item, an arrow to a message) keep the sketchbook trait. The conversation
  is real HTML text in a hairline frame, not a picture of a phone. Photo slots: 4:5, 1:1 and 3:2.

Reject:
  - Warm cream canvas, serif headline, one italic or coloured word, terracotta or olive accents.
  - Indigo or violet. Gradient blobs. Glass panels. Drop shadows. Emoji as icons.
  - Three equal feature cards with an icon on top. Left accent stripes.
  - A CSS drawing of a phone, or a fake phone bezel, as the hero.
  - Lime or blue spreading into backgrounds. A dark page.
  - Softening 12 px cards to the 20 px used in the vendor dashboard, or squaring the pills.
  - Logos of companies that have not agreed to be shown. Invented testimonials or numbers.

Token commitments (superseded by §4.0, D-065: the values below are the blend the owner turned down):
  background #FFFFFF with dot grid (dots #DDE2E8, 1 px, 24 px pitch)
  type       Funnel Display (headlines), Funnel Sans (body), JetBrains Mono (labels)
  accent     wayfinding blue #3A68E0; conversion lime #DCF58F with ink text
  radius     9999 px pills, 12 px cards and photo tiles, 8 px nested frames
  border     1 px #DDE2E8; controls #7A838F; no box-shadow anywhere
  imagery    photo tiles in the vignette role, cool-neutral grade, blue-black shadows
```

---

## 4. Tokens

### 4.0 Decided values (D-065): these replace every colour value and the label font in 3, 4.1, 4.2 and 4.3

The owner chose the style as-is over the blend this section first proposed. The website (`apps/website`, and the `packages/ui` theme it uses) takes the source's own colours in the source's roles. The token names are those of 4.2, so there is one set of names; only the values below change. Everything in 4.2 that is not a colour or a font (type scale, spacing, radius, motion, grid) stands. The vendor and admin portals keep docs/design/VENDOR_PORTAL.md until their own steps decide (D-065, "Open").

**Light (the website's theme)**

| Token | Value | Role | Contrast |
|---|---|---|---|
| `--color-canvas` | `#FFFFFF` | Page background, with the dot grid | |
| `--color-surface` | `#FFFFFF` | Cards, frames, the conversation frame | |
| `--color-soft` | `#EFEFEF` | Badges, secondary pill, quiet bands | |
| `--color-tint` | `#E6F1FF` | Product preview and walkthrough panels only | |
| `--color-ink` | `#0F0F0F` | The black pill, the wordmark, the one dark chapter | 19.2:1 with white |
| `--color-ink-raised` | `#222222` | A frame inside the dark chapter | |
| `--color-text` | `#0F0F0F` | Text | 19.2:1 on white, 16.8:1 on tint |
| `--color-text-muted` | `#4C4C4C` | Secondary text, captions | 8.6:1 on white, 7.5:1 on tint and soft |
| `--color-text-echo` | `#898989` | The second phrase of a two-tone headline, 24 px and larger only | 3.5:1 on white (AA large text) |
| `--color-on-dark` | `#FFFFFF` | Text in the dark chapter | 19.2:1 on ink |
| `--color-on-dark-muted` | `#B2B2B2` | Secondary text in the dark chapter | 9.0:1 on ink, 7.5:1 on ink-raised |
| `--color-hairline` | `#DBDBDB` | Dividers, card and photo borders, grid dots | |
| `--color-control-border` | `#4C4C4C` | Input and control borders | 8.6:1 on white |
| `--color-wayfinding` | `#0C76FE` | The 6 px dot before labels, drawn marks, small icons: never text, never a fill | 4.2:1 on white: not for text |
| `--color-wayfinding-strong` | `#0164E3` | Link text and the focus ring (the wayfinding blue darkened, same hue) | 5.3:1 on white, 4.7:1 on tint and soft |
| `--color-link-on-dark` (new) | `#3A90FE` | Links and the focus ring in the dark chapter (the wayfinding blue lightened, same hue) | 6.0:1 on ink, 5.0:1 on ink-raised |
| `--color-cta` | `#DCF58F` | The one conversion action per screen ("Text Dovo"): never a background, icon or hover state elsewhere | |
| `--color-on-cta` | `#0F0F0F` | Text on the action | 16.0:1 |
| `--color-cta-pressed` | `#CDE87C` | The action's hover and press (derived: a darker step of the same hue) | ink on it 14.1:1 |
| `--color-message` | `#E6F1FF` | The customer's bubbles (derived from the tint: the source has no bubbles) | ink on it 16.8:1 |
| `--color-message-reply` | `#EFEFEF` | Dovo's bubbles (derived from the soft surface) | ink on it 16.7:1 |

The two bubble colours are about 1.1:1 against each other and against white, so a bubble also carries a 1 px `--color-hairline` border, and the sender is shown by side and a small label, never by colour alone.

`--focus-ring` is `2px solid var(--color-wayfinding-strong)`, and `var(--color-link-on-dark)` inside the dark chapter.

**Dark (derived: the source has no dark theme)**

| Token | Value | Contrast |
|---|---|---|
| `--color-canvas` | `#0F0F0F` | |
| `--color-surface`, `--color-soft`, `--color-tint`, `--color-ink-raised` | `#222222` | |
| `--color-text`, `--color-on-dark` | `#FFFFFF` | 19.2:1 on canvas, 15.9:1 on surface |
| `--color-text-muted`, `--color-on-dark-muted` | `#B2B2B2` | 9.0:1, 7.5:1 |
| `--color-text-echo` | `#9D9D9D` | 7.1:1, 5.9:1 |
| `--color-hairline` | `rgba(255, 255, 255, 0.12)` | |
| `--color-control-border` | `#898989` | 5.5:1 on canvas |
| `--color-wayfinding` | `#0C76FE` (non-text) | 4.6:1 on canvas |
| `--color-wayfinding-strong` | `#3A90FE` | 6.0:1, 5.0:1 |
| `--color-cta`, `--color-on-cta`, `--color-cta-pressed` | as light | 16.0:1 |
| `--color-message`, `--color-message-reply` | `#222222` with a `--color-hairline` border | 15.9:1 |

This dark set is for the website only (the portals keep §4.3 and docs/design/VENDOR_PORTAL.md). Whether the website offers it at all, or ships light only like the source, is decided at step 4.

Fonts: `--font-display` Funnel Display and `--font-body` Funnel Sans, both free on Google Fonts; `--font-label` is Funnel Sans at weight 500, uppercase, `--tracking-label` 0.12em, with the 6 px wayfinding dot (critique.md; no third family, so not JetBrains Mono). Radius: pills for buttons and chips, 12 px for cards. No shadows or gradients.

### 4.1 How the source was adapted

The source style's full text is kept outside this public repository (Refero's terms of use); the values used are in 4.0. The source's exact palette, typefaces and hero drawings together are another company's identity, so the roles are kept and the values come from Hey Dovo wherever the brand already has one. Brand values are the ones recorded in `docs/design/VENDOR_PORTAL.md` (read from heydovo.com on 2026-11-28). If the Figma file says otherwise, Figma wins.

| Role in the source | Source value | Hey Dovo value | Why |
|---|---|---|---|
| Canvas | `#ffffff` | `#FFFFFF` | Kept. The brand's `#EDF0F4` moves to the soft surface role on this site |
| Deepest tone (text, black pill, logo) | `#0f0f0f` Carbon Ink | `#111B28` brand ink | Same role, the brand's own near-black. 17.3:1 on white |
| Layered dark surface | `#222222` Graphite | `#1B222B` brand inkRaised | Same role |
| Secondary text | `#4c4c4c` Iron, `#606060` Steel | `#616A75` brand textMuted | 5.5:1 on white, 4.8:1 on the soft and tinted surfaces |
| Second phrase of a two-tone headline | `#898989` Slate | `#898989` at 24 px and larger; `#616A75` below 24 px | `#898989` is 3.5:1 on white: passes AA for large text only (color.md, section 4) |
| Hairline | `#dbdbdb` Ash | `#DDE2E8` brand hairline | Same role |
| Control border | `#4c4c4c` | `#7A838F` brand controlBorder | 3.8:1, meets the 3:1 rule for controls |
| Soft surface | `#efefef` Mist | `#EDF0F4` brand canvas | Same role |
| Tinted panel | `#e6f1ff` Ice Blue | `#E6F1FF` | Kept: the brand has no equivalent. Check against Figma |
| Wayfinding accent | `#0c76fe` Cobalt Spark | `#3A68E0` brand blue; `#2955D3` on hover and on tinted surfaces | Source cobalt is 4.17:1 on white and fails AA as link text. Brand blue is 4.96:1; `#2955D3` is 5.5:1 on the tinted panel |
| Conversion action | `#dcf58f` Lime Glow | `#DCF58F` | Kept: it is the style's signature and the brand has no conversion colour of its own. Ink on lime is 14.5:1 |
| Message bubbles | none | `#9FB2F0` brand message | Brand role, used only inside the conversation mock-up. Ink on it is 8.3:1 |
| Human-voice typeface | Apk Galeria (proprietary) | Funnel Display + Funnel Sans | The brand's own faces; a grotesque sans like the source in its preview |
| Label typeface | Apkpraktikal (proprietary) | JetBrains Mono | One of the three substitutes the style names |

One role differs from the vendor dashboard and is the heart of open question 1: there, `#3A68E0` fills the main button and is "never a link"; in the chosen style, blue is never a fill and lime is the button. On the website the style's rule is followed.

### 4.2 CSS custom properties (website theme, light)

Names follow the token names in `docs/design/VENDOR_PORTAL.md` (`color.ink` becomes `--color-ink`), as `packages/ui/CLAUDE.md` requires. New names are marked.

```css
:root {
  color-scheme: light;

  /* Colour: surfaces */
  --color-canvas: #FFFFFF;        /* page background. Website theme value; the portal theme keeps #EDF0F4 */
  --color-surface: #FFFFFF;       /* cards, frames, the conversation frame */
  --color-soft: #EDF0F4;          /* NEW. badges, secondary pill, quiet bands */
  --color-tint: #E6F1FF;          /* NEW. product preview and walkthrough panels only */
  --color-ink: #111B28;           /* text, black pill, the one dark chapter */
  --color-ink-raised: #1B222B;    /* a frame inside the dark chapter */

  /* Colour: text */
  --color-text: #111B28;
  --color-text-muted: #616A75;    /* secondary text, captions */
  --color-text-echo: #898989;     /* NEW. second phrase of a two-tone headline, 24 px and up only */
  --color-on-dark: #F4F6F9;
  --color-on-dark-muted: #B4BBC5; /* 9.0:1 on ink */

  /* Colour: lines */
  --color-hairline: #DDE2E8;      /* dividers, card and photo borders, grid dots */
  --color-control-border: #7A838F;

  /* Colour: the two accents (roles are part of the token) */
  --color-wayfinding: #3A68E0;        /* NEW name, value of color.primary. dots, links, small icons, drawn marks */
  --color-wayfinding-strong: #2955D3; /* value of color.primaryDeep. link hover; links on tint or soft surfaces */
  --color-cta: #DCF58F;               /* NEW. the "Text Dovo" pill, once per viewport */
  --color-on-cta: #111B28;
  --color-cta-pressed: #CDE87C;       /* NEW, derived (a darker step of the same hue) for hover and press */

  /* Colour: conversation mock-up only */
  --color-message: #9FB2F0;       /* the customer's bubbles */
  --color-message-reply: #EDF0F4; /* Dovo's bubbles */

  /* Type: families */
  --font-display: "Funnel Display", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-body: "Funnel Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-label: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace; /* NEW */

  /* Type: scale. The source's eight steps; tracking in em (typography.md section 8) */
  --text-caption: 0.75rem;      --leading-caption: 1.4;     --tracking-caption: 0.02em;
  --text-body-sm: 0.875rem;     --leading-body-sm: 1.45;    --tracking-body-sm: 0;
  --text-body: 1rem;            --leading-body: 1.5;        --tracking-body: 0;
  --text-subheading: 1.125rem;  --leading-subheading: 1.4;  --tracking-subheading: -0.009em;
  --text-heading-sm: 1.5rem;    --leading-heading-sm: 1.2;  --tracking-heading-sm: -0.01em;
  --text-heading: clamp(1.75rem, 1.2rem + 2.2vw, 2.25rem);  --leading-heading: 1.2;     --tracking-heading: -0.014em;
  --text-heading-lg: clamp(2rem, 1.2rem + 3.4vw, 3rem);     --leading-heading-lg: 1.1;  --tracking-heading-lg: -0.018em;
  --text-display: clamp(2.5rem, 1.3rem + 5.2vw, 4rem);      --leading-display: 1.05;    --tracking-display: -0.03em;

  /* Type: labels (mono, uppercase) */
  --text-label: 0.8125rem;  --tracking-label: 0.12em;        /* eyebrows, nav, tabs, badges */
  --text-label-sm: 0.75rem; --tracking-label-sm: 0.08em;
  --text-button: 0.8125rem; --tracking-button: 0.06em;       /* source 0.05em, raised to the 0.06em floor for capitals */

  /* Type: weights. Three in total */
  --weight-regular: 400;   /* body, display headline */
  --weight-medium: 500;    /* subheadings, labels */
  --weight-bold: 700;      /* mono button labels only */

  /* Space: 4 px base, the source scale */
  --space-1: 4px;  --space-2: 8px;   --space-3: 12px;  --space-4: 16px;  --space-5: 20px;
  --space-6: 24px; --space-8: 32px;  --space-10: 40px; --space-12: 48px; --space-16: 64px;
  --space-20: 80px; --space-30: 120px;
  --page-max: 1280px;
  --page-gutter: clamp(16px, 5vw, 40px);
  --section-gap: clamp(64px, 9vw, 120px);   /* source: 80 to 120 px */
  --card-padding: 24px;
  --measure: 65ch;                          /* reading width; legal pages */

  /* Shape */
  --radius-pill: 9999px;   /* buttons, badges, nav pills */
  --radius-card: 12px;     /* cards, panels, photo tiles, QR card */
  --radius-inner: 8px;     /* a frame nested in a card */
  --radius-bubble: 16px;   /* provisional; take the ActivityBubble value from packages/ui when it exists */
  --border-hairline: 1px solid var(--color-hairline);
  --size-touch: 44px;      /* minimum */
  --size-touch-main: 48px; /* the main action */

  /* Elevation: there is none. Depth is tone and hairlines */
  --shadow-none: none;
  --focus-ring: 2px solid var(--color-wayfinding-strong);
  --focus-offset: 2px;

  /* Dot grid */
  --grid-dot: radial-gradient(circle, var(--color-hairline) 1px, transparent 1.5px);
  --grid-pitch: 24px;

  /* Motion (motion.md section 5) */
  --duration-fast: 120ms;     /* hover, press, focus */
  --duration-default: 200ms;  /* one message appearing, a details row opening */
  --duration-slow: 320ms;
  --ease-out: cubic-bezier(0, 0, 0.2, 1);
  --ease-in: cubic-bezier(0.4, 0, 1, 1);
  --ease-in-out: cubic-bezier(0.4, 0, 0.2, 1);
  --motion-distance: 8px;
}

@media (prefers-reduced-motion: reduce) {
  :root { --duration-fast: 0ms; --duration-default: 0ms; --duration-slow: 0ms; --motion-distance: 0px; }
}
```

Component rules that follow from the tokens:

- **Pills.** Source padding is 10 px by 20 px (about 40 px tall). Hey Dovo needs 44 px minimum and 48 px for the main action (`packages/ui/CLAUDE.md`), so pills are 44 or 48 px tall with 24 px side padding. Label in mono 13 px, weight 700, uppercase.
- **States.** Hover is one step darker, 120 ms, ease-out. Press is `scale(0.98)`. Focus is the ring above on `:focus-visible`. No `transition: all`.
- **The dot grid** is the only use of a gradient function, and it draws dots, not a colour blend. It sits behind the hero and the closing band only.

### 4.3 Dark

The source is a light-only style ("Theme: light"). Its only dark element is a dark surface for an inverted section or card. The website therefore ships light only, which is also the anti-slop default (anti-ai-slop.md, tell 3).

`packages/ui` needs a dark Astryx theme for the portals. The values below are derived from the brand tokens, not from the source, and are untested with photographs. They need the owner's sign-off before use.

```css
[data-theme="dark"] {            /* derived, not from the source */
  color-scheme: dark;
  --color-canvas: #111B28;
  --color-surface: #1B222B;
  --color-soft: #1B222B;
  --color-tint: #1B222B;
  --color-text: #F4F6F9;         /* 16.0:1 */
  --color-text-muted: #B4BBC5;   /* 9.0:1 */
  --color-text-echo: #979FAA;    /* 6.5:1 */
  --color-hairline: rgba(244, 246, 249, 0.12);
  --color-control-border: #7A838F;   /* 4.5:1 */
  --color-wayfinding: #8FB0FF;       /* derived; 8.1:1 on ink */
  --color-wayfinding-strong: #9FB2F0;
  --color-cta: #DCF58F;  --color-on-cta: #111B28;   /* 14.5:1 either way */
}
```

The one dark chapter on the landing page (payment and safety) uses `--color-ink` as its background with `--color-on-dark` text. That is the source's "dark surface" role, not a theme.

### 4.4 Font licensing

| Family | Role | Licence | Notes |
|---|---|---|---|
| Funnel Display | Headlines, 24 px and up | Free: SIL Open Font License, on Google Fonts | Already the brand's display face per `docs/design/VENDOR_PORTAL.md`. Confirm the licence file when the font is added |
| Funnel Sans | Body and interface text | Free: SIL Open Font License, on Google Fonts | Already the brand's body face. Variable file: one request for 400 and 500 |
| JetBrains Mono | Uppercase labels and button text | Free: SIL Open Font License, on Google Fonts | Named by the style as a substitute for its label face. Subset to capitals, digits and French capitals (É È À Ç Ô Û): a few kilobytes |
| Apk Galeria, Apkpraktikal | The source's faces | Proprietary to Invisible; no public licence found | Not used |
| GT Sectra, Tiempos Text | Substitutes the style names | Paid commercial licences (Grilli Type, Klim) | Rejected: they are serifs, and the source face is a sans in its preview |
| Newsreader | Substitute the style names | Free (OFL) | Rejected for the same reason |

Self-host all fonts as WOFF2 from `www.heydovo.com`: the CSP allows `self` only, so no Google Fonts requests. `font-display: swap` with a size-adjusted system fallback to avoid layout shift. Typography.md asks for two families at most: Funnel Display and Funnel Sans are one superfamily, and the mono is a small subset used only for labels, which is the style's defining trait.

---

## 5. Page plans

Shared rules for every page:

- **One lime pill per viewport.** It lives in the sticky top bar as "TEXT DOVO". Because the bar is always visible, every in-page action is a black pill or a text link. This is exactly how the source does it (lime in the bar, black in the hero).
- **No cards unless the container is something a person acts on** (anti-ai-slop.md, tell 2). Sections are columns, hairlines and media. The only bordered containers: the conversation frame, photo tiles, the QR card, the tinted vendor panel.
- **Headings** use `text-wrap: balance`; body uses `text-wrap: pretty`. One `h1` per page.
- **Icons**: one outline set at 1.5 px stroke, 20 px (the source's spec; icons.md "one language per product"). Use the Astryx icon set if it has an outline style at that weight; otherwise adding Lucide is an "Ask before you" dependency. `currentColor`, `aria-hidden` when decorative. No emoji.

### 5.1 Landing page (`/` and `/fr/`)

Written for visual option A (section 9), the recommendation.

| # | Section | Content | Layout | Follows |
|---|---|---|---|---|
| 0 | **Top bar** (BrandHeader) | Wordmark; links: How it works, What you can ask, For stores and trades; LanguageToggle (EN / FR); lime pill "TEXT DOVO" linking to `/start?src=nav` | Sticky white bar, 64 px, hairline below once scrolled. On phones: wordmark, language toggle, lime pill; the links move to the footer | Primary: Top Navigation Bar |
| 1 | **Hero** | Eyebrow: blue dot + "NO APP. JUST TEXT." Two-tone `h1`: "Groceries and repairs, **handled by text.**" (second phrase grey). Support, one sentence: "Text or call one number. Dovo orders from local African and specialty grocers and books trusted trades. You approve every charge." Black pill "TEXT DOVO"; text link "How it works ↓". Line under it in muted text: "Dovo is an AI assistant. English and French." | Centred column, max 900 px, on the dot grid. Four small framed photo tiles (about 180 px, 1:1 and 4:5) pinned asymmetrically in the margins on desktop, two on phones below the action. One or two message fragments overlap tile edges. Hand-drawn blue marks link a tile to a fragment | Primary: hero, eyebrow, two-tone headline. WhatsApp 62fda8fb: fragments over photo edges |
| 2 | **The conversation** | A real exchange in HTML, about seven messages (script below), labelled "EXAMPLE CONVERSATION" | Centred hairline frame, 12 px corners, max 420 px wide, header strip "Dovo · AI assistant". Customer bubbles right in periwinkle, Dovo left in soft grey. Top edge visible above the fold on desktop. Messages appear once in order (200 ms each, 8 px rise); reduced motion shows all at once. No loop | Primary: Mock Window Frame (without the three desktop dots, which belong to a desktop window). Square d18c51a0: a sample message as product evidence. `docs/CONVERSATION.md` sections 1, 3, 4 |
| 3 | **Facts strip** | Four mono labels: "NO APP" · "PICKUP OR DELIVERY" · "ENGLISH + FRANÇAIS" · "YOUR YES + YOUR PIN" | One row, hairlines above and below, wraps to two rows on phones | Primary: Client Logo Strip slot. Hey Dovo has no logos it may show yet, so the slot carries facts instead of borrowed credibility (copywriting.md: proof beats hype) |
| 4 | **How it works** | Eyebrow "HOW IT WORKS". Two-tone `h2`: "Three messages. **Then it's done.**" Steps: 01 "Say what you need." Text, voice note, photo of a list, or a call. 02 "See the whole price first." Store, items, each price, fees, tax, total, time. 03 "Say yes, then your PIN." On a secure page, or pay by a one-time link. Updates arrive by text | Two columns: heading and intro left (40%), steps right (50%) as a vertical list joined by a hairline, numbers in mono. Each step carries one message fragment, not an icon. No cards | Primary: two-column rhythm. Hers 7d3715c9: vertical connected steps. Airmee 22e4f98f: two-tone statement under a mono cue |
| 5 | **What you can ask** | Eyebrow "WHAT YOU CAN ASK". Three entries: GROCERIES ("jollof ingredients for 8 by Saturday"), TRADES ("someone to fix the kitchen light this week"), QUESTIONS ("is a dripping tap urgent?"). Each: one real request, what Dovo does next, one photograph. Then: "Don't see your store? Text us its name." | Left: list of icon + mono label with an arrow on the active item. Right: tinted panel with the photograph and the example. On phones: the three stacked, no tabs needed | Primary: Side Navigation Item + Ice Blue Feature Panel. Airmee 22e4f98f: photo framing. Douze flow 6736: the "suggest a store" idea, by text |
| 6 | **Payment and safety** | Eyebrow "YOUR MONEY". Two-tone `h2`: "Nothing is charged **until you say yes.**" Three facts: you see the full summary first; you approve in your own words; you confirm with your PIN on a secure page at heydovo.com, or pay through a one-time link. Then: wallet top-ups and card payments are processed by Stripe [CONFIRM wording]; refunds link to `/refunds`; "Dovo is an AI assistant. A person from our team can join the same thread." | The page's one dark chapter: ink background, light text, two columns, facts as hairline rows. No lime here | Primary: Dark Surface (level 3). Calm tone because stakes are high (copywriting.md: "higher stakes = calmer tone") |
| 7 | **Where we serve** (ServiceAreaNote) | The launch cities [CONFIRM list]. "Not there yet? Text us anyway and we'll tell you when we are." | One short two-column row with a mono label, hairline above | Constraint: `apps/website/CLAUDE.md` route list; `docs/CONVERSATION.md` 1.8 (out-of-area requests are logged) |
| 8 | **For stores and trades** (VendorCallout) | See 5.4 | Tinted panel, two columns | Primary: Ice Blue Feature Panel as a walkthrough banner. ClassPass f9db95d8 |
| 9 | **Questions** | Six real ones: Is Dovo a person? What does it cost? ($2.50 service fee per order; delivery at the courier's quoted fee; pickup has no delivery fee.) Which apps can I use? How do refunds work? Is my PIN safe? Est-ce que Dovo parle français ? | Native `<details>` rows separated by hairlines, question in body 18 px, a plus sign that turns. No script | Constraint: no JavaScript needed, CSP-safe. Copy from CLAUDE.md business constants |
| 10 | **Closing** | Two-tone statement: "One number. **Text it.**" Black pill "TEXT DOVO". The number itself in display type on desktop | Centred on the dot grid, generous space | Primary: hero treatment reprised |
| 11 | **Footer** | Legal links (Terms, Privacy, Refunds, Vendor terms), security policy, language toggle, vendor sign-in, legal entity name and address [CONFIRM], "Dovo is an AI assistant", opt-out line "Text STOP to stop messages" [CONFIRM wording with carrier rules] | White, hairline above, three columns of plain links; one column on phones | Primary: flat, hairline, no dark footer |

**Conversation script** (English; the French version is written separately, not translated line by line). Amounts are left as «…» on purpose: fill them from a real staging order so every line and the tax arithmetic are true. Never publish invented prices (`docs/CONVERSATION.md` 1.9).

```text
Customer:  hey, need jollof stuff for 8 ppl saturday. and the kitchen light is flickering
Dovo:      On it. For jollof for 8: parboiled rice 5 kg, tomato paste, scotch bonnets, onions,
           plantain. «Store name» has it all. Pickup or delivery?
Customer:  delivery
Dovo:      Here's the order from «Store name»:
           Rice 5 kg «$»  ·  Tomato paste ×2 «$»  ·  Scotch bonnets «$»  ·  Onions «$»  ·  Plantain ×4 «$»
           Delivery «$»  ·  Service fee $2.50  ·  Tax «$»
           Total «$», from your wallet. Arrives Saturday by «time».
           Want me to place it?
Customer:  yes go ahead
Dovo:      Confirm with your PIN here: heydovo.com/l/…  (opens a secure page)
Dovo:      Paid and placed. For the light, I have an electrician Thursday 4–6 pm or Friday morning.
```

It shows the three things the product stands on: plain language with typos, a full summary before any charge, and yes plus PIN. It never shows "Reply YES".

### 5.2 `/start`

The job: get the person into a conversation in one tap, and never leave them on a dead page.

| Device | Content | Layout | Follows |
|---|---|---|---|
| Phone | Wordmark. Two-tone `h1`: "Text Dovo. **It opens in your messages.**" StartButtons: lime pill "OPEN MESSAGES" (RCS deep link or `sms:`), outline pill "OPEN WHATSAPP" (`wa.me`). Order follows `ch` when it is `rcs`, `sms` or `wa`, otherwise the device. Under them: "Or call «number»". Small print: "Dovo is an AI assistant. Message rates may apply. Terms · Privacy" [CONFIRM carrier wording] | One centred column, buttons full width, 48 px tall, 12 px apart, all within the first screen at 360 by 640. No top-bar lime here: the lime pill is the page's own main button | Revolut flow 79: two routes offered together. `apps/website/CLAUDE.md` `/start` rules |
| Desktop | Wordmark. `h1`: "Text Dovo **from your phone.**" QrCard: a real QR code to `/start?src=…` carried over from the visit; instruction "Point your phone's camera at the code."; then "or" the number in display type with a "Copy" button that confirms "Copied"; then a link "Open WhatsApp on this computer" | Centred single column on the dot grid. QR 200 px on white with its quiet zone, in a 12 px hairline frame | Revolut 16ed4656: heading, instruction, centred QR, then "or". Square 94aecfab (preview): large number with copy and a "Copied" confirmation |

States, from flow 79 (it shows an error and a confirmation): after a tap, the page stays and adds one line, "Didn't open? Tap again, or text «number» yourself." If neither link type is supported, the page shows the number and the QR. The page always renders, even when it also tries to open the link, so a failed deep link is never a blank screen. There is no number-entry field (the site has no forms), which is why the second route is copy or WhatsApp, not "send me a link". The pre-filled message keeps the fixed `(ref <src>)` shape from `apps/website/CLAUDE.md`.

### 5.3 Legal page template (LegalPage)

For `/terms`, `/privacy`, `/refunds`, `/vendor-terms` and their `/fr/` twins.

| Part | Content | Layout | Follows |
|---|---|---|---|
| Header block | Eyebrow: blue dot + "LEGAL". `h1` in one colour (no two-tone: this is a document, not a pitch). Meta row in mono labels: "VERSION 1.0" · "EFFECTIVE 2027-01-15" · "LAST UPDATED 2027-01-02" (ISO dates in the label, a written date in the first paragraph). Link to the other language | Left-aligned, on plain white (no dot grid) | Lovable 26ce925b: version, title, last updated, effective date. Outchat 39aac8a9: date directly under the title. Primary: eyebrow and Pill Badge |
| Summary | Three or four plain sentences: what this page covers. Marked as a summary that does not replace the terms [CONFIRM with lawyer] | Tinted panel, full column width | Primary: Ice Blue panel as walkthrough banner |
| Contents | Numbered section links | Desktop: sticky left column in mono labels. Phones: a `<details>` list above the text | Skillshare d2712129 (preview): contents links. Primary: Side Navigation Item |
| Body | Numbered `h2` sections with anchor ids, `h3` below, body 16 to 18 px at 1.6 line height, lists, defined terms in medium weight | One column, 65ch, spacing between sections instead of rules or boxes. `scroll-margin-top` so the sticky bar never covers a heading | Lovable 26ce925b and Outchat 39aac8a9: single narrow reading column, no cards. typography.md sections 6 and 9 |
| End | "Earlier versions" as a plain dated list. Contact for questions. Print styles (no bar, no grid, black on white) | Hairline above | Lovable 26ce925b: version selector, done as links so it needs no script |

The version shown must equal the version `user-service` records in `consents`; the Playwright test in `apps/website/CLAUDE.md` checks it. Render the version and dates from one config value per document, not from text typed into the page.

### 5.4 Vendor call to action (VendorCallout)

| Part | Content | Follows |
|---|---|---|
| Eyebrow | Blue dot + "FOR STORES AND TRADES" | Primary: Eyebrow Label |
| Heading | Two-tone `h2`: "Your regulars already text. **Now the orders come to you.**" | Primary: Two-Tone Headline |
| Three facts | "Accept an order by replying in your own words, or in the dashboard." "No tablet, no app to install." "Commission: 5% on products, 8% on services, on the pre-tax subtotal. Payouts through Stripe." [CONFIRM that rates are shown on the site; they are editable in admin settings] | ClassPass f9db95d8: who it is for, how it works, then the action. `docs/CONVERSATION.md` section 5. CLAUDE.md business constants |
| Action | Black pill "SIGN UP YOUR STORE" to the vendor portal sign-up. Text link "Vendor terms ↗" | Primary: Secondary Black CTA, Ghost Text Link. Square flow 1952 and Shopify flow 5390 (previews): marketing action leads straight to account creation |
| Media | Photograph 2 (store owner at the counter), 4:5, right column, with one message fragment overlapping its lower edge: "got it, ready in 20" answered by "D4821 accepted, ready by 6:40 pm" (both lines are from `docs/CONVERSATION.md` section 5) | WhatsApp 62fda8fb: fragment over photo edge |
| Container | Tinted panel, 12 px corners, two columns (text 55, photo 45), stacked on phones with the photo first | Primary: Ice Blue Feature Panel |

No lime here: lime stays the customer's "Text Dovo". The page shows no vendor phone numbers.

### 5.5 English and French length

- French runs about 15 to 30 percent longer. Write each French headline as its own line, not a translation, and test the hero at 320 px wide in French first.
- Mono labels stay within four words in both languages (the source's rule): "HOW IT WORKS" / "COMMENT ÇA MARCHE", "TEXT DOVO" / "TEXTER DOVO" [native check, as the vendor wording already needs].
- No fixed-width pills or tabs. The top bar may drop its text links one breakpoint earlier in French.
- French typography: a narrow no-break space before `:` `;` `?` `!` and inside « »; prices as "34,47 $"; times as "18 h 40"; capitals keep their accents. Use `Intl.NumberFormat` and `Intl.DateTimeFormat` (craft-details.md, anti-pattern list), never hand-typed formats.
- Two-tone headlines split at a phrase boundary that exists in both languages. If French has no clean split, set the whole line in ink and put the second idea in the support sentence.
- French must be as easy to reach and as complete as English [CONFIRM Quebec language-law requirements with the lawyer].

---

## 6. Decision ledger

| Decision | Source | Role rule | Why |
|---|---|---|---|
| White page with a faint dot grid behind hero and closing | Primary c6136c4a (Surfaces level 0; Layout) | Grid is background texture only | The style's first signature. Also keeps the page light on a cheap phone |
| Near-monochrome: ink, greys, two colours with meaning | Primary c6136c4a (colour system); color.md "one accent, neutrals 70 to 90%" | Blue = wayfinding, lime = conversion | Trust reads as restraint; nothing competes with the one action |
| Lime pill only in the sticky bar ("TEXT DOVO"), black pills in the page | Primary c6136c4a (Primary Lime CTA "at most once per viewport"; "don't combine lime and black in the same row") | CTA-only | A sticky lime pill is always in the viewport, so any second one would break the rule |
| Brand blue `#3A68E0` in the wayfinding role instead of source cobalt | Constraint: WCAG AA in `packages/ui/CLAUDE.md`; brand token in `docs/design/VENDOR_PORTAL.md` | Never a fill | Cobalt is 4.17:1 as link text; brand blue is 4.96:1 |
| Ink `#111B28` instead of `#0f0f0f`; never `#000` | Brand token; primary's "don't use #000000"; color.md "never pure black" | Text, black pill, dark chapter | Adapt, don't clone; the logo is drawn for this ink |
| Two-tone headlines (ink, then grey, same face and weight) | Primary c6136c4a (Two-Tone Headline); confirmed by Airmee 22e4f98f "change the tone, not the typography" | Headings only; grey phrase at 24 px and up | The style's signature. It is a tone shift within one face, not the decorative word swap anti-ai-slop.md warns about (tell 4) |
| Legal `h1` in one colour | anti-ai-slop.md tell 4 (content role must justify the treatment) | n/a | A contract is not a pitch |
| Funnel Display + Funnel Sans for the human voice | Brand tokens in `docs/design/VENDOR_PORTAL.md`; the primary's preview image (a grotesque sans) | Never set in capitals | The brand already owns a face of the same kind as the source's; free licence |
| JetBrains Mono, uppercase, 0.12em, for labels and button text | Primary c6136c4a (Typographic Duet; names JetBrains Mono as substitute); typography.md "ALL CAPS: 0.06em or more" | Four words at most; never a sentence | The second signature. Subset keeps it tiny |
| Eight type sizes, three weights | Primary type scale; typography.md "6 to 8 sizes, 3 to 4 weights" | n/a | The source scale already fits the limit |
| Pills 44 and 48 px tall, not the source's 40 | Constraint: `packages/ui/CLAUDE.md` touch targets | Shape stays 9999 px | Accessibility beats the source's padding |
| Cards and photo tiles at 12 px, not the dashboard's 20 | Primary c6136c4a (radius); anti-ai-slop.md tell 7 "don't soften" | n/a | The website follows the chosen style; the dashboard keeps its own radii |
| No shadows, no gradients | Primary c6136c4a (Elevation; Don'ts) | n/a | "Printed on the same sheet." Also cheaper to paint |
| Sections as columns and hairlines; cards only for the conversation frame, photo tiles, QR card, vendor panel | anti-ai-slop.md tell 2 and the card test; primary "fewer, larger modules" | n/a | Each remaining container holds media or an action |
| Hero: centred headline with small tiles pinned around it | Primary c6136c4a (hero; preview image) | Tiles are small and asymmetric | Avoids the "text left, image right" default (anti-ai-slop.md layout symptoms) |
| The conversation is HTML text in a hairline frame, not a phone picture | Primary Mock Window Frame; Square d18c51a0; anti-ai-slop.md tell 9 (no fake complex imagery) | Periwinkle only inside it | Selectable, translatable, readable by screen readers, weightless. "The conversation is the product" (CLAUDE.md) |
| Conversation never shows a command word; ends in summary, yes, PIN | `docs/CONVERSATION.md` sections 1 and 3; CLAUDE.md golden rule 8 | n/a | The page must not teach a habit the product forbids |
| Amounts in the mock-up come from a real staging order | `docs/CONVERSATION.md` 1.9; copywriting.md "proof beats hype" | n/a | An invented total with wrong tax is a trust and compliance risk |
| Facts strip where the source has a logo strip | Primary Client Logo Strip slot; copywriting.md "facts beat adjectives" | Mono labels | No logos Hey Dovo may show yet; borrowed logos would be false proof |
| How it works: three steps in a vertical connected list, heading left | Primary two-column rhythm; Hers 7d3715c9 | Message fragment per step, no icon tiles | Three steps because there are three: ask, summary, yes plus PIN |
| "What you can ask" as side list plus tinted panel | Primary Side Navigation Item + Ice Blue Feature Panel | Tint frames a product preview | Shows real requests instead of a feature grid |
| One dark chapter, for payment and safety | Primary Dark Surface (level 3) | One per page | Marks the trust section without adding a colour |
| Photographs in the tile role, with thin drawn marks | Owner's request (photos) + primary Imagery (tiles, single-ink drawings); Airmee 22e4f98f for the photo treatment | Flat, hairline, no shadow | Keeps the sketchbook trait while using the media the owner asked for (open question 2) |
| Message fragments overlap photo edges | WhatsApp 62fda8fb (Floating interface collage) | Fragments are real text | Puts the person and the product in one frame |
| `/start` phone: two full-width pills, lime first | Revolut flow 79; `apps/website/CLAUDE.md` | Lime = open the conversation | One tap, thumb-reachable, order set by `ch` or device |
| `/start` desktop: QR, then "or" the number with Copy | Revolut 16ed4656; Square 94aecfab (preview) | QR in a hairline frame | The second route cannot be a form, so it is copy or WhatsApp |
| `/start` always renders and has a "didn't open?" line | Revolut flow 79 (error and confirmation steps) | n/a | A failed deep link must not strand anyone |
| Legal: version and dates as mono badges under the title; one 65ch column; contents list | Lovable 26ce925b; Outchat 39aac8a9; Skillshare d2712129 (preview); typography.md section 9 | Version from config, equal to `consents` | Reviewers and users find version and date at once |
| Vendor callout in a tinted panel with a black pill | Primary Ice Blue Feature Panel; ClassPass f9db95d8 | No lime | Lime stays the customer's action |
| FAQ as native `<details>` rows | Constraint: CSP without inline scripts, static pages | Hairline rows | No script, keyboard and screen-reader support for free |
| Motion: hover and press at 120 ms; messages appear once at 200 ms; nothing loops; reduced-motion shows everything | motion.md sections 2, 6, 8 | Feedback or continuity only | The one expressive moment explains the product; the rest is still |
| One outline icon set, 1.5 px stroke, 20 px | Primary Side Navigation Item; icons.md "one language per product" | `currentColor` | No emoji (anti-ai-slop.md tell 5) |
| Light only for the website | Primary ("Theme: light"); anti-ai-slop.md tell 3 | n/a | Dark is untested with lime and with the photographs |
| Button labels in uppercase mono, not Title Case | Primary (button spec) over craft-details.md section 8 | n/a | The primary reference wins a conflict with a general craft default; French has no Title Case anyway |

---

## 7. Imagery

### 7.1 Media strategy

- **Where photographs go:** the hero tiles (four small crops), the "What you can ask" panel (one per entry), the vendor panel (one). Nowhere else. The page works without them: the headline and the conversation carry the first screen.
- **How they sit:** flat on the page. 12 px corners, 1 px hairline, no shadow, no tilt, no overlay gradient. One or two real-text message fragments may overlap an edge. Thin blue drawn marks (SVG, one line weight, drawn by hand and traced, not generated) may circle an item or point from a tile to a message.
- **Note (2026-12-01): line illustrations.** The owner asked for illustrations as well as photographs (D-070), so the landing page now also carries seven line drawings (`images-v2.md` §2). They are generated, not drawn by hand, and raster, not SVG: transparent lossless WebP at twice their widest display size (120 to 176 px on the longer side on wide screens, 96 px on phones), black ink with at most one wayfinding-blue mark, no card or frame. The SVG trace this section describes was dropped for them. The two small drawn arrows in the hero stay inline SVG.
- **Grade, tied to the tokens:** neutral to slightly cool whites that sit on `#FFFFFF` without looking yellow; shadows that fall toward ink `#111B28` (blue-black, not brown or crushed black); mid-greys near `#616A75`; saturation held back about a fifth so the page stays monochrome first. Skin tones stay true and warm: correct exposure for dark skin (expose for the face, keep detail in highlights on the forehead and cheek, no grey or ashy cast, no orange push). Colour in the frame comes from real things (plantain, peppers, a blue enamel pot), never from coloured light.
- **Lime and blue in the frame:** the source's drawings use both. In photographs, do not stage a lime-coloured prop: lime is the button, and a matching prop would dilute it. A naturally green or blue object is fine when it belongs in the scene.
- **Honesty:** generated photographs must never be captioned or implied to be real customers, real vendors or real stores, and no real store name may appear. For the store-owner image in particular, a real photograph of a real partner store is better and should replace the generated one as soon as one exists (open question 2). Provider reviewers and communities both notice stock-like or synthetic people.
- **Delivery:** masters at the sizes below; served through Cloudflare Images as AVIF with WebP fallback, with `width` and `height` set, `loading="lazy"` for everything except a hero image that is the largest element (only in option C).

Rules for every prompt (the anti-slop list for images):

- Looks like a documentary photograph taken by a person in the room: a full-frame camera, a named focal length, available light, real depth of field. Slight grain. Verticals not perfectly corrected.
- Real-world imperfection: a scuffed counter edge, a creased tea towel, a fingerprint on a steel kettle, a coat zip half done, a drawer not fully shut.
- Skin has pores, fine lines and uneven tone. No airbrushing, no waxy sheen, no symmetric faces.
- Nobody looks at the camera and smiles. People are mid-task. No handshake, no thumbs-up, no pointing at a phone, no arms crossed in a doorway.
- Hands: five fingers, natural grip, nails ordinary. Check every hand before use.
- No text anywhere: no signs, labels, price tags, number plates, logos, brand marks, clothing prints, screens with content. Packaging is turned away, plain, or out of focus.
- No interface in the image. Any phone screen is dark, angled away or far out of focus. The interface is added in code.
- No glow, no light leaks, no teal-and-orange grade, no bokeh orbs, no sunset rim light, no HDR.
- No cultural shorthand: ordinary Canadian clothing for the season and the job; no costume, no props chosen to signal origin. The food and the shop are the specific, true detail.
- Canada is shown by ordinary things: a boot tray by the door, a parka on a hook, a baseboard heater, a storm door, snow light through a window, vinyl siding across the street.

### 7.2 Prompts

**1. Hero: "Saturday kitchen"**

- Purpose and placement: main hero photograph. In option A it is cut into two hero tiles (1:1 and 4:5); in option C it runs wide under the headline.
- Aspect and size: 3:2 master, 2400 × 1600 px. Compose so a centred 4:5 crop and a left-third 1:1 crop both hold.
- Subject: a woman in her late thirties unpacking a paper grocery bag on a kitchen counter: a hand of green-yellow plantains, a net of onions, a few scotch bonnet peppers in a small bowl, a plain cloth sack of rice. Her phone lies face down by the bag.
- Setting in Canada: a lived-in rental or townhouse kitchen, late winter afternoon. White laminate counter with a worn front edge, a steel kettle, a baseboard heater under a window with bare branches and grey sky outside.
- People: a Black Canadian woman, natural hair tied back, a plain grey sweater with sleeves pushed up. Behind her, soft and out of focus, a boy of about ten at the table doing homework. She is looking at the plantains, not at the camera.
- Lighting: soft window light from the left, overcast daylight around 5600 K, no artificial fill. Gentle falloff into the room.
- Lens and framing: 35 mm on full frame, f/2.8, eye level from across the counter, her face in the right third, counter leading in from the lower left. Clear, uncluttered wall in the upper left for an overlapping message fragment.
- Colour grading: neutral-cool whites, blue-black shadows, saturation held back; the plantains and peppers are the only strong colour.
- Avoid: text or logos on the bag or the sack; a visible phone screen; a spotless show kitchen; steam or glow; a smile at the camera; matching outfits; a perfectly centred, symmetric composition; smooth plastic skin.

**2. "Behind the counter"**

- Purpose and placement: the vendor panel on the landing page (section 8), right column.
- Aspect and size: 4:5, 1600 × 2000 px. Keep the lower fifth quiet (counter surface) for an overlapping message fragment.
- Subject: the owner of a small African grocery weighing dried fish or bagging yams at the counter, a phone propped by the till, face away from the lens.
- Setting in Canada: a narrow shop in a strip plaza. Shelves of plain sacks and tins turned so their fronts are not visible, a chest freezer, a hanging scale, a hand-swept floor. Through the glass door, a snowy parking strip and a parked car, out of focus.
- People: a Black Canadian man in his fifties, a quarter-zip fleece under a plain apron, reading glasses pushed up on his head. Calm and absorbed in the task, the look of someone who has run this shop for years. A customer's coat sleeve may enter the frame at the edge.
- Lighting: mixed light as it really is in such a shop: daylight from the door on one side, cool overhead tubes above. Do not correct it to a single clean source; let the daylight side lead.
- Lens and framing: 50 mm on full frame, f/2.8, from the customer's side of the counter at chest height, slightly off-axis so the shelves recede.
- Colour grading: cool-neutral overall, the tube light pulled toward neutral so skin stays true; blue-black shadows under the shelves.
- Avoid: any readable sign, label, price tag or brand; a shop name; flags or decorative fabric used as shorthand; a posed portrait with arms crossed; a wide grin at the lens; an empty, staged, too-tidy shop; a visible phone or till screen.

**3. "At the door"**

- Purpose and placement: the GROCERIES entry in "What you can ask"; also a hero tile crop.
- Aspect and size: 3:2, 2400 × 1600 px, with a clean 1:1 crop on the handover.
- Subject: the moment a paper bag of groceries passes from a courier's gloved hands to a resident at an open front door. The handover is the centre of the picture, not the faces.
- Setting in Canada: the front step of a brick semi or a walk-up, early evening in winter. Porch light on, a shovel leaning by the door, salt on the step, a boot tray and a child's snow boots just inside.
- People: the resident is a Black Canadian man in his forties in a cardigan and house shoes, half turned, with a small girl leaning round his leg to look at the bag. The courier is seen from behind or in profile in a plain dark winter jacket with no branding, of any background. No uniform, no logo, no delivery bag with a mark.
- Lighting: blue dusk outside against the warm hallway light spilling out. Keep the warm light modest: it lights faces, it does not glow.
- Lens and framing: 35 mm on full frame, f/2, from the path a few steps back, door frame off-centre, some foreground dark at the left edge.
- Colour grading: lean into the dusk blue so the shadows land on ink; keep the hallway warm but desaturated; no orange-and-teal contrast push.
- Avoid: any logo or text on the jacket, bag or door; a house number that reads; a branded car; falling snow added for charm; lens flare from the porch light; everyone smiling at each other in a row.

**4. "Under the sink"**

- Purpose and placement: the TRADES entry in "What you can ask".
- Aspect and size: 4:5, 1600 × 2000 px.
- Subject: a plumber on one knee at an open under-sink cabinet, tightening a trap with slip-joint pliers. A small torch stands on the cabinet floor, a towel and a bucket beside it, a plain canvas tool bag open on the tiles.
- Setting in Canada: an ordinary kitchen in a 1990s house: oak-front cabinets, a laminate counter, a dish rack pushed aside, a window over the sink with daylight.
- People: a tradeswoman in her thirties, South Asian Canadian, in plain work trousers, a dark long-sleeved top and knee pads, hair tied back, safety glasses pushed up. Focused on the fitting. The homeowner is present only as a soft figure in the doorway behind, an older Black Canadian woman holding a mug.
- Lighting: daylight from the window above, with the torch giving a small, practical pool of light inside the cabinet. No added fill.
- Lens and framing: 28 mm on full frame, f/2.8, low, at her eye level, looking along the cabinet run so the open door frames her hands.
- Colour grading: cool-neutral; the oak pulled back so it does not turn orange; blue-black inside the cabinet.
- Avoid: brand marks on tools, bag or clothing; a company logo; spraying water or drama; a spotless uniform; a thumbs-up or a look at the camera; wrong tool grip; extra or fused fingers; a gleaming designer kitchen.

**5. "Typing with one hand"**

- Purpose and placement: the first step of "How it works", and a hero tile. Message fragments are laid over or beside it in code.
- Aspect and size: 1:1, 1600 × 1600 px, with a safe 4:5 crop.
- Subject: close on a hand holding a phone at a kitchen counter, thumb mid-reach, the other hand resting on a wooden spoon in a pot just out of focus. The phone is tilted away so its screen is a dark, slightly reflective slab with no content; or the screen is far outside the focal plane.
- Setting in Canada: a stove edge and counter, a jar of utensils, a window's cool light in the background blur.
- People: hands and forearm only. A Black Canadian adult, sleeve of a knit jumper pushed up, a plain ring, short natural nails, visible knuckle creases and skin texture.
- Lighting: side window light, overcast, with a soft reflection of the window on the phone's glass.
- Lens and framing: 85 mm on full frame, f/2, shallow focus on the thumb and the phone's near edge, phone in the left two thirds, steam-free.
- Colour grading: cool-neutral, skin true and warm, shadows toward ink.
- Avoid: anything on the screen (no interface, no text, no glow lighting the face or hand); a phone brand mark or camera layout that identifies a maker; a perfect manicure; more or fewer than five fingers; a pose that hides the thumb joint; rising steam or sparkle.

**6. "On the shelf"**

- Purpose and placement: the QUESTIONS entry in "What you can ask", and the open-graph image background (text for the open-graph card is set in code over a quiet area).
- Aspect and size: 1:1, 1600 × 1600 px; also crop to 1200 × 630 for sharing.
- Subject: a still life of what Dovo actually fetches, as found on a shop counter: a hand of plantains, two yams with soil still on them, scotch bonnets in a paper tray, a plain sack of rice with the top rolled down, a bottle of red palm oil turned so no label shows, a brass scoop.
- Setting in Canada: the worn laminate counter of the grocery from image 2, a strip of daylight from the door, the edge of a hanging scale.
- People: none, or only a forearm reaching in from the edge to set down the scoop.
- Lighting: raking daylight from the left, long soft shadows, no reflector.
- Lens and framing: 50 mm on full frame, f/4, three-quarter view from standing height, objects off-centre with the upper right third left empty.
- Colour grading: neutral counter and background; the produce carries the colour at natural strength.
- Avoid: labels, stickers, price cards, brand shapes; a styled magazine flat-lay shot from directly above; perfect, waxed produce; a seamless studio backdrop; water droplets added for freshness.

---

## 8. SEO plan

From the SEO skill's `SKILL.md`. Its reference files (Core Web Vitals thresholds, schema types, E-E-A-T, local signals) are not installed, so thresholds below are the standard published ones and should be rechecked when those files are available. The skill's hard rules applied: never HowTo markup; FAQ markup earns no Google rich result for a commercial site; Core Web Vitals use INP, not FID.

### 8.1 URL scheme and hreflang

- English at the root, French under `/fr/`, same slugs in both (`/terms`, `/fr/terms`). Same slugs keep the legal version mapping and the `/start` links simple.
- Every page carries three alternates in the `<head>` and in `sitemap.xml`: `hreflang="en-CA"`, `hreflang="fr-CA"`, and `hreflang="x-default"` pointing to English. Each page lists itself and its twin (return tags).
- Each page's canonical is itself, on `https://www.heydovo.com`, without query strings. `/start?src=…&ch=…` canonicalises to `/start`.
- `<html lang="en-CA">` and `<html lang="fr-CA">`.
- The language toggle is a plain link to the twin page. No redirect by browser language or location.
- `robots.txt` allows everything on `www` and points to the sitemap. The apex `/l/*` pages belong to `apps/secure-pages` and must be `noindex` there.

### 8.2 Titles and descriptions

Pattern: `{what the page is, in the words people search} | Hey Dovo`, 50 to 60 characters. Description 140 to 160 characters, one concrete sentence plus the action. Written separately in French.

| Page | Title | Description |
|---|---|---|
| `/` | Order groceries and book trades by text \| Hey Dovo | Text or call one number. Dovo orders from local African and specialty grocers and books plumbers, electricians and cleaners. You approve every charge. |
| `/fr/` | Épicerie et réparations par texto \| Hey Dovo | Textez ou appelez un seul numéro. Dovo commande chez les épiceries africaines et spécialisées du quartier et réserve des gens de métier. [native check] |
| `/start` | Text Dovo: start a conversation \| Hey Dovo | Open a chat with Dovo by SMS, RCS or WhatsApp. No app to install. |
| `/terms` | Terms of Service \| Hey Dovo | The terms for using Hey Dovo, with version and effective date. |
| `/privacy` | Privacy Policy \| Hey Dovo | What Hey Dovo collects, why, where it is stored in Canada, and your choices. |
| `/refunds` | Refunds and cancellations \| Hey Dovo | How refunds and cancellations work for orders and bookings made through Dovo. |
| `/vendor-terms` | Vendor Terms \| Hey Dovo | Terms for stores and tradespeople who sell through Hey Dovo. |

City names go in titles only once the service areas are confirmed, and only for cities actually served. No city landing pages at launch (the skill warns at 30 location pages and stops at 50; start with zero and one honest "Where we serve" section).

Open Graph and Twitter card tags on every page: title, description, `og:locale` (`en_CA` / `fr_CA`) with the alternate, and a 1200 × 630 image (image 6 with the headline set in code at build time).

### 8.3 Heading outline

Landing page:

```text
h1  Groceries and repairs, handled by text.
  h2  How it works
    h3  Say what you need
    h3  See the whole price first
    h3  Say yes, then your PIN
  h2  What you can ask
    h3  Groceries
    h3  Trades
    h3  Questions
  h2  Nothing is charged until you say yes
  h2  Where we serve
  h2  For stores and trades
  h2  Questions
  h2  One number. Text it.
```

The visible eyebrow labels are not headings (they are `<p>` elements), so the outline stays clean. The conversation mock-up is a list with a visually hidden label "Example conversation", not headings.

`/start`: one `h1` ("Text Dovo"), no further headings needed.

Legal pages: `h1` is the document title; each numbered section is an `h2` with a stable id; sub-clauses are `h3`. Never skip a level (craft-details.md section 6).

### 8.4 Structured data

JSON-LD, generated from config at build time. It is a data block, not executable script, so it should not trip the script CSP; the Playwright "CSP violations fail" test must confirm this before launch.

| Type | Where | Notes |
|---|---|---|
| `Organization` | Home (both languages) | Legal name, `url`, `logo`, `contactPoint` (customer service, `availableLanguage: ["en","fr"]`), `sameAs` for real profiles only, `areaServed: "CA"` [CONFIRM legal name, address, contact] |
| `WebSite` | Home | `name`, `url`, `inLanguage`. No `SearchAction`: the site has no search |
| `BreadcrumbList` | Legal pages | Home › Terms. Optional, cheap |
| `LocalBusiness` | **Not at launch** | It describes a place customers visit or a registered service-area business with a real address and a Google Business Profile. Hey Dovo is a platform without a storefront. Add it only if a real address and profile exist [CONFIRM]. Never mark up vendors' businesses as ours |
| `FAQPage` | **Not for Google** | Since August 2023 Google shows FAQ rich results only for government and health sites. Adding it brings no Google benefit. It may be added later purely for AI-answer citation, and only for questions visibly on the page with identical text |
| `HowTo` | **Never** | Deprecated in September 2023 |
| `Product`, `Review`, `AggregateRating` | No | Nothing real to mark up; invented ratings are a penalty risk |

### 8.5 Core Web Vitals budget

Target device: a low-cost Android phone on 4G (`apps/website/CLAUDE.md`).

| Metric | "Good" threshold | Budget for this site |
|---|---|---|
| LCP | 2.5 s or less | 2.0 s or less on the landing page |
| INP | 200 ms or less | 100 ms or less (there is almost no script) |
| CLS | 0.1 or less | 0.02 or less |

How the design meets it:

- **Options A and B make the `h1` text the largest element**, so LCP depends on HTML and one font, not on an image. Preload the Funnel Display WOFF2 subset; `font-display: swap` with a size-adjusted fallback so the swap does not shift layout.
- **If a photograph is the largest element (option C)**: 3:2 slot with `width` and `height` set; AVIF with WebP fallback through Cloudflare Images; `srcset` at 480, 768, 1080, 1440 and 1920 px wide with `sizes="(min-width: 1280px) 1200px, 100vw"`; the 768 px file at 90 KB or less and the 1440 px file at 180 KB or less; `fetchpriority="high"`, never lazy; preloaded with `imagesrcset`. No text baked into it.
- Hero tiles in option A are small (about 180 px shown; serve 360 and 540 px files, 25 KB or less each) and lazy below the first screen on phones.
- Every image has explicit dimensions; the dot grid is CSS; no web-font icons; no layout that waits for script.
- Fonts: three small files in total (Funnel Display subset, Funnel Sans variable subset, mono label subset), all WOFF2, all self-hosted.
- Script: static rendering; client components only for StartButtons (device choice), the copy button and the one-time message reveal. No animation library: CSS only. Set the Lighthouse budget in the tests to match.
- Analytics is the cookieless Cloudflare beacon only, loaded deferred.

### 8.6 Image alt text

- Say what is in the picture and what is happening, in one sentence, in the page's language: "A woman unpacks plantains and a sack of rice on her kitchen counter." Written separately in French, not machine-translated.
- Describe people by what they are doing. Mention ethnicity only when it is the point of the image; here it is not.
- No "image of", no keyword lists, no brand slogans. About 125 characters at most.
- Decorative items (dot grid, drawn marks, icons beside a label) get `alt=""` or `aria-hidden="true"`.
- The conversation mock-up is real text, so it needs no alt text. The QR code's alt says where it leads: "QR code that opens a chat with Dovo on your phone."
- Do not describe a generated image as a real customer, vendor or store, in alt text or captions.
- File names are descriptive and lower-case with hyphens (`kitchen-unpacking-groceries.avif`).

### 8.7 Trust signals (what reviewers and search quality raters look for)

Legal entity name and address in the footer; a real contact route; the four legal pages linked from every page, each with version and date; `security.txt`; a plain statement that Dovo is an AI assistant; prices and fees stated in numbers; no claims that cannot be shown.

---

## 9. Visual options

Per visual-workflow.md: three directions, all on the Invisibletech base (same canvas, type, tokens, role rules and rejects as section 3). They differ in composition, in how much the photographs carry, and in what the first screen leads with. No image tool was used for this research (the photographs were generated afterwards, see prompts.json and images/); each option is written so it can be built or mocked directly.

```text
A. "Pinned tiles" (recommended)
   First screen: centred two-tone headline on the dot grid, black pill, four small photo tiles
   pinned unevenly in the margins with one or two message fragments and blue drawn marks.
   The conversation frame begins at the lower edge of the screen.
   Photographs: small, supporting. Largest element: the headline (text).
   Closest to the source's hero. Strongest on a slow phone. Least exposed if a generated
   photograph is weak, because no single image carries the page.
   Risk: on a 360 px screen there is room for two tiles at most; they sit below the action.

B. "Thread first"
   First screen: headline left-aligned in a 5-column block; the conversation frame, tall and
   live, takes the other 7 columns and runs past the fold, overlapping the grid edge. One photo
   tile tucked behind its top corner. On phones: headline, pill, then the thread.
   Photographs: almost none above the fold. Largest element: headline or thread text.
   Most literal reading of "the conversation is the product".
   Risk: text beside a product frame is the most common landing layout; the uneven 5/7 split,
   the thread crossing the fold and the absence of a phone bezel are what keep it from generic.
   Furthest from the source's centred hero.

C. "Counter and doorstep"
   First screen: centred headline, then one wide 3:2 photograph in a hairline frame with message
   fragments overlapping two of its edges (the WhatsApp detail at full strength). Drawn marks
   connect a thing in the photograph to a line in a message.
   Photographs: lead. Largest element: the photograph, so the image budget in 8.5 applies.
   Warmest and most human; shows the households and stores the product is for at full size.
   Risk: furthest from the source's "never realistic photography"; stands or falls on one image
   being unmistakably real. Should wait for real photography.
```

**Recommendation: A.** It keeps the most of the owner's chosen style, makes text the largest element (fastest on the target phone), puts the conversation directly under the headline, and treats photographs as supporting evidence, which is the safe position while the photographs are generated. C becomes the better page once there are real photographs of real partner stores and households. B's thread is already inside A as section 2.

```text
Build target: approved reference lock (section 3) + option A, once the owner confirms.
What must not drift: white dot-grid canvas; two-tone headlines; mono uppercase labels with the
blue dot; lime only on "Text Dovo"; pills, 12 px cards, hairlines, no shadows; small pinned
tiles; the conversation as real text.
```

---

## 10. Anti-AI-slop audit

Every pattern from anti-ai-slop.md (and the slop lists in typography.md, color.md, copywriting.md and motion.md) that a messaging and grocery landing page is tempted into, and the rule in this plan that prevents it.

| Area | Temptation | Rule in this plan |
|---|---|---|
| Colour | Indigo or violet accent (tell 1) | Accents are brand blue `#3A68E0` (hue about 223°, a true blue) and lime. No purple anywhere |
| Colour | WhatsApp-green or chat-app gradient because "it's messaging" | Green appears only as the lime pill. Periwinkle bubbles stay inside the mock-up |
| Colour | Warm cream, terracotta, olive because "it's food and community" (tells 4 and 7) | Canvas is `#FFFFFF`; neutrals are cool; the only warmth is in the photographs' subjects |
| Colour | "African-themed" pattern, kente strip or earth palette as decoration | None. Specificity comes from real products, real requests and real shops, not ornament |
| Colour | Accent spread everywhere; token role drift (tell 8) | Role rules in section 3: lime CTA-only and once per viewport; blue never a fill; tint only for previews |
| Colour | Gradients, glows, coloured shadows | No gradients except the CSS dot grid; no shadows at all |
| Colour | Dark mode by default (tell 3) | Light only; one dark chapter with a job (trust) |
| Colour | Pale grey text "for airiness" | Muted text is `#616A75` (5.5:1); `#898989` only for large headline phrases |
| Type | Serif headline with one italic or coloured word (tell 4) | Sans throughout. Two-tone is a tone shift across a whole phrase in the same face, from the primary reference, used on headings only and not on legal pages |
| Type | Inter everywhere, one weight | Funnel Display and Funnel Sans (the brand's) plus a mono label face; three weights with distinct jobs |
| Type | Capitals without tracking | All capitals are mono labels at 0.06 to 0.12em |
| Type | Ten sizes, centred paragraphs | Eight sizes. Only the hero and closing statements are centred; body text is left-aligned at 65ch or less |
| Layout | Hero with text left and a phone right | Option A: centred headline with small pinned tiles; the product is a text thread below it |
| Layout | Three equal feature cards with an icon each (tell 2) | No feature grid. "What you can ask" is a side list plus one panel; steps are a connected list. Grids are in twos when they exist at all |
| Layout | Cards around everything | Card test applied: only the conversation frame, photo tiles, QR card and vendor panel are bordered |
| Layout | Left accent stripe on callouts (tell 6) | None. The legal summary is a tinted panel without a stripe |
| Layout | Hero, features, testimonials, pricing, FAQ, CTA by rote | Order follows this product's argument: promise, the conversation, three steps, what to ask, money and safety, where, vendors, questions |
| Layout | Everything perfectly symmetric | Tiles are pinned unevenly; sections are 40 / 50 columns; fragments break frame edges |
| Layout | Reference averaging (tell 7) | One primary; two bounded borrows; 12 px corners and pills kept, not softened to the dashboard's radii |
| Imagery | A CSS phone, a fake bezel, a blurred dashboard (tell 9) | The conversation is real HTML text in a plain frame |
| Imagery | Stock or synthetic "happy diverse family with phone" | Prompts are specific scenes with a task in progress, nobody looking at the camera, named lens and light |
| Imagery | Over-smooth skin, perfect symmetry, glowing light, six fingers | Listed in every prompt's avoid list; grain and imperfection required; every hand checked |
| Imagery | Text or interface in a generated image | Banned in every prompt; interface is added in code |
| Imagery | Abstract blobs, 3D shapes, mesh gradients as decoration | None. Decoration is the dot grid and thin drawn marks |
| Imagery | Hero image that could belong to anyone (image and identity tests) | Plantain, scotch bonnets, a strip-plaza grocery, a boot tray: specific to this product and country |
| Imagery | Implying generated people are real customers or vendors | No captions naming them; replace with real photographs when available |
| Icons | Emoji as icons or in copy (tell 5) | One outline icon set; no emoji on the site. The sample conversation has none either (`docs/CONVERSATION.md` section 2: at most one, only if the person uses them) |
| Icons | Mixed icon styles, icon above every heading | One set, 1.5 px stroke; steps use message fragments instead of icons |
| Copy | "Revolutionary", "seamless", "effortless", "AI-powered", "reimagine" | Banned-word list from copywriting.md applies. Headlines state what happens: "Groceries and repairs, handled by text." |
| Copy | "Your AI concierge for modern living" | Says what it is and what it costs: one number, $2.50 an order, yes plus PIN. Says plainly that Dovo is an AI assistant |
| Copy | Invented testimonials, user counts, star ratings, partner logos | None. The logo strip slot carries facts. Amounts in the mock-up come from a real order |
| Copy | Claims instead of scenes | The conversation is a scene: a person, Saturday, eight guests, a flickering light |
| Copy | "Reply YES to confirm" in the mock-up | Forbidden by `docs/CONVERSATION.md` section 1; the script uses "Want me to place it?" and "yes go ahead" |
| Copy | Over-writing | Each section: one heading, one or two sentences, one piece of evidence. Apply the "cut 30%" test before build |
| Copy | Machine-translated French | French is written separately and checked by a native speaker |
| Motion | Fade-up on every section while scrolling | No scroll animation. One sequence: the messages appear once |
| Motion | Looping typing dots, bouncing arrow, marquee, parallax | Nothing loops. No parallax. Reduced motion shows the finished state |
| Motion | Slow hovers, `transition: all`, linear easing | 120 ms ease-out on named properties only |
| Trust | Padlock badges, "bank-level security" | Says the actual mechanism: summary, your yes, your PIN on a secure page, Stripe for cards |

Litmus tests from anti-ai-slop.md, as they would apply to option A: hide the top bar and the page is still recognisably Hey Dovo (the conversation, the plantains, the lime action). Swap the logo for a coffee shop and the hero no longer makes sense. Remove a hero tile and the first screen still works, which is intended for the tiles; it is why the conversation, not a photograph, is the main evidence.

---

## 11. Open questions for the owner

(Question 1 and the hero are answered by D-065.)

1. **Brand reconciliation.** The chosen style and the brand tokens read from heydovo.com disagree in four places: the main button colour (style: lime; brand: blue `#3A68E0`, with no lime at all), what blue may do (style: links and dots only; brand: "never a link"), card corners (12 px against 20 px), and the page background (white against `#EDF0F4`). This plan keeps the brand's ink, blue, greys and Funnel typefaces, and takes the style's roles: lime as the single "Text Dovo" colour, blue for wayfinding, 12 px corners, white page, on the website only. Is that right, and should the vendor and admin portals later follow the same rules or keep the current ones? The white page also needs a wordmark for light backgrounds, which the site does not have today.
2. **Photographs.** The style says "never realistic photography"; you asked for photographs. The plan puts photographs in the style's small-tile role with thin drawn marks beside them. Are generated photographs of people acceptable at launch (never presented as real customers or vendors), or should the people images wait for a real shoot with a partner store, with the launch page using the conversation, the still life (image 6) and the hand close-up (image 5) only?
3. **Which first screen:** option A "Pinned tiles" (recommended), B "Thread first", or C "Counter and doorstep" (section 9)?

Facts the build needs that are already marked [CONFIRM] in the repo docs, listed here so they are not lost (not new questions): the launch cities; the legal entity name, address and contact; whether commission rates appear on the public site; the wording about Stripe and whether its logo may be shown; the carrier opt-out line; Quebec language-law requirements; the Figma file.
