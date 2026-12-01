# Critique of research.md: what a design director would spot

Ranked by how fast it reads as AI-made. Section numbers refer to research.md.

## Would be spotted as AI

1. **Headline cadence (§5.1 rows 1, 4, 10; §5.4).** "NO APP. JUST TEXT.", "Three messages. Then it's done.", "One number. Text it.", "Your regulars already text. Now the orders come to you." Four two-beat fragment pairs is the rhythm of generated copy (copywriting.md: dead words, "facts beat adjectives"). "Handled" and "trusted trades" are claims, not facts. Fix:
   - Eyebrow: "TEXT OR CALL · «CITY»"
   - h1: "Order from your African grocer by text. **Book a plumber the same way.**"
   - Support: "Text or call «number». Dovo sends the full price first. Nothing is charged until you say yes and enter your PIN."
   - How it works h2: "Ask, see the price, approve." Closing: the number itself in display type, no slogan. Vendor h2: "Take orders by text. **Keep your counter the way it is.**"
   - Replace "trusted trades" with "plumbers, electricians and cleaners registered with Dovo".

2. **The photo set is one photo six times (§7.1 grade, §7.2).** Every frame: kitchen or counter, window light, cool desaturated grade, "blue-black shadows". A fifth less saturation plus cool shadows turns dark skin ashy and reads as a filter. Fix: neutral white balance, natural saturation, varied place and distance (see prompts.json).

3. **Stock-casting tropes (§7.2 images 1, 3, 4).** Boy doing homework behind mum, girl peeking round dad's leg, homeowner with a mug in the doorway. Soft background faces are where the model fails. Fix: no secondary people; objects instead (backpack, snow boots).

4. **Hand typing on a phone (§7.2 image 5).** The model's highest-failure subject, and the most stock. Replaced with "phone-by-the-stove": one hand setting the phone face down.

5. **Shelves of "tins turned so fronts are not visible" (§7.2 image 2).** A grocery with no labels looks synthetic. Fix: frame tight on loose produce and the scale; shelves out of focus.

6. **Dusk-blue against warm hallway (§7.2 image 3)** is teal-orange by construction. Fix: flat afternoon snow light.

7. **Staggered chat reveal (§5.1 row 2).** Bubbles rising in one by one is on every AI-product page, and it plays half below the fold. Fix: render the thread static.

8. **Message bubbles used three ways (§3 borrow 1, §5.1 rows 1, 4, §5.4).** Fragments floating over photos, one per step, plus the thread. Fix: the thread only. The fragment over the store owner's photo also implies a real vendor said it; remove (§7.1 honesty rule).

## Generic

9. **Section order is the rote stack (§5.1), despite §10's claim.** Hero, proof strip, three steps, three use cases, trust band, FAQ, CTA. Fix: delete the facts strip (it repeats the eyebrow, support line and FAQ; copy test). Cut QUESTIONS from "What you can ask" (weak example, unrelated photo), leaving two entries, matching the style's "grids in twos"; two stacked rows, no side-nav.

10. **Hero fails its own image test (§10 last paragraph, §9 A).** Four 180 px tiles, two cropped from one photo, removable without loss. Thumbnails hide the photos the owner asked for. Fix: three tiles from three different photos, 240 to 280 px, one a still life; two on phones.

11. **Centred hero, centred thread, centred closing (§5.1 rows 1, 2, 10).** "Centered everything with no visual tension" (anti-ai-slop layout symptoms). Fix: thread offset right of centre and overlapping a tile; closing left-aligned.

12. **Staged script (§5.1 script).** Groceries and a flickering light in one message is a feature demo; "On it." is chatbot chirp. Fix: groceries only; the electrician exchange moves to the TRADES row.

13. **Lucide (§5).** The default generated-site icon set. After these cuts the page needs no icons.

## Type and colour

14. **JetBrains Mono labels (§3, §4.4).** The source's label face falls back to `ui-sans-serif` in its own CSS (primary-style.md, Quick Start): probably a wide-tracked sans, not a mono. A developer mono on every button says "tech pitch", and it is a third family (typography.md one-font rule; D-010 names only Funnel). Fix: Funnel Sans 500, uppercase, 0.12em; check against the preview image.

15. **Grey half of the h1 at 3.5:1 (§4.1).** The grey phrase carries the offer. Fix: `#616A75` for the second phrase at all sizes (the source allows `#4c4c4c`); delete `--color-text-echo`. *Superseded by D-065 (research.md §4.0): the source's `#898989` stays for the second phrase at 24 px and larger (AA large text); `#4C4C4C`, which the source also allows, is the choice if the second phrase must read at a glance. `#616A75` is a brand colour the owner turned down.*

16. **"Exactly two colours" is four (§3).** Blue, lime, Ice Blue tint, periwinkle. Fix: drop `#E6F1FF`; panels use brand `#EDF0F4`. *Superseded by D-065 (research.md §4.0): the source's tint `#E6F1FF` stays for preview panels and the customer's bubbles; the brand periwinkle and `#EDF0F4` are gone, so the colours are the wayfinding blue (non-text), the lime action and the tint.*

## Brand conflicts (D-010)

17. **Lime has no source in the brand, and blue's role is inverted (§4.1, open question 1).** Brand: `#3A68E0` is the main action, "never a link". Plan: blue is links only, lime is the action. The customer taps lime on the site, then meets a blue button on the PIN page. The plan is written as if decided. Needs the owner's decision, logged in DECISIONS.md and covering secure-pages.
18. **No light-background wordmark exists (§11.1).** A blocker for a white page, not a footnote.
19. **Keep the AI disclosure and the no-real-customer rule.** "Never know it's AI" applies to craft, not to what the page says.

## Options

Ship **A, amended**: three larger tiles, static thread visible in the first screen, no floating fragments, no reveal. It keeps the owner's style, and no single generated image carries the page. B is the fallback if the photos fail review: it needs none. C waits for real photography of a partner store.
