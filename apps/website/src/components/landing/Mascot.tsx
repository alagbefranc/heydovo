import type { ReactNode } from "react";

import type { MascotImage } from "../../lib/photos";

/**
 * Dovo the dove (D-155), a felt-plush figure on a transparent background, straight on the page with
 * no frame. Decorative: the text beside each says what it shows, so the alt text is empty and it is
 * hidden from assistive technology (research.md §8.6). Below the first screen it loads lazily; the
 * hero's (`firstScreen`) loads at once but at low priority, so it never delays the headline.
 */
export function Mascot({
  image,
  className,
  firstScreen = false,
}: {
  image: MascotImage;
  className: string;
  firstScreen?: boolean;
}): ReactNode {
  return (
    <img
      className={`mascot ${className}`}
      src={image.src}
      width={image.width}
      height={image.height}
      alt=""
      aria-hidden="true"
      decoding="async"
      {...(firstScreen ? { fetchPriority: "low" as const } : { loading: "lazy" as const })}
    />
  );
}
