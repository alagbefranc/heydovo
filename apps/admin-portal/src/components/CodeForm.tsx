"use client";

import { Button } from "@astryxdesign/core/Button";
import { Heading, Text } from "@astryxdesign/core/Text";
import type { ReactNode, SyntheticEvent } from "react";

import { signInError } from "../lib/refusals";
import { WORDS } from "../lib/words";
import { CodeBoxes } from "./CodeBoxes";
import { OtherAccount } from "./OtherAccount";
import { useCodeStep } from "./useCodeStep";

/** Sign-in's last question: the 6-digit code from the person's authenticator app. */
export function CodeForm(): ReactNode {
  const { boxes, submit } = useCodeStep("/auth/verify", signInError("CODE_INVALID"));
  return (
    <form
      className="ap-form"
      noValidate
      onSubmit={(e: SyntheticEvent) => {
        e.preventDefault();
        submit();
      }}
    >
      <Heading level={1} id="ap-title" className="ap-title">
        {WORDS.codeTitle}
      </Heading>
      <CodeBoxes label={WORDS.codeLabel} hint={WORDS.codeHint} {...boxes} />
      <Button
        className="ap-main-action"
        label={WORDS.verify}
        variant="primary"
        size="lg"
        type="submit"
        isLoading={boxes.busy}
      />
      <OtherAccount isDisabled={boxes.busy} />
      <Text as="p" color="secondary" className="ap-help">
        {WORDS.lostDevice}
      </Text>
    </form>
  );
}
