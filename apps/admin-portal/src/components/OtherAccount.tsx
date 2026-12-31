"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { type ReactNode, useState } from "react";

import { signOut } from "../lib/client";
import { WORDS } from "../lib/words";
import { toSignIn } from "./useCodeStep";

/**
 * Leaves a sign-in half-way. The page goes back to the email only when the Worker has dropped the
 * step; when that did not get through it says so, and the button is there to press again.
 */
export function OtherAccount({ isDisabled }: { isDisabled: boolean }): ReactNode {
  const [state, setState] = useState<"no" | "busy" | "failed">("no");
  const leave = async (): Promise<void> => {
    setState("busy");
    if ((await signOut("cancel")).ended) toSignIn();
    else setState("failed");
  };
  return (
    <>
      <Button
        className="ap-full"
        label={WORDS.otherAccount}
        variant="ghost"
        size="lg"
        type="button"
        isLoading={state === "busy"}
        isDisabled={isDisabled}
        onClick={() => {
          void leave();
        }}
      />
      {state === "failed" ? (
        <Banner className="ap-notice" role="alert" status="error" title={WORDS.notCancelled} />
      ) : null}
    </>
  );
}
