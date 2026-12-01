import type { ReactNode } from "react";

export interface PhotoTileProps {
  /** The default file (the smallest width the layout needs). */
  src: string;
  /** Pre-sized files, e.g. "/images/a-264.webp 264w, /images/a-528.webp 528w". */
  srcSet?: string;
  sizes?: string;
  /** Intrinsic size: always set, so the browser reserves the box and nothing shifts (CLS). */
  width: number;
  height: number;
  /** One sentence on what is in the picture (research.md §8.6). Required: no decorative photos. */
  alt: string;
  /** The first screen's main image: loaded eagerly at high priority. Every other tile is lazy. */
  priority?: boolean;
  className?: string;
}

/**
 * A photograph in a 12 px frame with a 1 px hairline (research.md §4.0). Plain `<img>`: the files
 * are pre-sized WebP served as static assets (D-066), and next/image would add an inline style
 * attribute the CSP refuses.
 */
export function PhotoTile({
  src,
  srcSet,
  sizes,
  width,
  height,
  alt,
  priority = false,
  className,
}: PhotoTileProps): ReactNode {
  if (alt.trim() === "") {
    throw new Error(`PhotoTile ${src} needs alt text (research.md §8.6)`);
  }
  return (
    <img
      className={className === undefined ? "hd-photo" : `hd-photo ${className}`}
      src={src}
      srcSet={srcSet}
      sizes={sizes}
      width={width}
      height={height}
      alt={alt}
      loading={priority ? "eager" : "lazy"}
      fetchPriority={priority ? "high" : undefined}
      decoding="async"
    />
  );
}
