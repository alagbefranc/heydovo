import type { ReactNode } from "react";

/** Inline 1.5 px stroke icons (research.md §5: one outline language; no icon dependency). Decorative. */

export function ArrowDown(): ReactNode {
  return (
    <svg
      className="icon"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M8 2.5v10.5M3.5 8.5 8 13l4.5-4.5" />
    </svg>
  );
}

export function ArrowUpRight(): ReactNode {
  return (
    <svg
      className="icon"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4 10 10 4M5 4h5v5" />
    </svg>
  );
}

export function Plus(): ReactNode {
  return (
    <svg
      className="icon faq__plus"
      width="20"
      height="20"
      viewBox="0 0 20 20"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M10 3.5v13M3.5 10h13" />
    </svg>
  );
}
