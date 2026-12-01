import type { ReactNode } from "react";

export interface TwoToneHeadingProps {
  level: 1 | 2 | 3;
  /** The first phrase, in ink. */
  lead: ReactNode;
  /** The second phrase, in grey on its own line. Omit for a one-colour heading. */
  echo?: ReactNode;
  /**
   * The second phrase's colour. `echo` (#898989, or #9D9D9D under a dark Theme; AA large text, so
   * 24 px and up only), or `muted` (#4C4C4C) on the tinted panel, where #898989 drops to 3.0:1.
   */
  echoTone?: "echo" | "muted";
  id?: string;
  className?: string;
}

/**
 * A heading whose second phrase is grey and starts its own line (mockup; visual-QA item 7: never
 * a colour change mid-line). Screen readers hear one sentence: a space separates the phrases.
 */
export function TwoToneHeading({
  level,
  lead,
  echo,
  echoTone = "echo",
  id,
  className,
}: TwoToneHeadingProps): ReactNode {
  const Tag = `h${String(level)}` as "h1" | "h2" | "h3";
  const classes = className === undefined ? "hd-two-tone" : `hd-two-tone ${className}`;
  return (
    <Tag id={id} className={classes}>
      {lead}
      {echo === undefined ? null : (
        <>
          {" "}
          <span className={`hd-two-tone__echo hd-two-tone__echo--${echoTone}`}>{echo}</span>
        </>
      )}
    </Tag>
  );
}
