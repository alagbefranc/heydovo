# packages/ui

## Purpose
The shared design system for all four web apps (website, secure-pages, vendor-portal, admin-portal): Meta's Astryx (`@astryxdesign/core`, React 19 + StyleX, prebuilt CSS) themed with the Hey Dovo tokens, plus the shared composed components.

## Tokens (D-065)
- The values are docs/design/website/research.md §4.0 (the owner's Refero style, D-065), not Figma: D-065 replaced D-064 item 3. A Figma file, if one is made, mirrors them. Names follow §4.2 (`--color-ink`, `--color-text-muted`, `--space-4`, `--radius-card`, ...); everything in §4.2 that is not a colour or a font stands.
- `src/tokens.ts` is the one place a value changes: colours as `[light, dark]` pairs (§4.0's light table and its derived dark set), plus type, space, shape and motion.
- No blue (D-178): `--color-wayfinding`, `--color-wayfinding-strong` and `--color-link-on-dark` keep their names but are ink (white in the dark set); `--color-tint` and `--color-message` are the soft grey `#EFEFEF`. The light hairline is see-through ink, `rgba(0, 0, 0, 0.14)` (`#DBDBDB` over white). test/tokens.test.ts fails on any blue token; test/theme.test.ts fails when one of Astryx's blue semantic defaults is not overridden with a non-blue value.
- The vendor and admin portals keep docs/design/VENDOR_PORTAL.md's colours until their own steps decide (D-065 "Open"); they take this theme then, or a sibling theme with the same token names.

## The Astryx theme
- Source: `src/theme/heydovo/heydovoTheme.ts` (`defineTheme`). It maps §4.0 onto Astryx's semantic tokens (accent and focus ring = ink, white in the dark set; Astryx's other blue defaults, its info status and its blue-tinted neutrals pointed at ink and the brand's greys: no blue anywhere, D-178; no shadows; 12 px containers; buttons in sentence case with normal tracking, 15 px at 44 px and 16 px at 48 px, CRAFT_RULES T8) and declares every Hey Dovo token as a theme-local token, so app CSS reads `var(--color-ink)` etc.
- Built files, committed: `heydovo.css`, `heydovo.js`, `heydovo.d.ts`, `heydovo.css.d.ts` beside the source, written by `pnpm --filter @heydovo/ui build:theme` (`astryx theme build`). Never edit them; `.prettierignore` skips them. `pnpm test` runs `astryx theme build --check` first and fails when they are stale. Rebuild after every token change and after every Astryx upgrade.
- Apps use the built theme only: a runtime (unbuilt) theme injects a `<style>` at hydration, which the CSP (`style-src 'self'`) blocks.
- `HeyDovoTheme` (`src/theme/HeyDovoTheme.tsx`, a client component) wraps Astryx's `Theme` with the built theme. Default `mode="light"`. A nested `<HeyDovoTheme mode="dark">` draws one region in §4.0's dark set (the website's "your money" chapter): every token is a `light-dark()` pair, so nothing else is needed.
- The app's root layout puts `themeRootAttributes` (`data-astryx-theme="heydovo" data-theme="light"`) on `<html>` so the first paint is themed before hydration.

## Stylesheets (load order)
The app's global stylesheet imports, in order: `@astryxdesign/core/reset.css`, `@astryxdesign/core/astryx.css`, `@heydovo/ui/theme.css`, `@heydovo/ui/base.css`, `@heydovo/ui/components.css`, then its own. Layers: `reset, astryx-base, astryx-theme, hd-components, hd-app`.
- `base.css`: element defaults (body, links, focus ring, reduced motion) inside Astryx's own `reset` layer, so they can never restyle an Astryx component (an `a { color }` must not reach a Button rendered as a link).
- `components.css`: the classes of the components below, in `hd-components`, above Astryx's layers.
- Every Hey Dovo stylesheet names the layer order at its own top: bundlers (Turbopack) move a global `@layer` statement below the imports, which once put the element defaults above Astryx's theme.
- No inline `style` attributes and no runtime `<style>` from anything here: the components' tests check the server markup.

## Fonts
- `fonts/`: Funnel Display and Funnel Sans (SIL Open Font License 1.1, `fonts/OFL.txt`), variable 300 to 800, Google Fonts' "latin" subset (Basic Latin, Latin-1 Supplement for French including `« » ×` and the no-break space U+00A0, and some general punctuation such as `’ – …`; not the narrow no-break space U+202F, so French copy uses U+00A0; apps/website's test/fonts.test.ts reads the files' cmap), 17 KB each. Downloaded once from Google Fonts on 2026-12-01; the site never calls Google (D-066: the CSP allows fonts from 'self' only).
- The Next.js apps load them with `next/font/local` (see apps/website `src/app/fonts.ts`): self-hosted, preloaded, `font-display: swap` and a size-adjusted fallback face. They set `--hd-font-display-face` and `--hd-font-body-face`, which `--font-display` and `--font-body` read.

## Components
Shared composed components (the names the apps' CLAUDE.md files use):
- `BrandHeader`: sticky bar with the wordmark, in-page links (never underlined: on fine pointers their hover turns them `--color-text-muted` over 150 ms, D-178; test/styles.test.ts; wide screens; none on the 404 page, and then no empty `<nav>`), the language switch and the lime "Text Dovo" action (optional: the website's `/start` leaves it out, since its own main button is the screen's one lime pill, research.md §5.2). The action is Astryx `Button` (`variant="primary"` = lime in this theme; `secondary` = the black pill). The theme's button and badge overrides read the tokens (`var(--color-cta)`, `var(--color-ink)`, ...), never colour literals; test/theme.test.ts checks it.
- `LanguageToggle`: EN/FR as two plain links to the twin page, each 44 by 44 px, `hreflang` set, the accessible name starting with the visible text (WCAG 2.5.3). Phones show only the other language.
- `Wordmark`, `BrandMark`, `DovoAvatar`: "hey dovo" set in Funnel Display beside the three-pill mark, recoloured for a light background (no light-background logo file exists yet, D-065 "Open"). Real text, so a link around it is named by what it shows.
- `Eyebrow`: uppercase Funnel Sans 500 label with the 6 px wayfinding dot (ink since D-178); a `<p>`, never a heading.
- `TwoToneHeading`: h1 to h3 whose second phrase is grey on its own line (`echo` #898989, 24 px and up only; `muted` on the tinted panel).
- `PhotoTile`: a pre-sized photograph in a 12 px hairline frame; alt text required; intrinsic `width`/`height` always set; lazy unless `priority`.
- `ConversationThread`: a static example conversation (no reveal animation, critique.md item 7): customer bubbles right in `--color-message`, Dovo's left in soft grey, each with a hairline and a sender label; an order summary with tabular figures whose total is computed from integer-cent lines (`formatCad`, `sumCents`, through `Intl.NumberFormat`). A web address inside a message is `.hd-msg__url`: plain monospace text, never styled as a link, since it is not one.

Why custom rather than Astryx: Astryx has no two-tone heading, eyebrow with a wayfinding dot or brand wordmark; its `Chat` components are a live chat surface (composer, scroll, client state), not a static printed example with a receipt; `Thumbnail` does not take `srcset`, `sizes` and `fetchpriority`; its language and navigation components are app shells, not a two-link switch. Astryx is used where it fits: `Theme`, `Button` (pills, also as links), `Link` (text links), `Badge` ("Example order").

Not built yet: the portal components (AppShell, StatCard, DataTable, StatusBadge, Charts, FormField wrappers, Toasts, EmptyState, ErrorState) come at the vendor-portal and admin-portal steps (docs/BUILD_PLAN.md steps 18 and 19), and secure-pages' at step 14.

## Rules
- Prefer Astryx components; build custom only when none fits, and write down why (above).
- WCAG 2.2 AA: contrast (test/tokens.test.ts checks every §4.0 pair), focus states, keyboard, screen-reader labels, 44 px touch targets (48 px for the main action).
- No app-specific business logic in this package. Copy, routes and config live in the app.
- No inline styles, no runtime `<style>`, no `dangerouslySetInnerHTML`.
- Packages (D-066): `@astryxdesign/core` 0.7.17, `@stylexjs/stylex` 0.19.2 (Astryx's runtime peer), React 19.3.1 as a peer; dev: `@astryxdesign/cli` 0.7.17 (theme build). Also dev: `@types/react` and `@types/react-dom` 19.3.0, type definitions only, which TypeScript needs for React; approved by the owner the same day (D-066). `@astryxdesign/theme-neutral` is not installed: the theme is built from scratch. Never install the unscoped `astryx` package. Astryx core and CLI have postinstall scripts that only print a setup hint; they stay blocked (`onlyBuiltDependencies`).
- Relative imports have no file extension: Turbopack (Next.js 16) does not map `.js` specifiers to `.ts` sources.

## Tests
`pnpm --filter @heydovo/ui test`: the theme build is current, the token values are §4.0's, every text/background pair meets AA, the built CSS declares every token, money formats in both languages and rejects non-integer cents, and each component's server markup (roles, names, no inline style). The components are also covered in the website's Playwright and axe run at 390 and 1440 px. Still to come: visual regression per component, and Storybook or Astryx docs tooling with EN/FR examples (with the portal components).
