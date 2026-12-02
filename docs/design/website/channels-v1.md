# Hey Dovo website: channels in the hero, colour in illustrations (v1)

2026-12-02. Answers the owner's request of 2026-12-02: colour in the hand-drawn illustrations; icons for the ways to reach Dovo (SMS, RCS, WhatsApp, Meta Muse, a phone call); those icons in the hero. Follows D-065 (style as-is, lime only for "Text Dovo", blue only for marks), D-066, D-070, research.md §4.0, §5.1, §5.2, §7 and images-v2.md §2. Prompts actually used: `prompts-channels-run.json` (the first, finer icons) and `prompts-channels-bold.json` (the bold icons that shipped) beside this file; the shipped masters are in `channels/`.

> **2026-12-02: what the owner decided after this was written (D-071), and how it was built.** Where this file says otherwise, these win.
> - Path A, the apricot wash (`#FFC7A6`, coral `#FF8C69`) and the style guide (section 4) as written.
> - **Four channels, all on staging now:** Text, WhatsApp, Muse and Call. WhatsApp shows Meta's official glyph on staging before Meta's answer (production waits for it: the launch claim `whatsapp-mark-permission`).
> - **Muse is in the row**, as a plain item (not a link, no "soon" chip), with **Muse's official mark** from Meta's Muse site (`brand/muse/app-squiggle.svg`, unaltered) beside the word "Muse", treated like WhatsApp's glyph: smaller than our icons, never the most prominent, its own launch claim `muse-mark-permission`. The drawn stand-in (`icon-assistant`, a laptop with chat bubbles) was not shipped; only its prompt is kept. Sections 1, 2 and 5 below say Muse is absent with no icon; that is replaced.
> - **The gate** (section 1's open question): a channel whose claim is not ready is left out of production pages (the hero row and `/start`); `meta-muse` (step 22) is the one claim production may withhold instead of blocking, since only the row names it. The other channel claims still block, as their words are elsewhere on the page. Third-party marks are in `brand/README.md`.
> - **Bold icons, one box** (after the independent design review): the first icons (`icon-text`, `icon-call`, fineliner-scale detail) turned to noise at 32 to 44 px and the flat brand marks out-shouted them, so Text and Call were redrawn with a thick marker in a few strokes (`channels/icon-text-bold.png`, `channels/icon-call-bold.png`); every channel's icon sits in one square box (32 px on phones, 36 px from 768 px, 28 px on `/start`), ours filling it and a brand mark centred inside, smaller. The first masters are not kept (their prompts are).
> - Built in `apps/website` (its CLAUDE.md says how): the row two by two on phones (four items do not fit one line at 390 px), one line with three (production while Muse is left out) and from 768 px; `/start`'s pills grew to 56 px for the icons.

## 1. Decision: a channel row under the hero's actions

**The eyebrow "Text, WhatsApp or call" comes down from above the headline and becomes a row of three tappable ways, directly under the lime button.** The words were already there; the row turns them into pictures you can tap. No new claim is made.

Order in the hero copy column, top to bottom:

1. `h1` (no eyebrow above it any more)
2. support sentence with the number (unchanged)
3. actions: lime "Text Dovo", then "How it works ↓" (unchanged)
4. **channel row** (new)
5. "Dovo is an AI assistant. It speaks English and French." (unchanged)
6. the example conversation (unchanged)

Why here and not in the eyebrow's place: a 44 px icon row above the headline would be the first thing read and would push the `h1` down; under the button it reads as "or reach Dovo your way", which is what it is. Why not chips with outlines: three outlined pills beside the lime pill read as four buttons, and D-065 allows one conversion action per screen. The row is quiet: no border, no fill, no lime.

### The row

| | Desktop 1440 | Phone 390 |
|---|---|---|
| Items | icon, then label to its right | same |
| Icon box | 44 x 44 px | 36 x 36 px |
| Label | Funnel Sans 15 px / 500, `--color-text` | 14 px / 500 |
| Gap icon to label | 8 px | 6 px |
| Gap between items | 32 px | 20 px (one line: about 290 of 358 px available) |
| Row height / tap target | 48 px | 44 px |
| Space above (from actions) | 20 px | 16 px |
| Space below (to AI line) | 12 px | 8 px |
| Alignment | centred, like the rest of the copy column | centred; wraps to a second centred line if a fourth item is ever added |

- Labels: **Text**, **WhatsApp**, **Call**. French: **Texto**, **WhatsApp**, **Appel**. The brand name is always written "WhatsApp", never uppercased, shortened or replaced by the glyph.
- Links: Text opens `/start?src=hero-row` (the same route as the lime button: the device picks RCS or SMS); WhatsApp opens `/start?src=hero-row&ch=wa`; Call is `tel:` with Dovo's number. All built from `src/config/site.ts`, as `/start` already requires.
- Hover and focus: the label gets the 1 px underline of `.text-link`; focus uses `--focus-ring`. The icon does not move, tint or animate.
- Accessible names: "Text Dovo", "Message Dovo on WhatsApp", "Call Dovo at «number»". The icons are decorative (`alt=""`), since each has its label.
- Height budget on phones: the eyebrow leaves (about 30 px) and the row arrives (about 60 px), so the conversation starts about 30 px lower. Acceptance check: at 390 x 844 the conversation's header and the customer's first bubble are still in the first screen (critique.md). If they are not, the AI line moves under the conversation's caption on phones.
- No larger hero illustration. The hero already holds three photographs, the conversation and two drawn notes; a fourth picture would break the critique's "one focal object". So `prompts-channels.json` has icons only.

### How many channels, and when

SMS and RCS are one thing to a customer: a text to the number, in the phone's own messages app. The hero shows them as one item, "Text". The words "SMS, RCS or WhatsApp" stay where they are, in "How it works".

| Channel | In the hero row | True when (docs/BUILD_PLAN.md) | Launch gate claim (`src/config/launch.ts`) |
|---|---|---|---|
| Text (SMS and RCS) | from the first production build | step 8, with ordering 9, 11, 13, 16 | `order-by-text` (exists) |
| WhatsApp | when its claim is ready | step 8, and WhatsApp Business approval of the number | `whatsapp` (exists) |
| Call | when its claim is ready | step 21 | `phone-calls` (exists) |
| Meta Muse | not in the hero now | step 22, and Meta's approval of the connector | none yet: add `meta-muse`, steps [22], on the day copy first mentions it |

- The row is drawn from one list, each entry naming its claim id. An entry whose claim is not ready is not rendered in production: no greyed "soon" chip, no badge. A dead chip in the hero is a promise about the future and a tap that goes nowhere. (Wise's contact screen, reference 4, labels unavailable routes, but there the person has already asked for help and needs to know; a first-time visitor does not.)
- The row works with two or three items. With one item it is not rendered at all: the lime button already says it.
- Today the gate blocks production until every claim is ready, so the first production build shows all three. If the owner launches before step 21, "or call" leaves the copy (the gate's own rule) and the row shows Text and WhatsApp. That needs a small change the implementer should raise: a claim that can be withheld (copy and chip removed) instead of blocking. It is a change to the gate's behaviour, so it is the owner's call.
- Staging may show all three now, as the gate allows.
- Muse later: first as one plain sentence in "How it works" or Questions, then in the row only if Meta supplies a badge and approves its use (section 2). Until step 22 ships, the site does not mention it and no icon is made for it.

### The same icons on `/start`

- **Phone.** The two pills stay text-first and full width; each gains a leading icon and grows from 48 to 56 px so a 32 px icon fits. "Open Messages" (lime): `icon-text` in its line-only cut (ink, no wash, no blue dot: nothing coloured sits on lime). "Open WhatsApp" (outline): the official glyph, 24 px, with its clear space, never tinted. "Or call «number»": `icon-call` at 32 px before the line.
- **Desktop.** Under the QR card, the "or" routes become three items in the hero row's layout at the larger size (56 px icons): the number with Copy (text icon), "Open WhatsApp on this computer" (official glyph), "Call «number»" (call icon).
- Same files, same labels, same order as the hero, so the two pages teach one vocabulary.

## 2. Per channel: generated icon or official mark

Rule for every session: **never generate, redraw, trace, recolour or "sketch-style" a trademark.** A brand is shown by its official file, unaltered, or by its name in words.

| Channel | What we show | Source |
|---|---|---|
| SMS | generated colour sketch `icon-text` | `prompts-channels.json` |
| RCS | shares `icon-text` under the label "Text". If it must stand alone: generated `icon-rich-text` and the plain letters "RCS" in copy. No Google or RCS mark | `prompts-channels.json` |
| WhatsApp | the official glyph, unaltered, beside the word "WhatsApp" (path A); or the word alone (path B) | WhatsApp Brand Resource Center logo pack |
| Meta Muse | nothing until step 22; then only what Meta supplies and approves | Meta Brand Review |
| Phone call | generated colour sketch `icon-call` | `prompts-channels.json` |

### WhatsApp (pages read on 2026-12-01)

Read: Meta's WhatsApp brand page (meta.com/brand/resources/whatsapp/whatsapp-brand) and Meta's permission page (meta.com/brand/resources/meta/my-request).

- May we show the mark? **Yes, with conditions.** "Use the WhatsApp name and logos found on our WhatsApp Brand Guidelines website only, and not those found anywhere else."
- Unaltered: "you may not modify the WhatsApp Brand Resources in any way"; "You shouldn't modify any colors in our logos." Scaling is allowed, but the mark must not be "the most distinctive or prominent feature" of the page.
- "DON'T combine the WhatsApp name or logos ... with any other logo." So no blob, wash, ring or Dovo mark touching it.
- "DON'T use an image confusingly similar to the WhatsApp telephone logo." **This constrains our own call icon**: a handset alone, never inside a speech bubble or a circle, never green.
- The name: capital W and A, never abbreviated, never a verb; never use the logo "to replace the word WhatsApp in a sentence". Check that no button style uppercases a label containing it.
- Permission: the request page lists "Marketing or advertising on TV or online" among uses that need a request, and says "All other forms of marketing do not require permission but must use the officially provided assets and abide by the guidelines". A contact link on our own website sits between the two, so **the owner files one request** through the Brand Resource Center form (or through the Meta or Telnyx contact handling WhatsApp Business approval) with a screenshot of the hero and `/start`. Until it is answered, production uses path B for this item (the word alone).
- File: the "Logo pack" on that page, downloaded after accepting its terms ("I have read and accept the applicable guidelines"). Self-host the SVG unchanged; do not hotlink, do not take it from an icon library.
- Not on the page I could read: which colour versions the pack holds, clear space and minimum size. Take them from the guideline PDF inside the pack. If it includes a one-colour black glyph, use that (it keeps the page near-monochrome, D-065); otherwise the green one as supplied.

### RCS and Google (pages read on 2026-12-01)

Read: Google's "RCS for Business brand guidelines" (developers.google.com/business-communications/rcs-business-messaging/terms-and-policies/branding-and-marketing). Its brand book (goo.gle/RCSforBusinessBrandBook, a Google Slides file) could not be fetched (sign-in required).

- May we show a mark? **No.** Use of the "RCS for Business" trademark is "restricted to authorized partners of RCS for Business", and assets that include or reference it or Google trademarks "must be reviewed and fully approved by Google" (rcsforbusinessmarketing@google.com, a week or more), with the line "RCS for Business is a trademark of Google LLC." We reach RCS through Telnyx; the page does not say a sending brand counts as a partner.
- The page says nothing about the Google Messages name or logo. No Google Messages mark, and `/start` keeps "Open Messages" as a plain description of the phone's own app.
- So: the generic generated sketch, and "RCS" only as plain letters in a sentence (as "How it works" has it). Never "RCS for Business", never a Google logo. If the owner wants a mark, that is a written request to Google, best made through Telnyx.

### Meta Muse / Meta AI (pages read on 2026-12-01)

Read: Meta's trademark list (meta.com/brand/resources/meta/our-trademarks) and permission page. A Meta AI brand page (meta.com/brand/resources/meta-ai) returned 404; I found no published third-party guideline for a Meta AI or Muse mark.

- May we show a mark? **No, not without Meta's written approval.** "You may only use our trademarks with our permission, including as authorized by any brand guidelines we may publish." "Meta AI" and its logo are on the trademark list. "Muse" is not, and the page says absence from the list waives nothing. "Partnership activations and branding" need a request.
- And it is not built (step 22), so by apps/website/CLAUDE.md it is not on the site at all yet.
- When step 22 ships: the Muse submission checklist (services/mcp-connector-service/CLAUDE.md) gains one line, "ask Meta which badge or wording a listed connector may use on its own website". Use exactly what comes back. Before that, a plain sentence without any mark, once it is true.
- No stand-in icon. A hand-drawn ring, spark or infinity loop would read as Meta's mark.

## 3. Colour in illustrations

### The palette

Lime and blue keep their roles exactly. One new hue enters, for illustrations only.

| Name | Hex | Where | Contrast notes |
|---|---|---|---|
| Ink | `#0F0F0F` | every line | 12.8:1 on apricot, 8.4:1 on coral |
| Wayfinding blue | `#0C76FE` | still at most one small drawn mark per illustration; never a wash | 4.2:1 on white, only 2.8:1 on apricot: **the blue mark is drawn on bare background, clear of the wash** |
| Apricot (new) `--color-wash` | `#FFC7A6` | the wash: one loose swipe behind the ink | 1.5:1 on white, 1.3:1 on the tint `#E6F1FF` and the soft `#EFEFEF`: visible, never carries meaning |
| Coral (new) `--color-wash-strong` | `#FF8C69` | the same hue, stronger: small spots only (a tomato, a ringing mark), at most a tenth of the wash area; and the wash itself inside the dark chapter | 2.3:1 on white; 8.4:1 against the dark chapter's `#0F0F0F` |
| Lime `#DCF58F` | | **never in an illustration** | |
| Any green | | **never in an illustration**: it would sit between the lime button and WhatsApp's green | |

- Why one hue: the page is near-monochrome by decision, and a two-colour print (black plus one spot colour) is what a sketchbook page run through a risograph looks like. Three pastel washes would turn it into the stock "friendly SaaS illustration" look the anti-slop reference warns about.
- Why apricot: hue about 20°, far from lime (75°) and blue (214°), warm against a cool neutral page, and it belongs to the subject (bread, a paper bag, a kitchen).
- Wash colours are illustration-only tokens: never a button, badge, background band, text, link or hover state. Photographs are untouched.
- Owner's decision, flagged: this adds a third colour family to D-065's two. The alternative that stays closest to the source style (its own drawings use lime and blue) is a lime or sky-blue wash; that changes D-065's reading "lime only for the one action" and is not recommended.

### How the colour goes on

- One swipe of a broad marker or a loose watercolour wash, **behind** the ink line.
- Out of register: shifted about 5 to 8 % of the drawing's width down and to the right, so it misses the outline. It never follows the outline and never fills a closed shape exactly.
- It covers about a quarter to a third of the drawing. One blob; two at most on a wide drawing.
- Flat, a little streaky or uneven at the edge. No gradient to another colour, no shading, no shadow under the object.
- One wash hue per drawing, plus the one blue mark on bare background. The wallet drawing in the dark chapter: `#B2B2B2` line, coral wash.
- The seven existing drawings (images-v2.md §2) get the same treatment when regenerated: same subjects, the wash added. Do it as one batch so the page never shows washed and unwashed drawings together.
- Not a vector shape with a crisp edge, and not a CSS blob behind the image.

## 4. Illustration style guide (for every new asset)

From now on every non-photographic asset is a hand-drawn illustration or a big hand-drawn icon in this style. No icon library, no emoji, no 3D, no flat vector spot art. The small interface arrows and the two drawn notes in the hero stay inline SVG.

### Two kinds

| | Illustration | Big icon |
|---|---|---|
| Shown at (longer side) | 96 to 176 px | 32 to 72 px |
| Pen in the prompt | 0.4 mm black fineliner | 1.2 mm black felt-tip pen |
| Strokes | 12 to 18 | 6 to 9 |
| Subject | a small scene or object, may include a hand, never a face | one object, no hands, fills about 70 % of the frame |
| Master | 1024 x 1024, transparent | 1024 x 1024, transparent |

The pen changes with the display size so the line looks the same weight on the page (about 1 to 1.5 px). A fineliner line shown at 40 px disappears; a felt-tip line shown at 160 px looks like a cartoon. Never show an asset below 32 px.

### Prompt template

Fill the three slots; keep the rest word for word. Under 1,200 characters. `kind` "icon" or "illustration", `size` "1024x1024", `quality` "high", `background` "transparent", model gpt-image-2.6-flare.

> A [small spot drawing / quick sketch] made by hand with a [1.2 mm black felt-tip pen / 0.4 mm black fineliner] on paper, then scanned, on a fully transparent background. Loose and confident, [6 to 9 / 12 to 18] strokes; lines wobble slightly, overshoot at corners and leave small gaps where they should meet; nothing is perfectly straight, symmetric or closed. The subject fills about 70% of the square frame, centred. Subject: **[one sentence: the object, its angle, one true detail]**. Colour: behind the ink, one loose swipe of apricot marker (#FFC7A6), flat and slightly streaky, about a third of the drawing's area, shifted down and right so it misses the outline like an off-register risograph print. The only other colour: **[the one blue (#0C76FE) mark]**, on the bare background, clear of the wash. Avoid: no logos, no brand marks, no letters, no numbers, no readable text; no green; no second wash colour, gradients, shading, hatching, grey tones or shadow; no circle, badge or frame around the subject; no clip-art or icon-set look; no uniform vector strokes; **[no hands or faces / no faces with features]**; no sparkles.

### Files and sizes

- Master: `images/<name>.webp`, 1024 x 1024, transparent, lossless. Keep the prompt in the prompts file under the same name.
- Served: transparent lossless WebP at twice the widest display size (icons: 144 px for the 72 px use; a 96 px cut covers the hero row and phones), with `width` and `height` set. Target under 12 KB for an icon, 25 KB for an illustration.
- `apps/website/scripts/presize-images.py` today sets every pixel to ink or blue. It needs a third and fourth target (apricot, coral) chosen by hue, keeping each pixel's alpha so the streaks survive, and a "line-only" output that drops wash and blue pixels (for the lime pill and any tinted surface where the wash would muddy). That is an implementation change in `apps/website`, not done here.
- Transparency: the wash is part of the image, with soft alpha at its edge. No card, tile, frame or shadow around it. Check each file on white, on the tint `#E6F1FF` and on the dark chapter before use.
- Accessibility: decorative beside its text (`alt=""`, `aria-hidden`); when an icon stands alone it gets a real `alt` and its link an accessible name.
- First-screen icons (the hero row) are not lazy; everything else is.

### What to avoid

- Any trademark or anything that could be taken for one: no logos, app icons, phone-in-a-bubble, coloured circles with a glyph, rings, sparkles.
- Letters, digits, readable screens, signs, price tags.
- Green and lime. A second wash hue. Gradients, glow, drop shadows, hatching, grey tone.
- A wash that fills the outline neatly (that is a coloured vector icon again).
- Rounded-square or circular containers, a consistent corner radius, perfect symmetry: the "line icon pack" look the first drawings were rejected for (images-v2.md).
- Faces with features. Hands in icons.
- Cultural shorthand and costume (research.md §7.1).

### QA checklist (every render, by eye, before it is used)

1. **Not an icon pack.** Put it beside a Lucide icon of the same thing. If they could be siblings, reject: lines must wobble, overshoot and leave gaps.
2. **Stroke count and weight.** Roughly the number asked for; at its real display size the line is about 1 to 1.5 px, not a hairline and not a cartoon outline.
3. **Hands.** Where there is one: five fingers, one thumb, a grip that could hold the object. Icons have none.
4. **Stray marks.** No specks, ghost strokes, signature-like squiggles, paper texture, or a faint frame at the edge. Zoom to 400 %.
5. **No lettering.** Scribbles that stand for text must not resolve into letters or digits in any script.
6. **Trademark check.** Nothing resembles WhatsApp's phone-in-a-bubble, Meta's marks, Google's or Apple's message icons, or any app icon. The call handset is alone, not in a bubble or circle.
7. **Colour count.** Ink, one apricot family wash, at most one blue mark. The blue mark sits on bare background.
8. **The wash misses.** It is offset, does not trace the outline and covers no more than about a third.
9. **Transparency.** Alpha is clean on white, tint and dark; no white halo, no opaque rectangle.
10. **Small-size test.** Shrink to the smallest size it will be shown at (32 or 36 px for icons). Still readable as the object in one second?
11. **Set test.** Lay the new one beside the others on the page: same pen, same looseness, same wash colour and offset direction.
12. **Honesty.** It shows something true on the day the page goes live (apps/website/CLAUDE.md).

Reject and regenerate rather than retouch. Keep rejected renders out of the repo.

## 5. Icons to generate

| File | Kind | Used |
|---|---|---|
| `icon-text` | icon | hero row and `/start`, label "Text" (SMS and RCS) |
| `icon-call` | icon | hero row and `/start`, label "Call" |
| `icon-rich-text` | icon | only if RCS is shown on its own (path B's wider row, or a later FAQ) |

Not generated: WhatsApp (official file or the word), Meta Muse (nothing), any Google or RCS mark.

## 6. References

Refero (searched 2026-12-01, web and iOS, eleven queries). Honest note: Refero returned no hero that shows a row of "text us / WhatsApp / call" icons under its main button; consumer products that live in a messaging thread are thin in its library. The decision rests on the nearest patterns below and on the constraints already decided (D-065, critique.md).

1. **ManyChat, "Where would you like to start?"** (web, da81994f-1424-45ca-a0c8-e20c63bb99f7). Five channels as equal rows, each the official brand mark beside its name, each one tap into that channel. Taken: mark plus name, never a mark alone; official marks shown as supplied, not restyled to match the page.
2. **Meta AI, "Meta AI lives where you do"** (web, 34007e57-f699-4322-bcc9-83862db29358). Four cards, each a platform icon, its name and one sentence, placed mid-page; the hero itself carries one action. Taken: availability is secondary to the main action; channel detail belongs below, the hero gets only the short row.
3. **Telegram, phone number action sheet** (iOS, 581984af-3df8-4732-9639-65ac6348490b). The number on top, then a short list of ways to use it. Taken: the number first (our support sentence), the ways right under it.
4. **Wise, "Talk to our team"** (iOS, 05bcc3d7-7261-4217-83b3-60eb1c797feb). Email, Chat, Call rows with icons; unavailable ones greyed and labelled. Considered and rejected for the hero (see section 1); it is the right pattern if a channel is ever temporarily down on `/start`.
5. **Stanley, "Just text him"** (web, ec3f2a64-29fc-463e-8371-7118659d5812). A text-first product sells one action with a real conversation beside it, no logo row. Taken: the lime button and the conversation stay the hero; the row must not compete.
6. Already locked in research.md §5.2 and kept: **Revolut flow 79** (two routes offered together), **Square 94aecfab** (the number with Copy).

Brand pages read (2026-12-01): Meta's WhatsApp brand page, permission page and trademark list; Google's RCS for Business brand guidelines. Could not read: Google's RCS brand book (sign-in), a Meta AI brand page (404), the guideline PDF inside WhatsApp's logo pack (needs the terms accepted).

Skill references used: refero-design `anti-ai-slop.md` (emoji and generic illustration tells, decorative colour turned into UI), `icons.md` (stroke weight follows display size; never mix icon sets), `color.md` (few colours, strict roles).

## 7. Two paths

**Path A (recommended).** Hero row of three: Text (generated sketch), WhatsApp (official glyph, unaltered, after Meta's answer), Call (generated sketch). SMS and RCS are one item. Muse is absent until step 22. Apricot wash. This is the least the page needs to say everything that will be true at launch.

**Path B (no third-party marks; also the fallback while Meta's answer is pending).** Same row and position, but WhatsApp is the word alone in the same type, with no icon, so only our own drawings appear. If the owner wants every way named separately, the row becomes Text (SMS), Rich text (RCS, `icon-rich-text`), WhatsApp (word), Call, and later Muse (word): five items wrap to two lines at 390 px, "RCS" needs explaining to most visitors, and each needs its own claim in the launch gate (`rcs` would be new). Not recommended for the hero; workable as a "Ways to reach Dovo" block lower on the page.

Either path: the placement, the gate rule (not live, not shown), the palette and the style guide are the same.

## 8. Open for the owner

1. Path A or B.
2. Apricot `#FFC7A6` (with coral `#FF8C69`) as the one illustration colour: yes, or a different single hue.
3. File the WhatsApp permission request (section 2).
4. Whether a claim may be withheld from the page instead of blocking production (section 1), if launch comes before calls are built.
5. Regenerate the seven existing drawings with the wash, as one batch: yes or no.
