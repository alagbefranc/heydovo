# Website design inputs (step 4)

The design direction for `apps/website` and the `packages/ui` theme, researched and decided on 2026-12-01 (D-065). The step 4 session builds from these files.

**Since 2026-12-06 the website's look is D-155** (twin.so's layout and feel in Hey Dovo's brand colours as packages/ui defines them (D-065; a first, warm cream palette was replaced the same day, D-155 item 4), Funnel Display headings, Dovo the dove in place of the photographs and line drawings; `mascot/README.md`). It replaces D-065's look and D-071's illustration style on the website; `packages/ui` and the portals keep D-065's values. The files below stay as the record of how the earlier look was made.

| File | What it is |
| --- | --- |
| `research.md` | The design research (refero-design skill): brief, reference lock, tokens (§4; the decided colour values are §4.0), page plans (§5), decision ledger, imagery, SEO plan, visual options, anti-AI-slop audit. |
| `critique.md` | An independent senior-designer critique of `research.md`. Where the two differ, the critique wins, except where D-065 decides otherwise. |
| `seo-aeo.md` | Search and answer-engine research for Canada (keyword volumes, search results, what AI answers cite) with the keyword map and the FAQ questions the product can honestly answer. |
| `prompts.json` | The final image prompts (gpt-image-2.6-flare), with each image's placement and crop. |
| `images-v2.md` | The second image set (D-070): four photographs of other communities, seven generated line drawings (redrawn after the visual QA), the everyday example order, alt text, and how it was built. |
| `prompts-v2.json` | The prompts and purposes for the second set. |
| `images/` | The masters, as WebP: ten generated photographs (1536 px on the long edge, or 1024 px where generated square) and seven line drawings (1024 px, transparent, lossless). |
| `channels-v1.md` | The ways to reach Dovo in the hero and on `/start` (D-071): placement at 1440 and 390 px, which mark or icon each channel gets, the apricot wash palette, and the **illustration style guide** (§4) for every new asset. Its opening note records what the owner changed. |
| `prompts-channels-run.json` | The prompts used for the first channel icons (gpt-image-2.6-flare): `icon-text`, `icon-call` and `icon-assistant`, none shipped (too fine at 32 to 44 px; Muse shows its own mark). |
| `prompts-channels-bold.json` | The prompts for the bold channel icons that shipped (thick marker, few strokes). |
| `channels/` | The shipped channel icon masters, as generated (1024 px, transparent PNG): `icon-text-bold`, `icon-call-bold`. |
| `brand/` | Third-party marks, official files unaltered: WhatsApp's glyph and Muse's mark, with their sources, dates and rules (`brand/README.md`). |
| `mascot/` | Dovo the dove (D-155): the concept and pose sheets, the seven transparent masters, how they were made and the rules (`mascot/README.md`). |

The images and where they were used before D-155 (`apps/website/scripts/presize-images.py` pre-sized them into `apps/website/public/images`; `src/lib/photos.ts` named them). Since D-155 the landing page shows none of the photographs or line drawings: the dove takes their places (`mascot/README.md`), and only the channel icons and marks below are still served. The Open Graph cards still use `bakery-tray` until they are remade (docs/PENDING.md), and `bakery-tray` is also the photo on the order card inside the example phone (D-155, `chat-bakery-464.webp`; `on-the-counter` was tried first and dropped for D-070):

