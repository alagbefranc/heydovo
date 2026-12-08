import type { ReactNode } from "react";

/**
 * The hand-drawn ink sketches, reused from the secure pages (the direction's L21): one per
 * sign-in, empty or failure screen, never on a working screen, and no mascot in the tool.
 */
export type SketchName = "bag" | "closed" | "key" | "padlock" | "shopfront" | "unplugged";

/** A sketch: decorative (alt="", hidden from screen readers); multiply drops its paper. */
export function Sketch({ name, className }: { name: SketchName; className: string }): ReactNode {
  return (
    <img
      className={className}
      src={`/sketches/${name}.webp`}
      alt=""
      aria-hidden="true"
      width={360}
      height={360}
      decoding="async"
      draggable={false}
    />
  );
}
