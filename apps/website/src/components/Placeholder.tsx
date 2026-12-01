import type { ReactNode } from "react";

import { DOVO_PHONE } from "../config/site";

/**
 * A config value that is still a placeholder (src/config/site.ts), shown with a visible marker so
 * nobody takes it for a real fact. `label` is the marker's word in the page's language.
 */
export function Placeholder({
  kind,
  label,
  children,
}: {
  kind: string;
  label: string;
  children?: ReactNode;
}): ReactNode {
  return (
    <span className="placeholder" data-placeholder={kind}>
      {children === undefined ? null : <span className="placeholder__value">{children}</span>}
      <span className="placeholder__tag">{label}</span>
    </span>
  );
}

/** Dovo's number from config: never broken across lines, marked while it is a placeholder. */
export function PhoneNumber({ placeholderLabel }: { placeholderLabel: string }): ReactNode {
  const display = DOVO_PHONE.display.replace(" ", " ");
  if (!DOVO_PHONE.isPlaceholder) return <span className="nowrap">{display}</span>;
  return (
    <Placeholder kind="phone" label={placeholderLabel}>
      {display}
    </Placeholder>
  );
}
