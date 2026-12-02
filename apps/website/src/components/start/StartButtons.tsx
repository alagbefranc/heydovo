"use client";

import { Button } from "@astryxdesign/core/Button";
import { type ReactNode, useState } from "react";

import { IconLabel } from "./IconLabel";

export interface StartButton {
  id: "messages" | "whatsapp";
  label: string;
  href: string;
  /** The channel's icon (src/components/ChannelIcon.tsx), decorative, before the label. */
  icon: ReactNode;
}

/**
 * The ways in on a phone (research.md §5.2): the first is the lime main action, the other the
 * outline pill, each led by its channel's icon (D-071). Both are plain links that work without
 * script; the only state is the status line, which after a tap adds "Didn't open? Tap again, or
 * text the number below yourself." so a link the phone cannot open never leaves a blank screen.
 * Production renders only the channels that work (src/config/launch.ts `channelsFor`), so there
 * may be one.
 */
export function StartButtons({
  buttons,
  ready,
  retry,
}: {
  buttons: readonly StartButton[];
  ready: string;
  retry: string;
}): ReactNode {
  const [tried, setTried] = useState(false);
  return (
    <>
      <div className="start__buttons">
        {buttons.map((button, index) => (
          <Button
            key={button.id}
            label={button.label}
            href={button.href}
            variant={index === 0 ? "primary" : "ghost"}
            size="lg"
            className={index === 0 ? "start__button" : "start__button pill-outline"}
            data-start={button.id}
            onClick={() => {
              setTried(true);
            }}
          >
            <IconLabel icon={button.icon} label={button.label} />
          </Button>
        ))}
      </div>
      <p className="start__status" role="status">
        {tried ? retry : ready}
      </p>
    </>
  );
}
