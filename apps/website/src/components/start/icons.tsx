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

export function PhoneIcon(): ReactNode {
  return (
    <svg
      className="icon"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M5.2 1.75 6.6 4.9 5 6.3a8.4 8.4 0 0 0 4.7 4.7l1.4-1.6 3.15 1.4-.5 2.6c-.1.4-.45.7-.85.7A11.6 11.6 0 0 1 1.5 2.6c0-.4.3-.75.7-.85l3-.5Z" />
    </svg>
  );
}
