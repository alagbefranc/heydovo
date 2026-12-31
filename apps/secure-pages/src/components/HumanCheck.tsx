"use client";

import { Text } from "@astryxdesign/core/Text";
import { type ReactNode, type RefObject, useEffect, useRef } from "react";

/** What to give the focus back to: the button that was pressed, or the one Enter in a field stands for. */
function pressed(before: Element | null): HTMLButtonElement | null {
  if (before instanceof HTMLButtonElement) return before;
  if (!(before instanceof HTMLInputElement)) return null;
  return before.form?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null;
}

/**
 * Cloudflare's box, and right above it the line that says to tick it (D-262, as the vendor portal's
 * D-260): a status, so a screen reader says it once. One for the whole page, under whatever it
 * shows, so nothing moves under a finger and the box is never drawn anew between two steps. Nobody
 * Cloudflare lets through ever sees it. `calls` goes up with each call that comes for a check.
 */
export function HumanCheck({
  asked,
  calls,
  box,
  line,
}: {
  asked: boolean;
  calls: number;
  box: RefObject<HTMLDivElement | null>;
  line: string;
}): ReactNode {
  const area = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement | null>(null);

  // Over: back to the button, unless the person has gone elsewhere. Not to a field, which would
  // bring the keyboard up again.
  useEffect(() => {
    const here = area.current;
    if (!asked || here === null) return;
    return () => {
      const now = document.activeElement;
      if (now === document.body || here.contains(now))
        button.current?.focus({ preventScroll: true });
      button.current = null;
    };
  }, [asked]);

  // The focus goes to the box, unless it is there already: the next Tab lands in it, and on a phone
  // the keyboard, which may cover it, is put away. A box out of view is brought into it, also when
  // another call comes to wait for it (someone went on without ticking); one in view moves nothing.
  useEffect(() => {
    const here = area.current;
    if (!asked || here === null) return;
    const before = document.activeElement;
    if (!here.contains(before)) {
      button.current = pressed(before) ?? button.current;
      if (before instanceof HTMLInputElement) before.blur();
      here.focus({ preventScroll: true });
    }
    const { top, bottom } = here.getBoundingClientRect();
    const seen = window.visualViewport;
    const from = seen?.offsetTop ?? 0;
    if (top < from || bottom > from + (seen?.height ?? window.innerHeight))
      here.scrollIntoView({ block: "center" });
  }, [asked, calls]);

  return (
    <div ref={area} tabIndex={-1} className="sp-check" data-asked={asked || undefined}>
      <Text as="p" role="status" className="sp-check__line">
        {asked ? line : null}
      </Text>
      <div ref={box} className="sp-turnstile" />
    </div>
  );
}
