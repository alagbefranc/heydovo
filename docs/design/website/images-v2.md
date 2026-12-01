# Hey Dovo website: images v2 (photographs, drawings, example order)

Follows D-065 (the Invisibletech style as-is) and closes D-070's open item (one community in the example order and the photographs). Prompts are in `prompts-v2.json` beside this file.

**Built on 2026-12-01** in `apps/website`, then revised the same day after an independent visual QA and code review. Differences from the plan below:

- **Drawings:** generated raster line drawings, not traced to SVG (section 2 is rewritten to match). The QA found the first set too tidy (a "line icon pack"), so all seven were redrawn looser (the `-v3` renders) and replaced the masters in `images/` under the same names.
- **sketch-wallet** sits in the dark "Your money" chapter, so it is drawn in that chapter's muted line `#B2B2B2` (`sketch-wallet-dark`), under the intro text rather than right of the heading (the 48 px heading fills its column).
- **What you can ask:** the Groceries photograph and the Trades drawing end each entry, under the text about the store or the trade, so no generated person sits beside the customer's quoted words (D-065). The Groceries request is one natural request to one kind of store: "a jar of kimchi and fresh rice cakes from the Korean grocer near me" / « un pot de kimchi et des gâteaux de riz frais de l’épicerie coréenne près de chez moi » (the first build's three-cuisine list read as a checklist).
- **weighing-the-dal** was regenerated (`-v3`): she stands behind the counter pouring lentils from a steel scoop into the scale's hanging pan, her other hand on the counter. Cut to 4:5 at focal y 0.25, which keeps both faces.
- **bakery-tray** keeps the vendor panel's square slot (focal x 0.15).
- **Open Graph:** `og-en.jpg` and `og-fr.jpg` are re-cut from `bakery-tray`, headline unchanged.
- Still open for the owner: section 3's first two points (per-line tax rounding gives 137 where the old example printed 136; the French page shows Ontario's 13 %).

## 1. Photographs

Rule kept from research.md §7.1 and critique.md: photographs sit flat (12 px corners, 1 px hairline, no shadow, no tilt), at most one per section outside the hero, and nobody generated is presented as a real customer or vendor. Four new photographs, no more.

| Slot | Today | v2 | Community shown |
|---|---|---|---|
| Hero tile 1 | saturday-kitchen | **stays** | Black Canadian household |
| Hero tile 2 | phone-by-the-stove | **market-morning** (new) replaces it | Chinese Canadian shopkeeper, East Asian market |
| Hero tile 3 | under-the-sink | **stays** (carries "Book a plumber the same way") | South Asian Canadian tradeswoman |
| How it works, section photo | at-the-door | **down-the-hall** (new) replaces it | Lebanese Canadian man in his seventies receiving a delivery at an apartment door |
| What you can ask, Groceries | no image | **weighing-the-dal** (new) joins, 4:5 tile | Punjabi Canadian family grocer |
| What you can ask, Trades | no image | drawing `sketch-trades` (the trades photo is already in the hero) | n/a |
| For stores and trades | on-the-counter | **bakery-tray** (new) replaces it; still a still life with no person, so nothing implies a vendor said the copy | Latin American bakery |

Result: the hero's three tiles show three communities; the page shows six across five photographs and one still life.

Retired from the landing page, kept in the repo: `phone-by-the-stove`, `at-the-door` (both usable on `/start` or a later city page), `behind-the-counter` (never placed). `on-the-counter` leaves the vendor panel; it is still the Open Graph background (`og-en.jpg`, `og-fr.jpg`), which shows plantains and yams only. Owner's call: re-cut the OG image from `bakery-tray` or `market-morning`, or leave it.

Sizes follow the slot being filled: `market-morning` 1024x1024 (served 240/480 like the tile it replaces), `down-the-hall` 1536x1024 (480/720/960), `bakery-tray` 1536x1024 (420/840), `weighing-the-dal` 1024x1536 cropped 4:5 (248/496).

Review each render by hand before use (the first set needed one regeneration for a third arm): count arms and fingers, check for any lettering on packaging, check that the scale dial and every screen face away, and reject anything that reads as costume.

## 2. Illustration system

