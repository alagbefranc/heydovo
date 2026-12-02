# Third-party marks on the website

Official files of other companies' marks that the website shows beside a channel's name (D-071; `../channels-v1.md` §2). Rule for every session: **never generate, redraw, trace, recolour or restyle a trademark.** A mark is shown from its official file, unaltered except for its size, or the brand is named in words. Our own hand-drawn icons are in `../channels/`, not here.

Each mark needs the owner's confirmation of the brand owner's permission before production shows it: the launch gate (`apps/website/src/config/launch.ts`) has one claim per mark, and a production build fails while a mark it would show is not confirmed.

| Mark | Files here | Served as | Launch claim |
| --- | --- | --- | --- |
| WhatsApp glyph | `whatsapp/` | `apps/website/public/images/whatsapp-glyph-56.png` | `whatsapp-mark-permission` (blocks while the glyph is used) |
| Muse mark | `muse/` | `apps/website/public/images/muse-mark.svg` | `muse-mark-permission` (blocks once Muse would be shown, i.e. once `meta-muse` is ready) |

## WhatsApp

- **Source:** Meta's WhatsApp Brand Resource Center, https://www.meta.com/brand/resources/whatsapp/whatsapp-brand/, its "Logo pack", downloaded on 2026-12-02 at the owner's request, after accepting its terms ("I have read and accept the applicable guidelines"). The guidelines say to use only the logos from that page, not from anywhere else.
- **Files** (unchanged, from the pack's `01_Glyph/01_Digital RGB/`):
  - `whatsapp/Digital_Glyph_Green_RGB_2026.svg` (`03_SVG`): the glyph in WhatsApp green `#25D366`, its colour set by an internal `<style>` element.
  - `whatsapp/Digital_Glyph_Black_RGB_2026.svg` (`03_SVG`): the one-colour version (`#111B21`), kept as the near-monochrome alternative; not used.
  - `whatsapp/Digital_Glyph_Green_RGB_2026.png` (`02_PNG`, 2880 x 2880, transparent, one flat colour `#25D366`).
- **What the site serves:** the official PNG scaled to 56 x 56 (twice its widest display size, 28 px) by `apps/website/scripts/presize-images.py`: only the alpha (the shape) is resampled; the one colour is read from the file and kept, and `apps/website/test/images.test.ts` fails if any visible pixel is not exactly `#25D366`.
- **Why the PNG and not the SVG:** the SVG's colour lives only in its internal `<style>`. Static files are served with the site's non-HTML CSP, `default-src 'none'` (`apps/website/public/_headers`), and a browser that applies an image's own CSP drops that style and paints the glyph black. Chromium (tested 2026-12-02) does not apply it and painted the SVG green; WebKit and Firefox are not installed in the build container, so that could not be checked there. The PNG paints the same in every browser without loosening the CSP. The e2e test samples the painted glyph and fails unless it is green.
- **Rules from the guidelines page** (read 2026-12-01 and 2026-12-02):
  - Unaltered: "you may not modify the WhatsApp Brand Resources in any way", "You shouldn't modify any colors in our logos". Never combined with another logo, wash, ring, frame or the Dovo mark.
  - Scaling is allowed, "as long as they are not the most distinctive or prominent feature" of the page: on the site every channel icon sits in the same square box, ours filling it and the glyph centred in it, smaller (28 px in a 36 px box in the hero from 768 px, 24 in 32 on phones, 22 in 28 on `/start`), beside its word.
  - The name: "WhatsApp", capital W and A, never abbreviated, never a verb; the glyph never replaces the word in a sentence.
  - Clear space and minimum size are not stated on the page, and the pack has no guideline PDF. Kept on the site: the box leaves at least 3 px of clear space around it, the word at least 12 px away, never smaller than 22 px.
  - Permission: Meta's permission page lists online marketing as needing a request and is unclear about a contact link on a company's own website. The owner confirms Meta's answer before production shows the glyph (`whatsapp-mark-permission`). If the answer is no, the channel shows the word alone (`icon: { kind: "none" }` in `apps/website/src/config/channels.ts`), which needs no permission.

## Muse

- **Source:** Meta's Muse site, https://muse.ai ("Muse — Your Personal AI Agent from Meta"), downloaded on 2026-12-02 at the owner's request.
- **Files** (unchanged):
  - `muse/app-squiggle.svg`: the app icon, a blue squiggle "M" on a transparent 100 x 100 canvas, one path filled with a linear gradient from `#0082FB` through `#0064E0` to `#0040DC`.
  - `muse/muse-logo.svg`: the same mark, differently formatted; kept for reference, not used.
- **Checked:** plain path and gradient only; no `<script>`, `<style>` element, link, `<image>` or external reference. Each gradient stop carries its colour as a presentation attribute (`stop-color`) and again in a `style` attribute (which adds the display-p3 value). This one file is served with its own CSP, `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'` (`apps/website/public/_headers`, a rule for this path only), so those style attributes apply as Meta wrote them; even without it the presentation attributes paint the same sRGB blues. The e2e test samples the painted mark and fails unless it is blue.
- **What the site serves:** `apps/website/public/images/muse-mark.svg`, `app-squiggle.svg` copied byte for byte (`apps/website/test/images.test.ts` compares them), shown 28 px wide in a 36 px box in the hero (24 in 32 on phones), beside the word "Muse" (French "Muse"), which is quieter than the other names (muted, no pointer) since Muse is not a link yet.
- **Rules:** sizing only, never recoloured or redrawn; decorative beside its word, never the most prominent thing on the page (treated like WhatsApp's glyph). Meta's trademark page: its marks only with its permission. The Muse channel itself is not built (docs/BUILD_PLAN.md step 22): production leaves it out while `meta-muse` is not ready, and once it is, `muse-mark-permission` blocks production until the owner confirms Meta's permission for the mark.
- Our earlier drawn stand-in (a laptop with chat bubbles) was not shipped and its master is not kept; its prompt stays in `../prompts-channels-run.json`.

## Checksums

SHA-256 of every file here and of the two files the site serves, from the repository root (`sha256sum -c` reads this block). `apps/website/test/brand-checksums.test.ts` fails if any file differs, or if a file in this folder or a served mark is missing from the list; after a deliberate change (a new official file, the glyph re-sized), update this block in the same change.

```text
f7b1311db718533e671645f57cd94b92f0e006e61d7e6581a80675fc5a478fc4  docs/design/website/brand/whatsapp/Digital_Glyph_Green_RGB_2026.svg
dea0d50de5d2e53320246d7172a2b8e84a999caa7798cd91681e63831cba6ed9  docs/design/website/brand/whatsapp/Digital_Glyph_Black_RGB_2026.svg
c625e9105f2e27a4af88f547ff2e38d4e8b1ae9c0ae9a9b2f728cf24b6bbb6fc  docs/design/website/brand/whatsapp/Digital_Glyph_Green_RGB_2026.png
6373d89d274258a38432f3c3729cd716498b8ded849b174a7998683dcf4aaba5  docs/design/website/brand/muse/app-squiggle.svg
73bdf6aed3c3a03b2181c69532672554fca8a1d303644c301abb1caf5300d703  docs/design/website/brand/muse/muse-logo.svg
a313b386919de1156a9401dc9c6e049878fc577bb36fc904d6153d0d78f5c31b  apps/website/public/images/whatsapp-glyph-56.png
6373d89d274258a38432f3c3729cd716498b8ded849b174a7998683dcf4aaba5  apps/website/public/images/muse-mark.svg
```

## Not shown

- No Google, RCS or Google Messages mark: Text covers SMS and RCS with our own icon (`../channels-v1.md` §2).
- No Meta AI logo, no Meta logo.
