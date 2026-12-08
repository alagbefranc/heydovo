import type { ReactNode } from "react";

import { type ObjectName, objectSrc } from "../lib/photos";

/**
 * An illustration in a fixed box: the class sets the aspect ratio and the image carries its own width and
 * height, so nothing shifts while it loads (the soft fill shows until it does).
 */
export function PhotoSlot({
  src,
  alt,
  className,
  width,
  height,
  lazy = false,
}: {
  src: string;
  alt: string;
  className: string;
  width: number;
  height: number;
  /** Fetch only once it is shown (the wizard's portrait, hidden on the phone: no 4G spent on it). */
  lazy?: boolean;
}): ReactNode {
  return (
    <img
      className={`vp-photo ${className}`}
      loading={lazy ? "lazy" : "eager"}
      src={src}
      alt={alt}
      width={width}
      height={height}
      decoding="async"
      draggable={false}
    />
  );
}

/** A flat object on a large empty, failure or success surface: decorative, 112 px. */
export function StudioObject({ name }: { name: ObjectName }): ReactNode {
  return (
    <img
      className="vp-object"
      src={objectSrc(name)}
      alt=""
      width={112}
      height={112}
      decoding="async"
      draggable={false}
    />
  );
}
