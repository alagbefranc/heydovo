# Website design inputs (step 4)

The design direction for `apps/website` and the `packages/ui` theme, researched and decided on 2026-12-01 (D-065). The step 4 session builds from these files.

| File | What it is |
| --- | --- |
| `research.md` | The design research (refero-design skill): brief, reference lock, tokens (§4; the decided colour values are §4.0), page plans (§5), decision ledger, imagery, SEO plan, visual options, anti-AI-slop audit. |
| `critique.md` | An independent senior-designer critique of `research.md`. Where the two differ, the critique wins, except where D-065 decides otherwise. |
| `seo-aeo.md` | Search and answer-engine research for Canada (keyword volumes, search results, what AI answers cite) with the keyword map and the FAQ questions the product can honestly answer. |
| `prompts.json` | The final image prompts (gpt-image-2.6-flare), with each image's placement and crop. |
| `images-v2.md` | The second image set (D-070): four photographs of other communities, seven generated line drawings (redrawn after the visual QA), the everyday example order, alt text, and how it was built. |
| `prompts-v2.json` | The prompts and purposes for the second set. |
| `images/` | The masters, as WebP: ten generated photographs (1536 px on the long edge, or 1024 px where generated square) and seven line drawings (1024 px, transparent, lossless). |

The images and where they are used (`apps/website/scripts/presize-images.py` pre-sizes them into `apps/website/public/images`; `src/lib/photos.ts` names them):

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
