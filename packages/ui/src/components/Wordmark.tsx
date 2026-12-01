import type { ReactNode } from "react";

/**
 * The Hey Dovo mark: three stacked pills, recoloured for a light background (the mockup's
 * stand-in; no light-background logo file exists yet, D-065 "Open").
 */
export function BrandMark({ className }: { className?: string }): ReactNode {
  return (
    <svg
      className={className}
      viewBox="0 0 100 100"
      width="100"
      height="100"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="0" y="0" width="78" height="27" rx="13.5" className="hd-mark__a" />
      <rect x="22" y="36.5" width="78" height="27" rx="13.5" className="hd-mark__b" />
      <rect x="0" y="73" width="50" height="27" rx="13.5" className="hd-mark__c" />
    </svg>
  );
}

/** The mark inside a dark circle: Dovo's avatar in the conversation header. */
export function DovoAvatar(): ReactNode {
  return (
    <svg
      className="hd-avatar"
      viewBox="0 0 100 100"
      width="32"
      height="32"
      aria-hidden="true"
      focusable="false"
    >
      <rect width="100" height="100" rx="50" className="hd-avatar__bg" />
      <g transform="translate(23 24) scale(.54)">
        <rect width="78" height="27" rx="13.5" className="hd-avatar__a" />
        <rect x="22" y="36.5" width="78" height="27" rx="13.5" className="hd-avatar__b" />
        <rect y="73" width="50" height="27" rx="13.5" className="hd-avatar__c" />
      </g>
    </svg>
  );
}

/**
 * The wordmark: the mark plus "hey dovo" set in Funnel Display. The text is real text, so a link
 * around it is named by what it shows (WCAG 2.5.3).
 */
export function Wordmark({ className }: { className?: string }): ReactNode {
  return (
    <span className={className === undefined ? "hd-wordmark" : `hd-wordmark ${className}`}>
      <BrandMark className="hd-wordmark__mark" />
      <span className="hd-wordmark__text">hey dovo</span>
    </span>
  );
}
