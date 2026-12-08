# Design laws (the owner's rule, 2026-12-08)

Every Hey Dovo interface (website, secure pages, vendor portal, admin portal, and the shape of Dovo's messages) abides by these 20 laws. Each render critique checks the screen against them before the owner sees it.

| # | Law | What it means | How we apply it |
|---|---|---|---|
| 1 | Aesthetic-usability effect | A good-looking design feels easier to use, and small flaws are forgiven | Polish is part of done: render, critique, fix before shipping |
| 2 | Law of proximity | Things close together read as a group | Group related fields and actions; space between unrelated ones |
| 3 | Von Restorff effect | The one different item is the one noticed | The one main action stands out alone, within the lime role rules (D-065, D-155: on the landing page only the top bar's "Text Dovo" is lime) |
| 4 | Zeigarnik effect | Unfinished tasks stick in the mind | Show what is left (sign-up checklist, order steps, unpaid links) |
| 5 | Tesler's law | Some complexity can only be moved | The system carries it (defaults, calculations, retries), not the user |
| 6 | Law of Prägnanz | People read the simplest shape | Simple shapes and layouts; no decorative clutter |
| 7 | Serial position effect | First and last items are remembered best | Put the key items first and last in lists and navigation |
| 8 | Progressive disclosure | Essentials first, advanced on request | Hide rare options behind "More"; one decision per step |
| 9 | Law of common region | Same box or background reads as a group | Use one container per group; never cards inside cards |
| 10 | Goal-gradient effect | People push harder near the goal | Show progress and how close the end is (steps, checklists) |
| 11 | Law of similarity | Alike looks mean alike behaviour | One style per role: buttons, links, status words stay consistent |
| 12 | Recognition over recall | Picking from the screen beats remembering | Show options, recent items and current state; never ask users to recall ids (a PIN and one-time codes are the deliberate exception: they are recalled by design) |
| 13 | Pareto principle | 20% of features carry 80% of use | Make the top tasks one tap; the rest can be deeper |
| 14 | Occam's razor | Fewer parts when equal | The simplest design that works wins |
| 15 | Parkinson's law | Tasks fill the time given | Make tasks quicker than expected: prefilled, short, one screen |
| 16 | Uniform connectedness | Lines and frames join things | Connect steps and related items visibly (timelines, dividers) |
| 17 | Paradox of the active user | Nobody reads the manual | Teach in context: hints at the point of use, empty states that explain |
| 18 | Cognitive load | Every element costs effort | Cut anything that costs effort without helping |
| 19 | Default effect | Most people keep the default | Preselect the safe, common choice; never preselect consent, marketing opt-ins or money choices (CASL, docs/SECURITY.md) |
| 20 | Peak-end rule | Experiences are judged by the peak and the end | Make the best moment and the ending good: clear success and receipt screens |

These sit beside the brand rules (packages/ui tokens), the owner's 40 craft rules (`CRAFT_RULES.md`, D-175) and the anti-slop rules. **The golden rules (root CLAUDE.md), docs/SECURITY.md, docs/AUTH.md and the Product principle always win:** no law shortens a money step (summary → YES → PIN or payment), removes a PIN or code, or preselects consent. Where a law and a brand rule seem to conflict, the brand rule holds and the conflict goes to the owner. Decision: D-168.