The style's own imagery (primary-style.md, "Imagery") is loose, almost childlike line drawings pinned around the content. Ours is the quieter end of that: line only. As built:

- **What they are:** generated raster line drawings (the owner asked for illustrations, D-070), drawn loose on purpose: an uneven pen line that varies in weight, overshooting corners, a hand where one is needed and no faces. They are not traced to SVG; research.md §7.1's traced SVG marks now cover only the hero's two drawn arrows (its dated note says so).
- **Colour:** black ink `#0F0F0F` plus at most one wayfinding-blue `#0C76FE` mark per drawing (a stroke, a circle, a tick, a drop, an arrow). Blue is never a fill and never text. No lime. The one drawing in the dark chapter (the wallet) is drawn in that chapter's muted `#B2B2B2` line instead of ink.
- **Files:** masters in `images/` (`sketch-*.webp`, 1024 x 1024, transparent, lossless). `apps/website/scripts/presize-images.py` crops each to the drawing (3 % clear space), sets its colours to exactly the two above and saves a transparent lossless WebP at twice its widest display size, 6 to 25 KB each. The lines are left as drawn: not thickened.
- **Background:** transparent. No tile, card, frame or shadow. The dot grid is only behind the hero and the closing band, so the drawings sit on the plain white canvas, the vendor panel's tint or the dark chapter.
- **On phones:** at most 96 px, beside or above their text, never pushing it into an empty row; the wallet and the shop front are left out on phones.
- **Accessibility:** decorative, so `alt=""` and `aria-hidden="true"`; the text beside each already says what it shows. They are lazy (all below the first screen) and carry `width` and `height`. The descriptions in section 4 are for the asset list and for any place a drawing is used alone.

| Drawing | Where | Size, longer side (wide / phone) |
|---|---|---|
| sketch-ask | How it works, step 1, above the step title | 120 / 96 px tall |
| sketch-price | How it works, step 2, above the title | 120 / 96 px tall |
| sketch-approve | How it works, step 3, above the title | 120 / 96 px tall |
| sketch-trades | What you can ask, end of the Trades entry | 144 / 96 px tall |
| sketch-wallet | Your money, under the intro (dark chapter, `#B2B2B2` line) | 176 px wide / hidden under 600 px |
| sketch-shopfront | For stores and trades, beside the heading from 768 px | 144 px wide / not shown |
| sketch-bag | Service-area note: left of the sentence from 768 px, above it on phones | 120 / 96 px tall |

## 3. The example order

An everyday order: nothing in it belongs to one cuisine. Basic groceries are zero-rated, so tax falls on the two fees only.

**English**

- Customer: "hi, can I get milk, eggs, bread, bananas and a bag of rice delivered saturday morning?"
- Dovo: "Here's the order from a grocer 1.8 km from you:"

| Line | Cents | |
|---|---|---|
| Milk, 2%, 4 L | 629 | $6.29 |
| Eggs, large, dozen | 479 | $4.79 |
| Whole wheat bread | 349 | $3.49 |
| Bananas, 1 kg | 189 | $1.89 |
| Long-grain rice, 2 kg | 599 | $5.99 |
| Delivery, Sat 10–12 | 799 | $7.99 |
| Service fee | 250 | $2.50 |
| Tax | 137 | $1.37 |
| **Total, from your wallet** | **3431** | **$34.31** |

- "Want me to place it?" The rest of the thread (yes, PIN page, "Paid and placed") is unchanged.

**French**

- Client : « allô, est-ce que je peux avoir du lait, des œufs, du pain, des bananes et un sac de riz, livrés samedi matin? »
- Dovo : « Voici la commande, chez un épicier à 1,8 km de chez vous : »
- Lait 2 %, 4 L (629) · Œufs gros, la douzaine (479) · Pain de blé entier (349) · Bananes, 1 kg (189) · Riz à grains longs, 2 kg (599) · Livraison, sam. 10 h à 12 h (799) · Frais de service (250) · Taxes (137) · Total, de votre portefeuille : 34,31 $ (3431)
- Keep the intro and total wording already in `fr.tsx`; only the first message and the five item labels change, plus the tax line and the total.

**Arithmetic (integer cents)**

