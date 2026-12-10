"use client";

import { Button } from "@astryxdesign/core/Button";
import { Link } from "@astryxdesign/core/Link";
import { Heading, Text } from "@astryxdesign/core/Text";
import { type ReactNode, type SyntheticEvent, useRef, useState } from "react";

import { post } from "../lib/client";
import { markWelcome } from "../lib/welcome";
import { type Lang, MESSAGES, SUPPORT_EMAIL, errorText } from "../lib/i18n";
import { CodeBoxes } from "./CodeBoxes";

/** Codes that end the attempt: the password step must be done again. */
const RESTART = new Set(["SESSION_INVALID", "TWO_FACTOR_REQUIRED"]);

/**
 * Step (c): the 6-digit code from the person's authenticator app (TOTP), as six boxes
 * (`CodeBoxes`). Sent as soon as six digits are in (the button stays for anyone who prefers it).
 * Only an AAL2 answer opens the portal; the Worker refuses anything else.
 */
export function CodeForm({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const code = useRef("");
  const sending = useRef(false);

  const submit = async (): Promise<void> => {
    if (sending.current) return;
    if (!/^\d{6}$/.test(code.current)) {
      setError(t.errCodeFormat);
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(undefined);
    const answer = await post("/auth/verify", { code: code.current });
    if (answer.ok) {
      markWelcome(window.sessionStorage);
      window.location.assign(`/${lang}`);
      return;
    }
    if (RESTART.has(answer.code) || answer.code === "TOO_MANY_CODES") {
      window.location.assign(
        `/${lang}/sign-in?r=${answer.code === "TOO_MANY_CODES" ? "codes" : "ended"}`,
      );
      return;
    }
    sending.current = false;
    setBusy(false);
    setError(errorText(lang, answer.code));
    code.current = "";
    setResetKey((k) => k + 1);
  };

  const otherAccount = async (): Promise<void> => {
    await post("/auth/sign-out");
    window.location.assign(`/${lang}/sign-in`);
  };

  return (
    <form
      className="vp-form"
      noValidate
      onSubmit={(e: SyntheticEvent) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Heading level={1} id="vp-title" className="vp-title">
        {t.codeTitle}
      </Heading>
      <CodeBoxes
        label={t.codeLabel}
        hint={t.codeHint}
        error={error}
        busy={busy}
        resetKey={resetKey}
        onChange={(next) => {
          code.current = next;
          if (next.length > 0 && error !== undefined) setError(undefined);
        }}
        onComplete={() => {
          void submit();
        }}
      />
      <Button
        className="vp-main-action"
        label={t.verifyButton}
        variant="primary"
        size="lg"
        type="submit"
        isLoading={busy}
      />
      <Button
        label={t.otherAccount}
        variant="ghost"
        size="lg"
        className="vp-full"
        type="button"
        isDisabled={busy}
        onClick={() => {
          void otherAccount();
        }}
      />
      <Text as="p" color="secondary" className="vp-help">
        {t.lostDevice}{" "}
        <Link href={`mailto:${SUPPORT_EMAIL}`} label={SUPPORT_EMAIL}>
          {SUPPORT_EMAIL}
        </Link>
      </Text>
    </form>
  );
}
