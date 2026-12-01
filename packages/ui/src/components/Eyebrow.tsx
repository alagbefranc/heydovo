import type { ReactNode } from "react";

export interface EyebrowProps {
  children: ReactNode;
  /** Centre it (the hero). */
  align?: "start" | "center";
  className?: string;
}

/**
 * The section label: uppercase Funnel Sans 500 with the 6 px wayfinding dot (research.md §4.0;
 * critique.md item 14). A `<p>`, never a heading, so the outline stays clean (§8.3). Inside a
 * dark Theme its text turns light through the tokens; the dot keeps the wayfinding blue.
 */
export function Eyebrow({ children, align = "start", className }: EyebrowProps): ReactNode {
  const classes = ["hd-eyebrow"];
  if (align === "center") classes.push("hd-eyebrow--center");
  if (className !== undefined) classes.push(className);
  return (
    <p className={classes.join(" ")}>
      <span className="hd-eyebrow__dot" aria-hidden="true" />
      {children}
    </p>
  );
}
