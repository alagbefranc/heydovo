"use client";

import { Button } from "@astryxdesign/core/Button";
import { type ReactNode, useState } from "react";

export interface StartButton {
  id: "messages" | "whatsapp";
  label: string;
  href: string;
}

/**
 * The two ways in on a phone (research.md §5.2): the first is the lime main action, the second the
 * outline pill. Both are plain links that work without script; the only state is the status line,
 * which after a tap adds "Didn't open? Tap again, or text the number below yourself." so a link the
 * phone cannot open never leaves a blank screen.
 */
export function StartButtons({
  buttons,
  ready,
  retry,
}: {
  buttons: readonly [StartButton, StartButton];
  ready: string;
  retry: string;
}): ReactNode {
  const [tried, setTried] = useState(false);
  const [main, other] = buttons;
  return (
    <>
      <div className="start__buttons">
        <Button
          label={main.label}
          href={main.href}
          variant="primary"
          size="lg"
          className="start__button"
          data-start={main.id}
          onClick={() => {
            setTried(true);
          }}
        />
        <Button
          label={other.label}
          href={other.href}
          variant="ghost"
          size="lg"
          className="start__button pill-outline"
          data-start={other.id}
          onClick={() => {
            setTried(true);
          }}
        />
      </div>
      <p className="start__status" role="status">
        {tried ? retry : ready}
      </p>
    </>
  );
}
