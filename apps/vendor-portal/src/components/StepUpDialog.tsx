"use client";

import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { Text } from "@astryxdesign/core/Text";
import { type ReactNode, type SyntheticEvent, useCallback, useId, useRef, useState } from "react";

import { post } from "../lib/client";
import { type Lang, MESSAGES } from "../lib/i18n";
import { type CodeAnswer, pausedText, stepUp } from "../lib/step-up";
import { CodeBoxes } from "./CodeBoxes";

export type StepUpAnswer = "done" | "cancelled";

/**
 * "Confirm it's you" (D-249): a fresh code from a person who is signed in already, for a step that
 * needs one from the last 10 minutes. A page renders `dialog` and waits for `ask()`: "done" once
 * the code is accepted, "cancelled" when the person leaves it. Asked again while it is open, it is
 * the same question. When the session turns out to be over, the page goes to sign-in instead of an
 * answer.
 */
export function useStepUp(lang: Lang): {
  ask: () => Promise<StepUpAnswer>;
  dialog: ReactNode;
} {
  const [isOpen, setOpen] = useState(false);
  /** Each opening is a new dialog; a closed one stays, so the focus goes back to where it was. */
  const [opening, setOpening] = useState(0);
  const asked = useRef<
    { answer: Promise<StepUpAnswer>; give: (answer: StepUpAnswer) => void } | undefined
  >(undefined);
  const ask = useCallback((): Promise<StepUpAnswer> => {
    if (asked.current === undefined) {
      let give: (answer: StepUpAnswer) => void = () => undefined;
      const answer = new Promise<StepUpAnswer>((resolve) => {
        give = resolve;
      });
      asked.current = { answer, give };
      setOpening((n) => n + 1);
      setOpen(true);
    }
    return asked.current.answer;
  }, []);
  const close = useCallback((answer: StepUpAnswer): void => {
    setOpen(false);
    asked.current?.give(answer);
    asked.current = undefined;
  }, []);
  return {
    ask,
    dialog:
      opening === 0 ? null : (
        <StepUpDialog key={opening} isOpen={isOpen} lang={lang} onClose={close} />
      ),
  };
}

const PROBLEMS = {
  wrong: "errCode",
  limited: "errRateLimited",
  busy: "stepUpBusy",
  failed: "stepUpFailed",
} as const satisfies Partial<Record<Extract<CodeAnswer, string>, string>>;

/** Sign-in's six boxes (`CodeForm`) in the dialog Orders uses: sent at six digits, or by the button. */
function StepUpDialog({
  isOpen,
  lang,
  onClose,
}: {
  isOpen: boolean;
  lang: Lang;
  onClose: (answer: StepUpAnswer) => void;
}): ReactNode {
  const t = MESSAGES[lang];
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const code = useRef("");
  const sending = useRef(false);
  const formId = useId();
  const bodyId = useId();

  const submit = async (): Promise<void> => {
    if (sending.current) return;
    if (!/^\d{6}$/.test(code.current)) {
      setError(t.errCodeFormat);
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(undefined);
    const answer = await stepUp(code.current);
    if (answer === "done") {
      onClose("done");
      return;
    }
    if (answer === "ended") {
      // Its cookies go too, or this browser would be sent back in by the look of them.
      await post("/auth/sign-out");
      window.location.assign(`/${lang}/sign-in?r=ended`);
      return;
    }
    sending.current = false;
    setBusy(false);
    setError(
      typeof answer === "string"
        ? t[PROBLEMS[answer]]
        : pausedText(lang, answer.pausedS, Date.now()),
    );
    code.current = "";
    setResetKey((k) => k + 1);
  };

  /** Not while a code is on its way: it may be accepted, and the page would not know. */
  const leave = (): void => {
    if (!sending.current) onClose("cancelled");
  };

  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={leave}
      purpose="form"
      width={440}
      aria-label={t.stepUpTitle}
    >
      <Layout
        header={<DialogHeader title={t.stepUpTitle} onOpenChange={leave} />}
        content={
          <LayoutContent>
            <form
              id={formId}
              className="vp-dialog__body vp-step-up"
              noValidate
              onSubmit={(e: SyntheticEvent) => {
                e.preventDefault();
                void submit();
              }}
            >
              <Text as="p" id={bodyId} color="secondary">
                {t.stepUpBody}
              </Text>
              <CodeBoxes
                label={t.codeLabel}
                describedBy={bodyId}
                autoFocus={false}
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
            </form>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <div className="vp-dialog__actions">
              <Button
                className="vp-btn vp-btn--secondary"
                label={t.stepUpCancel}
                variant="secondary"
                size="lg"
                isDisabled={busy}
                onClick={leave}
              />
              <Button
                className="vp-btn"
                label={t.verifyButton}
                variant="primary"
                size="lg"
                type="submit"
                form={formId}
                isLoading={busy}
              />
            </div>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
