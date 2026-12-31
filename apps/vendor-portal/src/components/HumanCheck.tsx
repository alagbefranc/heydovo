"use client";

import { Text } from "@astryxdesign/core/Text";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { Lang } from "../lib/i18n";
import { createTurnstile } from "../lib/turnstile";

/**
 * Inlined at build time (docs/ENV.md: a public value). Empty means no check can be made, so a
 * staging or production build without it is refused (next.config.ts, src/config/site-key.ts).
 */
const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? "";

/**
 * Turnstile for one form: `token` runs one check, and `asked` is true while Cloudflare waits for
 * the person to tick its box. The form then shows no spinner and starts nothing (its button is
 * disabled): it is waiting for them, not working (D-260).
 */
export function useHumanCheck(lang: Lang): {
  asked: boolean;
  box: RefObject<HTMLDivElement | null>;
  token: () => Promise<string>;
} {
  const [asked, setAsked] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const check = useRef<{ solve: () => Promise<string>; left: AbortController } | undefined>(
    undefined,
  );
  // Gone from the page, the form waits for nobody: no box, timer or listener stays behind.
  useEffect(
    () => () => {
      check.current?.left.abort();
      check.current = undefined;
    },
    [],
  );
  const token = (): Promise<string> => {
    if (box.current === null) return Promise.reject(new Error("no widget"));
    if (check.current === undefined) {
      const left = new AbortController();
      const solve = createTurnstile({
        ...{ siteKey: SITE_KEY, container: box.current, locale: lang, onAsk: setAsked },
        signal: left.signal,
      });
      check.current = { solve, left };
    }
    return check.current.solve();
  };
  return { asked, box, token };
}

/**
 * Cloudflare's box, and right above it the line that says to tick it: a status, so a screen reader
 * says it once. It goes under the form's button, so nothing moves under a finger, and is kept
 * across the form's steps. Nobody Cloudflare lets through ever sees it.
 */
export function HumanCheck({
  asked,
  box,
  line,
}: {
  asked: boolean;
  box: RefObject<HTMLDivElement | null>;
  line: string;
}): ReactNode {
  const area = useRef<HTMLDivElement>(null);
  const pressed = useRef<Element | null>(null);

  // The focus goes to the box as the line is drawn, not a moment later: the next Tab lands in it,
  // however quick, and on a phone the keyboard, which may cover it, is put away. A box out of view
  // is brought into it; one in view moves nothing.
  useLayoutEffect(() => {
    const here = area.current;
    if (!asked || here === null) return;
    const before = document.activeElement;
    pressed.current = before;
    if (before instanceof HTMLInputElement) before.blur();
    here.focus({ preventScroll: true });
    const { top, bottom } = here.getBoundingClientRect();
    const seen = window.visualViewport;
    const from = seen?.offsetTop ?? 0;
    if (top < from || bottom > from + (seen?.height ?? window.innerHeight))
      here.scrollIntoView({ block: "center" });
  }, [asked]);

  useEffect(() => {
    const here = area.current;
    if (!asked || here === null) return;
    return () => {
      // Over: back to the button that was pressed (enabled again by now), unless the person has
      // gone elsewhere. Not to a field, which would bring the keyboard up again.
      const [before, now] = [pressed.current, document.activeElement];
      if (before instanceof HTMLButtonElement && (now === document.body || here.contains(now)))
        before.focus({ preventScroll: true });
    };
  }, [asked]);

  return (
    <div ref={area} tabIndex={-1} className="vp-check" data-asked={asked || undefined}>
      <Text as="p" role="status" className="vp-check__line">
        {asked ? line : null}
      </Text>
      <div ref={box} className="vp-turnstile" />
    </div>
  );
}
