"use client";

import { Text } from "@astryxdesign/core/Text";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";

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
  const solve = useRef<(() => Promise<string>) | undefined>(undefined);
  const token = (): Promise<string> => {
    if (box.current === null) return Promise.reject(new Error("no widget"));
    solve.current ??= createTurnstile({
      ...{ siteKey: SITE_KEY, container: box.current, locale: lang, onAsk: setAsked },
    });
    return solve.current();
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

  // On a phone the keyboard may cover the box: it is put away, and the box brought into view.
  useEffect(() => {
    if (!asked) return;
    const field = document.activeElement;
    if (field instanceof HTMLInputElement) field.blur();
    area.current?.scrollIntoView({ block: "center" });
  }, [asked]);

  return (
    <div ref={area} className="vp-check" data-asked={asked || undefined}>
      <Text as="p" role="status" className="vp-check__line">
        {asked ? line : null}
      </Text>
      <div ref={box} className="vp-turnstile" />
    </div>
  );
}
