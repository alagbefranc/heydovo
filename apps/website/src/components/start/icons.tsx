import type { ReactNode } from "react";

/** Outline icons, 1.5 px stroke, 16 px, currentColor, decorative (research.md §5: one icon language). */
export function CopyIcon(): ReactNode {
  return (
    <svg
      className="icon"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="5.25" y="5.25" width="8" height="8" rx="1.5" />
      <path d="M10.75 3.25v-.5a1.5 1.5 0 0 0-1.5-1.5h-5a1.5 1.5 0 0 0-1.5 1.5v5a1.5 1.5 0 0 0 1.5 1.5h.5" />
    </svg>
  );
}
