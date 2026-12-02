import type { ReactNode } from "react";

/**
 * A Button's visible content: the channel's icon in its square box, then the label. The Button's own
 * `icon` slot is sized for a 16 px glyph; this keeps the layout in our classes (no `:has()`), and
 * the Button still takes `label` as the link's accessible name.
 */
export function IconLabel({
  icon,
  label,
  small = false,
}: {
  icon: ReactNode;
  label: string;
  small?: boolean;
}): ReactNode {
  return (
    <span className={small ? "start-icon-label start-icon-label--small" : "start-icon-label"}>
      <span className="start-icon-box">{icon}</span>
      <span className="start-icon-label__text">{label}</span>
    </span>
  );
}
