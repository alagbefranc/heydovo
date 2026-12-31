"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Text } from "@astryxdesign/core/Text";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { post, signOut } from "../lib/client";
import { CHECKING, type Desk, StaffDesk } from "../lib/desk";
import { type Refusal, checkRefusal } from "../lib/refusals";
import { WORDS } from "../lib/words";
import { AuthLayout } from "./AuthLayout";
import { Notice } from "./Notice";
import { Shell } from "./Shell";

/** How often the 30 minutes are looked at. Nothing is asked of the Worker for it. */
const TICK_MS = 5_000;
/** What counts as someone using the page. Moving the mouse past it does not. */
const ACTS = ["pointerdown", "keydown", "wheel", "touchmove"] as const;
/** Between this browser's tabs (`News`, src/lib/desk.ts). */
const CHANNEL = "ap-session";

/**
 * Every signed-in page's frame: nothing of the page is drawn until the gateway has let the person
 * in (the two locks, D-080), and nothing stays once their 30 minutes are over. What to show and
 * when to ask is `StaffDesk`'s (src/lib/desk.ts); this ties it to the browser.
 */
export function StaffPortal({ children }: { children: ReactNode }): ReactNode {
  const [shown, setShown] = useState<Desk>(CHECKING);
  const desk = useRef<StaffDesk | undefined>(undefined);

  useEffect(() => {
    const channel = new BroadcastChannel(CHANNEL);
    const mine = new StaffDesk({
      ask: () => post("/auth/session"),
      signOut,
      now: Date.now,
      go: (path) => {
        window.location.replace(path);
      },
      tell: (news) => {
        channel.postMessage(news);
      },
      changed: setShown,
    });
    desk.current = mine;
    const tick = (): void => void mine.tick();
    const acted = (): void => void mine.acted();
    const online = (): void => void mine.online();
    // A page the browser kept while the person was elsewhere may show a session long over.
    const again = (e: PageTransitionEvent): void => {
      if (e.persisted) window.location.reload();
    };
    channel.addEventListener("message", (e: MessageEvent<unknown>) => {
      mine.heard(e.data);
    });
    for (const act of ACTS) window.addEventListener(act, acted, { capture: true, passive: true });
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("online", online);
    window.addEventListener("pageshow", again);
    const timer = setInterval(tick, TICK_MS);
    void mine.open();
    return () => {
      clearInterval(timer);
      for (const act of ACTS) window.removeEventListener(act, acted, { capture: true });
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("online", online);
      window.removeEventListener("pageshow", again);
      channel.close();
    };
  }, []);

  const leave = (): void => void desk.current?.leave();
  const isLeaving = shown.signingOut === "busy";
  const tryAgain = (
    <Button
      className="ap-btn ap-btn--secondary"
      variant="secondary"
      size="lg"
      label={WORDS.tryAgain}
      onClick={leave}
    />
  );

  if (shown.view === "away") {
    const hasFailed = shown.signingOut === "failed";
    return (
      <AuthLayout>
        <Notice
          object="clock"
          title={WORDS.awayTitle}
          body={hasFailed ? WORDS.awayFailed : WORDS.awayBusy}
          actions={hasFailed ? tryAgain : undefined}
        />
      </AuthLayout>
    );
  }

  const refusal = shown.refusal === undefined ? undefined : checkRefusal(shown.refusal.code);
  return (
    <Shell email={shown.email} isLeaving={isLeaving} onLeave={leave}>
      <div className="ap-page">
        {shown.signingOut === "failed" ? (
          <Banner
            className="ap-note"
            role="alert"
            status="error"
            title={WORDS.notSignedOut}
            description={WORDS.notSignedOutBody}
            endContent={tryAgain}
          />
        ) : null}
        {shown.view === "in" ? children : null}
        {shown.view === "checking" ? (
          <Text as="p" color="secondary" role="status" className="ap-checking">
            {WORDS.checking}
          </Text>
        ) : null}
        {refusal === undefined ? null : (
          <Notice
            object="keys"
            title={refusal.title}
            body={refusal.body}
            reference={shown.refusal?.requestId}
            actions={
              <Way
                way={refusal.way}
                isLeaving={isLeaving}
                onLeave={leave}
                onAgain={() => void desk.current?.open()}
              />
            }
          />
        )}
      </div>
      {shown.soon === "no" || shown.view !== "in" ? null : (
        <div className="ap-toast">
          <Banner
            className="ap-note"
            role="alert"
            status="warning"
            title={WORDS.soon}
            description={shown.soon === "failed" ? WORDS.soonFailed : WORDS.soonBody}
            endContent={
              <Button
                className="ap-btn ap-btn--secondary"
                variant="secondary"
                size="lg"
                label={WORDS.stay}
                onClick={() => void desk.current?.stay()}
              />
            }
          />
        </div>
      )}
    </Shell>
  );
}

/** The one thing that can help with this refusal. Signing out is in the menu for all of them. */
function Way({
  way,
  isLeaving,
  onAgain,
  onLeave,
}: {
  way: Refusal["way"];
  isLeaving: boolean;
  onAgain: () => void;
  onLeave: () => void;
}): ReactNode {
  const [label, onClick] = (
    {
      again: [WORDS.tryAgain, onAgain],
      reload: [
        WORDS.reload,
        () => {
          window.location.reload();
        },
      ],
      out: [WORDS.signOut, onLeave],
    } as const
  )[way];
  return (
    <Button
      className="ap-btn ap-btn--secondary"
      variant="secondary"
      size="lg"
      label={label}
      isDisabled={isLeaving}
      onClick={onClick}
    />
  );
}
