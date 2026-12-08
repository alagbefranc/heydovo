# Craft rules (the owner's rules, 2026-12-08)

The owner's 40 detail rules for every Hey Dovo interface: the website, the secure pages, the vendor portal and the admin portal. They sit beside the 20 design laws (`DESIGN_LAWS.md`, D-168).

Every render critique checks the screen against both lists before the owner sees it.

The decision record is D-175, which includes the owner's two rulings on rules that clashed with the brand (marked **Ruling** below).

## Detail

| # | Rule | How we apply it |
|---|---|---|
| D1 | Tabular numbers | `font-variant-numeric: tabular-nums` on every number that changes or lines up: prices, totals, counts, times, codes, tables. |
| D2 | Optical centering | Nudge asymmetric icons (play, arrows, chevrons) until they look centred; trust the eye over the math. |
| D3 | Concentric radius | Inner radius = outer radius − padding (a 12 px card with 4 px padding holds an 8 px inner element). |
| D4 | Alpha borders | Borders use a transparent ink, e.g. `rgb(0 0 0 / 0.12)` from the token, never an opaque grey, so they blend on any surface. |
| D5 | Layered shadows | 3–4 faint stacked shadows, never one big one. **Ruling:** only on things that float (menus, popovers, dialogs, toasts, sheets). Cards and pages stay flat with 1 px hairlines (D-065). |
| D6 | Balanced headlines | `text-wrap: balance` on headings and short display text, so no single word sits alone on the last line. |
| D7 | Origin-aware popovers | Menus and popovers grow from the button that opened them (`transform-origin` at the trigger). |
| D8 | Strong ease-out | Default easing `cubic-bezier(.22, 1, .36, 1)`: start fast, land soft; never linear for UI motion. |
| D9 | Fade scroller edges | A horizontal or overflowing scroller fades at its edges, so people know there is more. |
| D10 | Press states | On press: scale down slightly (about 0.97) plus a tiny top highlight, not just a colour change. |

## Motion

| # | Rule | How we apply it |
|---|---|---|
| M1 | Stagger list rows | Rows enter 50 ms apart. |
| M2 | Fast dropdowns | Dropdowns and menus open in 150–250 ms. |
| M3 | Shorter exits | An exit is shorter than its entrance. |
| M4 | Popovers start at 0.95 | Scale from 0.95, never from 0. |
| M5 | Squash and stretch | A switch knob stretches while it moves. |
| M6 | Anticipation | A tiny wind-up before a thrown or dismissed element moves. |
| M7 | Follow-through | The container moves first and its details catch up. |
| M8 | Move in arcs | Travelling elements follow arcs, not straight lines. |
| M9 | Ease in and out | No linear motion. |
| M10 | No bounce on everyday UI | Dialogs, deletes, forms and money steps never bounce; bounce is only for a moment of delight. |

All motion respects `prefers-reduced-motion`: it fades instead of moving.

## Typography, colour and layout

| # | Rule | How we apply it |
|---|---|---|
| T1 | Left-align long text | Anything over two lines is left-aligned. |
| T2 | Text fills half the button | A button label's size is about half the button's height. |
| T3 | Body text stays regular | Bold only for what must stand out. |
| T4 | Tinted greys | **Ruling:** greys are tinted slightly warm, toward the brand's ink, never blue. The no-blue rule holds. |
| T5 | Delete far from Save | Destructive actions sit apart from the primary action, never side by side. |
| T6 | Tight headline line height | Headlines are set tighter than body text (about 1.1–1.2 against 1.5). |
| T7 | Layer your shadows | Same as D5 and its ruling. |
| T8 | Sentence case | Labels, buttons and headings in sentence case ("Save changes", not "Save Changes"). |
| T9 | Tint text on colour | On a coloured surface, text is a tinted shade of that colour, not black. |
| T10 | Align on the baseline | Text of mixed sizes in a row aligns on the baseline, not the centre. |
| T11 | Labels, not placeholders | Every field has a visible label above it; a placeholder is only an example. |
| T12 | One hue per colour | Every shade of a colour keeps the same hue (the token scales vary lightness only). |
| T13 | More padding on the sides | Buttons and chips have more horizontal than vertical padding. |
| T14 | Say what buttons do | Buttons name the action ("Send code", "Pay $42.10"), never "Submit" or "OK". |
| T15 | More space above headings | The space above a heading is larger than the space below it. |
| T16 | Mute colours in dark mode | Dark mode uses lower-saturation versions of the colours. |
| T17 | Right-align numbers | Number columns in tables are right-aligned (with D1). |
| T18 | Gap = small text's height | Stacked text is spaced by the height of the smaller text. |
| T19 | A CTA in every empty state | Every empty state says what to do next and has the action. |
| T20 | A big landing CTA | On landing pages the main CTA is much bigger than feels normal, within the lime role rules (D-065, D-155). |

## Precedence

These rules sit with the brand rules (packages/ui tokens, D-065), the design laws (D-168) and the anti-slop rules.

The golden rules (root CLAUDE.md), docs/SECURITY.md, docs/AUTH.md and the Product principle always win.

Where a rule and a brand rule conflict, the brand rule holds and the conflict goes to the owner, as D5 and T4 did on 2026-12-08.
