/**
 * The pre-sized images in public/images (D-066), made by scripts/presize-images.py (apps/website
 * CLAUDE.md, "Dovo the dove"). Each file is twice its `width`/`height`, which the markup declares so
 * the browser reserves the right box before it loads; the CSS then sets the drawn size. Phones draw
 * every image at or under its declared size; wide screens draw some doves up to about 1.5 times it
 * (the masters are only 316 to 485 px wide), so there one file pixel covers about 0.7 CSS px.
 * test/images.test.ts reads every file and checks them.
 */

/**
 * Dovo the dove (D-155): felt-plush poses cut from the generated pose sheet
 * (docs/design/website/mascot), one transparent lossy WebP each at twice its widest display size.
 * Decorative wherever it appears: the text beside it says what it shows.
 */
export interface MascotImage {
  src: string;
  width: number;
  height: number;
}

function mascot(name: string, fileWidth: number, fileHeight: number): MascotImage {
  return {
    src: `/images/${name}-${String(fileWidth)}.webp`,
    width: fileWidth / 2,
    height: fileHeight / 2,
  };
}

export const MASCOT = {
  /** Waving, with its messenger bag: the hero, beside the phone. */
  wave: mascot("dovo-wave", 360, 400),
  /** In an apron with a bag of groceries: the statement and the Groceries card. */
  grocer: mascot("dovo-grocer", 300, 422),
  /** In a hard hat with a tool belt: the statement and the Trades card. */
  trades: mascot("dovo-trades", 300, 370),
  /** How it works, step 1: texting. */
  texting: mascot("dovo-texting", 220, 310),
  /** How it works, step 2: the receipt. */
  receipt: mascot("dovo-receipt", 240, 298),
  /** How it works, step 3, and the closing band: flying with a paper grocery bag. */
  flying: mascot("dovo-flying", 440, 438),
  /** Dovo's face, the avatar in the example conversation's header. */
  avatar: mascot("dovo-avatar", 80, 80),
} as const satisfies Record<string, MascotImage>;

/**
 * The one photograph on the page (the owner, 2026-12-06): the picture on Dovo's order card in the
 * example conversation, a tray of bread from docs/design/website/images/bakery-tray.webp
 * (generated, D-065; never shown as a real store; not the counter of plantains and yams, D-070),
 * cropped to the card's shape. Not decorative: it carries the alt text of the copy
 * (`thread.photoAlt`), and the caption under the phone says it is an illustration.
 */
export const CHAT_PHOTO = {
  src: "/images/chat-bakery-464.webp",
  width: 232,
  height: 128,
} as const;

/**
 * A channel icon or mark (docs/design/website/channels-v1.md, D-071): one file, its `width` and
 * `height` the widest size it is shown at (CSS px; each place sets its own size in CSS).
 */
export interface Icon {
  src: string;
  width: number;
  height: number;
}

/**
 * Our hand-drawn big icons (channels-v1.md §4), in their bold cut (a thick marker, few strokes: the
 * first, finer cut turned to noise at 32 to 44 px): transparent lossless WebP at twice their widest
 * display size (36 px), from docs/design/website/channels by scripts/presize-images.py.
 * `textLine` is the ink-only cut for the lime pill, where nothing coloured may sit.
 */
export const ICONS = {
  text: { src: "/images/icon-text-72.webp", width: 36, height: 36 },
  textLine: { src: "/images/icon-text-line-72.webp", width: 36, height: 36 },
  call: { src: "/images/icon-call-72.webp", width: 36, height: 36 },
} as const satisfies Record<string, Icon>;

/**
 * Third-party marks, official files only, never redrawn or recoloured (docs/design/website/brand
 * README.md, which records their checksums): WhatsApp's glyph is Meta's official PNG scaled to
 * twice its widest display size (its SVG keeps its colour in an internal `<style>`, which a browser
 * applying the static files' CSP would drop); Muse's mark is Meta's official SVG, byte for byte.
 * Each is shown centred in the same icon box as ours and smaller than ours, beside its name, never
 * as the most prominent thing on the page. Each one blocks a production build while shown there
 * without the owner's confirmation of Meta's permission (src/config/launch.ts).
 */
export const MARKS = {
  whatsapp: { src: "/images/whatsapp-glyph-56.png", width: 28, height: 28 },
  muse: { src: "/images/muse-mark.svg", width: 28, height: 28 },
} as const satisfies Record<string, Icon>;
