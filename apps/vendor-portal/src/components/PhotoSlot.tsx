import type { ReactNode } from "react";

import { type Lang, MESSAGES } from "../lib/i18n";
import { type ObjectName, PEOPLE_WIDTH, type PeoplePhoto, objectSrc } from "../lib/photos";

/**
 * Get started's card picture in a fixed box: the class sets the aspect ratio and the image carries its own width and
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
  /** Fetch only once it is shown. */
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

/** A photographed object on a large empty or failure surface: decorative, 112 px. */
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

/**
 * People laughing over painted colour (D-207), with ink ticks and a handwritten label. The label
 * is part of the picture, so screen readers hear only what the picture shows. Where it sits, its
 * tilt and its colour are classes (portal.css): the CSP allows no style attribute.
 */
export function People({
  lang,
  photo,
  className = "",
  label,
  lazy = false,
}: {
  lang: Lang;
  photo: PeoplePhoto;
  className?: string;
  /** Another label than the photo's own (a success screen's). */
  label?: string;
  /** Fetch only once it is shown (hidden on the phone: no 4G spent on it). */
  lazy?: boolean;
}): ReactNode {
  const t = MESSAGES[lang];
  return (
    <div className={`vp-people vp-people--${photo.tint} vp-people--${photo.side} ${className}`}>
      <img
        className="vp-people__img"
        loading={lazy ? "lazy" : "eager"}
        srcSet={`${photo.small} 680w, ${photo.src} ${String(PEOPLE_WIDTH)}w`}
        sizes="(min-width: 768px) 540px, 334px"
        src={photo.src}
        alt={t[photo.alt]}
        width={PEOPLE_WIDTH}
        height={photo.height}
        decoding="async"
        draggable={false}
      />
      <svg className="vp-people__ticks" viewBox="0 0 60 44" aria-hidden="true">
        <path
          d={
            photo.side === "left"
              ? "M4 30L26 40M22 6L40 28M46 0L54 20"
              : "M6 40C10 24 22 14 36 10M24 44C28 34 38 26 54 22"
          }
        />
      </svg>
      <span className="vp-people__label" aria-hidden="true">
        {label ?? t[photo.label]}
      </span>
    </div>
  );
}
