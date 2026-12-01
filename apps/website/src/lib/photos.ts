/**
 * The pre-sized photographs in public/images (D-066), cropped to the mockup's framing by the
 * pre-size step (apps/website/CLAUDE.md, "Images"). `width`/`height` are the intrinsic size of the
 * smallest file, so the browser reserves the right box before it loads.
 */
export interface Photo {
  src: string;
  srcSet: string;
  width: number;
  height: number;
}

function photo(name: string, widths: readonly number[], aspect: readonly [number, number]): Photo {
  const [first] = widths;
  if (first === undefined) throw new Error(`No widths for ${name}`);
  return {
    src: `/images/${name}-${String(first)}.webp`,
    srcSet: widths.map((w) => `/images/${name}-${String(w)}.webp ${String(w)}w`).join(", "),
    width: first,
    height: Math.round((first * aspect[1]) / aspect[0]),
  };
}

export const PHOTOS = {
  kitchen: photo("saturday-kitchen", [264, 528], [4, 5]),
  stove: photo("phone-by-the-stove", [240, 480], [1, 1]),
  sink: photo("under-the-sink", [248, 496], [4, 5]),
  door: photo("at-the-door", [480, 720, 960], [3, 2]),
  counter: photo("on-the-counter", [420, 840], [1, 1]),
} as const satisfies Record<string, Photo>;

export type PhotoName = keyof typeof PHOTOS;
