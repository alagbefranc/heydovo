import type { ReactNode } from "react";

import type { Drawing as DrawingFile } from "../../lib/photos";

/**
 * A line drawing on the page (docs/design/website/images-v2.md §2): transparent, no card or shadow,
 * always below the first screen, so lazy. Decorative: the text beside each says what it shows, so
 * the alt text is empty and it is hidden from assistive technology (research.md §8.6).
 */
export function Drawing({
  drawing,
  className,
}: {
  drawing: DrawingFile;
  className: string;
}): ReactNode {
  return (
    <img
      className={`drawing ${className}`}
      src={drawing.src}
      width={drawing.width}
      height={drawing.height}
      alt=""
      aria-hidden="true"
      loading="lazy"
      decoding="async"
    />
  );
}