| Image | Used on the landing page | Shows |
| --- | --- | --- |
| `saturday-kitchen` | Hero tile 1 | A woman unpacking groceries in her kitchen |
| `market-morning` (v2) | Hero tile 2 (wide screens) | A shopkeeper bagging bok choy |
| `under-the-sink` | Hero tile 3 | A plumber at a kitchen cabinet |
| `down-the-hall` (v2) | How it works | A courier handing groceries to an older man at his apartment door |
| `weighing-the-dal` (v2) | What you can ask, Groceries | A grocer pouring lentils into a hanging scale's pan |
| `bakery-tray` (v2) | For stores and trades; the Open Graph cards | A tray of buns and rolls on a bakery counter, no people |
| `sketch-ask`, `sketch-price`, `sketch-approve` (v2) | How it works, steps 1 to 3 | Line drawings, decorative |
| `sketch-trades` (v2) | What you can ask, Trades | Line drawing, decorative |
| `sketch-wallet` (v2) | Your money (from 600 px, in the dark chapter's line colour) | Line drawing, decorative |
| `sketch-bag` (v2) | The service-area note (above it on phones) | Line drawing, decorative |
| `sketch-shopfront` (v2) | For stores and trades, beside the heading (from 768 px) | Line drawing, decorative |
| `phone-by-the-stove`, `at-the-door`, `on-the-counter`, `behind-the-counter` | Not used (kept for `/start` or later pages) | |
| `channels/icon-text-bold` (D-071) | Hero channel row "Text"; `/start`'s Open Messages (ink-only cut, on lime) | Bold hand-drawn icon, apricot wash, decorative |
| `channels/icon-call-bold` (D-071) | Hero channel row "Call"; `/start`'s Call | Bold hand-drawn icon, apricot wash, decorative |
| `brand/whatsapp` (official) | Hero channel row "WhatsApp"; `/start`'s Open WhatsApp | WhatsApp's glyph, beside the word |
| `brand/muse` (official) | Hero channel row "Muse" | Muse's mark, beside the word |

## Illustration style guide

On the website, new illustrations are poses of Dovo the dove, made from the same reference sheet (`mascot/README.md`, D-155). The style guide in `channels-v1.md` §4 (D-071) still governs the channel icons: hand-drawn, loose felt-tip or fineliner line in ink, one apricot wash (`#FFC7A6`, coral `#FF8C69` for small accents) behind it and off register, at most one wayfinding-blue mark on bare background; the prompt template, sizes, file rules and the QA checklist are there. Trademarks are never drawn: they come from `brand/`, unaltered.

What D-065 decided, and how it is read (docs/DECISIONS.md has the full entry):

- **Look:** the owner's chosen Refero style ("Invisibletech") as-is, over a blend with the old brand colours. Read as: its own colour values in its roles (white dot-grid canvas, near-monochrome ink, blue only for wayfinding, lime only for the one "Text Dovo" action), pills, 12 px cards, 1 px hairlines, no shadows or gradients; link text in a darker shade of the same blue for AA. The values are `research.md` §4.0. Fonts stay Funnel Display and Funnel Sans (the style's own faces are paid). The style's full text is not kept in this public repository (Refero's terms).
- **Hero:** option A, "Pinned tiles"; built as amended by `critique.md` unless the owner overrules it on the mockup.
- **Content:** the page live at heydovo.com is the starting point.
- **Photographs:** generated, and never presented as real customers, vendors or staff (no names or quotes beside them). Real photographs of partner stores replace them when there are some. The second set (`images-v2.md`, D-070) shows other communities and adds line drawings.
- **Scope:** the public website. secure-pages and the portals decide at their own steps.

How to read them together:

- Colours and fonts: `research.md` §4.0 (D-065). The older colour values in §4.1 and §4.2 are the blend the owner turned down.
- Where `critique.md` and `research.md` differ, the critique wins, except where D-065 decides otherwise.
- Routes, page titles and structured data follow `apps/website/CLAUDE.md` and `research.md` §8. What `seo-aeo.md` adds beyond them (city pages, a `/faq` page, FAQ markup, other titles) are proposals for the owner (D-065, "Open").
- Only what is true on the day a page goes live is published: an FAQ answer about calls (step 21), trades or partner stores goes live only once that exists, and no city is named as served before launch cities are decided.
- Positioning (D-070): Dovo serves local stores for every community. Where `research.md`, `critique.md` or `seo-aeo.md` speak of African grocers as the focus (copy, headline, keyword targets), D-070 replaces it: the site says "your local store".