- Items: 629 + 479 = 1108; + 349 = 1457; + 189 = 1646; + 599 = **2245**
- Fees: 799 + 250 = **1049**
- Tax at 13%, rounded half up per line (docs/ALGORITHMS.md, "Round half up at each line, never on totals only"): delivery 799 × 0.13 = 103.87 → **104**; service fee 250 × 0.13 = 32.50 → **33**; tax = 104 + 33 = **137**
- Total: 2245 + 1049 + 137 = **3431** ($34.31)

Three things to raise with the owner:

1. **The live tax line is 136, and per-line rounding gives 137.** Today's example rounds once on the fee total (1049 × 0.13 = 136.37 → 136). The fees are the same in the new order, so the new line is 137. Any test or Open Graph text that pins 136 or the old total needs the same change.
2. **The French page shows the same 13%.** A Quebec order would carry GST and QST (14.975%). The caption already says amounts are examples; saying "Ontario example" or using Quebec rates on `/fr/` is the owner's and the lawyer's call.
3. **Two other places still name one community's food:** the Groceries quote in "What you can ask" ("garri, yam flour and smoked fish for the weekend") and `alt.counter`. Suggested quote if the owner wants it changed: "the usual from the corner store, plus whatever's good for soup" / « comme d'habitude au dépanneur du coin, et de quoi faire une soupe ». It could equally stay: a specific order from one real kitchen, beside photographs of several others, is not the same problem the headline had.

## 4. Alt text and descriptions

Photographs (scene only; never "our customer" or "a Dovo vendor"):

| Image | English | French |
|---|---|---|
| market-morning | A shopkeeper lowers a bunch of bok choy into a paper bag on his shop counter. | Un commerçant dépose une botte de bok choy dans un sac en papier sur le comptoir de son magasin. |
| down-the-hall | A courier hands a paper bag of groceries to an older man at his apartment door. | Un livreur remet un sac d'épicerie en papier à un homme âgé, à la porte de son appartement. |
| bakery-tray | A tray of sweet buns and crusty rolls on a floury bakery counter, with tongs and paper bags. | Un plateau de brioches et de petits pains croûtés sur un comptoir de boulangerie fariné, avec une pince et des sacs en papier. |
| weighing-the-dal | A grocer pours yellow lentils from a steel scoop into the pan of a hanging scale, her other hand on the counter. | Une épicière verse des lentilles jaunes d’une pelle d’acier dans le plateau d’une balance suspendue, l’autre main sur le comptoir. |

Drawings (decorative in place, `alt=""`; use these only where a drawing stands alone):

| Drawing | English | French |
|---|---|---|
| sketch-ask | Line drawing of a hand holding a phone, an empty speech bubble above it and a short blue stroke. | Dessin au trait d'une main tenant un téléphone, une bulle vide au-dessus et un petit trait bleu. |
| sketch-price | Line drawing of a curling paper receipt with its last line circled in blue. | Dessin au trait d'un reçu en papier qui s'enroule, sa dernière ligne entourée en bleu. |
| sketch-approve | Line drawing of a thumb on a phone held in one hand, with a blue tick. | Dessin au trait d'un pouce sur un téléphone tenu d'une main, avec un crochet bleu. |
| sketch-trades | Line drawing of a kitchen tap with an adjustable wrench on it and one blue drop. | Dessin au trait d'un robinet de cuisine avec une clé à molette, et une goutte bleue. |
| sketch-wallet | Line drawing of an open wallet beside a phone held close in a hand. | Dessin au trait d'un portefeuille ouvert à côté d'un téléphone tenu près de soi. |
| sketch-shopfront | Line drawing of a small shop front with an open door, shelves of jars and bread in the window and a crate of vegetables, a blue arrow at the door. | Dessin au trait d'une petite devanture, porte ouverte, des bocaux et du pain en vitrine et une caisse de légumes, une flèche bleue à la porte. |
| sketch-bag | Line drawing of a paper grocery bag with a baguette, greens and a bottle showing. | Dessin au trait d'un sac d'épicerie en papier d'où dépassent une baguette, des verdures et une bouteille. |

The footer line "Photos are illustrative and don't show Dovo customers, vendors or staff." stays as is.
