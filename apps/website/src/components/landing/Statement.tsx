import type { ReactNode } from "react";

import type { LandingCopy } from "../../content/types";
import { MASCOT } from "../../lib/photos";
import { Mascot } from "./Mascot";

/** Splits off a phrase's last word, so a picture after it can stay on the same line. */
function lastWord(phrase: string): [string, string] {
  const at = phrase.lastIndexOf(" ") + 1;
  return [phrase.slice(0, at), phrase.slice(at)];
}

/** Splits off the punctuation a phrase starts with, so it stays with the picture before it. */
function leadingPunctuation(phrase: string): [string, string] {
  const marks = /^[^\s\p{L}\p{N}]*/u.exec(phrase)?.[0] ?? "";
  return [marks, phrase.slice(marks.length)];
}

/**
 * One sentence about what Dovo is, in large type on the cream page (D-155), with Dovo the dove
 * tucked into the line twice: in its apron after the grocers, in its hard hat after the trades.
 * The pictures are decorative and sit inside the sentence about a capital and a half tall, so they
 * read as punctuation and never replace a word; each is kept on the line of the word before it and
 * the punctuation after it, so no line starts with a comma. No
 * heading: the hero's h1 and the next section's h2 frame it.
 */
export function Statement({ copy }: { copy: LandingCopy }): ReactNode {
  const { statement } = copy;
  const [lead, leadEnd] = lastWord(statement.lead);
  const [groceriesMarks, groceriesRest] = leadingPunctuation(statement.afterGroceries);
  const [groceries, groceriesEnd] = lastWord(groceriesRest);
  const [tradesMarks, tradesRest] = leadingPunctuation(statement.afterTrades);
  return (
    <div className="statement">
      <p className="container statement__text">
        {lead}
        <span className="nowrap">
          {leadEnd}
          <Mascot image={MASCOT.grocer} className="statement__dove" />
          {groceriesMarks}
        </span>
        {groceries}
        <span className="nowrap">
          {groceriesEnd}
          <Mascot image={MASCOT.trades} className="statement__dove" />
          {tradesMarks}
        </span>
        {tradesRest}
      </p>
    </div>
  );
}
