"use client";

import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { type ReactNode, useEffect, useState } from "react";

/**
 * The segmented progress line drawn by Astryx's ProgressBar: one segment per step (Get started) or
 * per part of the setup (D-207, `done` then a fraction of 3), cut out of the bar by a CSS mask (`.vp-progress--of-N`, portal.css), the done
 * ones in ink. ProgressBar writes its fill as an inline style, which the CSP (`style-src 'self'`)
 * blocks in server HTML, so it renders once mounted, as the Skeletons do; until then an empty
 * track of the same height holds its place.
 */
export function Progress({
  done,
  total,
  label,
  valueText,
  className = "",
}: {
  done: number;
  total: number;
  label: string;
  /** What a screen reader says for the value, when a percentage would not match the name. */
  valueText?: string;
  className?: string;
}): ReactNode {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  const classes = `vp-progress vp-progress--of-${String(total)} ${className}`.trim();
  return mounted ? (
    <ProgressBar
      className={classes}
      value={done}
      max={total}
      label={label}
      isLabelHidden
      {...(valueText === undefined ? {} : { formatValueLabel: () => valueText })}
    />
  ) : (
    <div className={`${classes} vp-progress--waiting`} aria-hidden="true" />
  );
}
