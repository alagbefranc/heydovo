import type { ReactNode } from "react";

/**
 * GlossGenius's segmented progress line (D-180): one segment per Get started step, the done ones
 * in ink. A progressbar for assistive tech; the segments themselves are decorative.
 */
export function Segments({
  done,
  total = 4,
  label,
}: {
  done: number;
  total?: number;
  label: string;
}): ReactNode {
  return (
    <div
      className="vp-segs"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
    >
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={i < done ? "vp-segs__seg is-done" : "vp-segs__seg"} />
      ))}
    </div>
  );
}
