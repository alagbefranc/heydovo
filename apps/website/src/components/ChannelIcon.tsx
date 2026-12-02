import type { ReactNode } from "react";

import type { ChannelIcon as Icon } from "../config/channels";

/**
 * A channel's icon (D-071): our own drawn icon or a third-party mark, always beside the channel's
 * name, so it is decorative (`alt=""`, hidden from assistive technology). Marks are shown exactly
 * as supplied (docs/design/website/brand/README.md); the CSS keeps them smaller than our own icons.
 * Never lazy: the hero row is in the first screen. `fetchPriority="low"` keeps them behind the hero
 * photographs and stops React from preloading them ahead of those.
 */
export function ChannelIcon({ icon, className }: { icon: Icon; className: string }): ReactNode {
  if (icon.kind === "none") return null;
  return (
    <img
      className={`${className} ${className}--${icon.kind}`}
      src={icon.file.src}
      width={icon.file.width}
      height={icon.file.height}
      alt=""
      aria-hidden="true"
      decoding="async"
      fetchPriority="low"
    />
  );
}
