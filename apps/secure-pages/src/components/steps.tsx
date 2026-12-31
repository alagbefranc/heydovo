"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Text } from "@astryxdesign/core/Text";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { newIdempotencyKey } from "../lib/api";
import { otpPurposeFor, validOtp, validPin } from "../lib/flow";
import type { Messages } from "../lib/i18n";
import { asksPinAgain } from "../lib/run";
import {
  type CheckOptions,
  assertionToJson,
  passkeysSupported,
  requestOptions,
} from "../lib/webauthn";
import { useAction, usePage } from "./context";
import {
  ActionBar,
  CodeField,
  MainButton,
  Notice,
  PinField,
  QuietButton,
  Screen,
  type SketchName,
  StepForm,
} from "./ui";

/** The words for an inline error code. */
export function errorText(code: string | undefined, t: Messages): string | undefined {
  switch (code) {
    case undefined:
      return undefined;
    case "OTP_INCORRECT":
      return t.otpIncorrect;
    case "OTP_EXPIRED":
      return t.otpExpired;
    case "PIN_INCORRECT":
      return t.pinIncorrect;
    case "PIN_RESEND":
      return t.pinResend;
    case "PIN_UNCHECKED":
      return t.pinUnchecked;
    case "PIN_CHECK_SILENT":
      return t.pinCheckSilent;
    case "PIN_WEAK":
      return t.pinWeak;
    case "PIN_MISMATCH":
      return t.pinMismatch;
    case "PIN_REUSED":
      return t.pinReused;
    case "FORMAT_PIN":
      return t.pinFormat;
    case "FORMAT_CODE":
      return t.otpIncorrect;
    default:
      return t.retryBody;
  }
}

/** Text a code, then check it (D-021, AUTH.md §2). */
export function OtpStep({ onDone }: { onDone: () => void }): ReactNode {
  const { api, t, view, fail } = usePage();
  const { busy, error, setError, run } = useAction();
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const code = useRef("");
  const sendKey = useRef(newIdempotencyKey());
  // The code this link takes (`reverify` for approve and factor links); never a guessed one.
  const purpose = otpPurposeFor(view.purpose);

  const send = () => {
    if (purpose === undefined) {
      fail("retry");
      return;
    }
    void run(
      () => api.call("startOtp", { purpose, idempotencyKey: sendKey.current }),
      (data) => {
        sendKey.current = newIdempotencyKey();
        setChallengeId(data.challengeId);
      },
    );
  };

  if (challengeId === null) {
    return (
      <Screen title={t.otpTitle} lede={t.otpBody} art="ask">
        <StepForm onSubmit={send}>
          <ActionBar>
            <MainButton label={t.otpSend} busy={busy} />
          </ActionBar>
        </StepForm>
      </Screen>
    );
  }

  const verify = () => {
    if (!validOtp(code.current)) {
      setError("FORMAT_CODE");
      return;
    }
    void run(() => api.call("verifyOtp", { challengeId, code: code.current }), onDone);
  };

  return (
    <Screen title={t.otpTitle} lede={t.otpHint} art="ask">
      <StepForm onSubmit={verify}>
        <CodeField
          id="otp"
          label={t.otpLabel}
          error={errorText(error, t)}
          autoFocus
          onChange={(v) => {
            code.current = v;
          }}
        />
        <ActionBar>
          <MainButton label={t.otpVerify} busy={busy} />
          <QuietButton label={t.otpResend} onClick={send} disabled={busy} />
        </ActionBar>
      </StepForm>
    </Screen>
  );
}

/**
 * Choose a PIN, twice. The two values live only in refs and the inputs; both are cleared once the
 * call returns, whatever it answers.
 */
export function NewPinStep({
  title,
  lede,
  onSubmit,
  busy,
  serverError,
}: {
  title: string;
  lede: string;
  onSubmit: (pin: string, pinConfirm: string) => Promise<unknown>;
  busy: boolean;
  serverError: string | undefined;
}): ReactNode {
  const { t } = usePage();
  const pin = useRef("");
  const confirm = useRef("");
  const first = useRef<HTMLInputElement>(null);
  const second = useRef<HTMLInputElement>(null);
  const [localError, setLocalError] = useState<string | undefined>(undefined);
  // Asked for the PIN again (see PinStep): both fields are empty, so focus goes to the first.
  useEffect(() => {
    if (asksPinAgain(serverError)) first.current?.focus();
  }, [serverError]);

  const clear = () => {
    pin.current = "";
    confirm.current = "";
    if (first.current !== null) first.current.value = "";
    if (second.current !== null) second.current.value = "";
  };

  const submit = () => {
    if (!validPin(pin.current)) {
      setLocalError("FORMAT_PIN");
      return;
    }
    if (pin.current !== confirm.current) {
      setLocalError("PIN_MISMATCH");
      return;
    }
    setLocalError(undefined);
    const [a, b] = [pin.current, confirm.current];
    clear();
    void onSubmit(a, b).then(() => first.current?.focus());
  };

  const error = localError ?? serverError;
  // "Enter your PIN again" belongs to the first field, which takes focus; other errors stay under
  // the confirmation.
  const resend = asksPinAgain(error);
  return (
    <Screen title={title} lede={lede} art="key">
      <StepForm onSubmit={submit}>
        <PinField
          id="pin-new"
          label={t.pinLabel}
          hint={t.pinHint}
          error={resend ? errorText(error, t) : undefined}
          inputRef={first}
          autoFocus
          onChange={(v) => {
            pin.current = v;
          }}
        />
        <PinField
          id="pin-confirm"
          label={t.pinConfirmLabel}
          error={resend ? undefined : errorText(error, t)}
          inputRef={second}
          onChange={(v) => {
            confirm.current = v;
          }}
        />
        <ActionBar>
          <MainButton label={t.pinSave} busy={busy} />
        </ActionBar>
      </StepForm>
    </Screen>
  );
}

/** One PIN entry with a labelled main action (approve, unfreeze, confirm a factor change). */
export function PinStep({
  action,
  onSubmit,
  busy,
  serverError,
  children,
}: {
  action: string;
  onSubmit: (pin: string) => void;
  busy: boolean;
  serverError: string | undefined;
  children?: ReactNode;
}): ReactNode {
  const { t } = usePage();
  const pin = useRef("");
  const input = useRef<HTMLInputElement>(null);
  const [localError, setLocalError] = useState<string | undefined>(undefined);
  // Asked for the PIN again (a lost answer, a failed "are you a person?" check, a spent pass, the
  // wait after the rate limit): the field is empty, so focus goes to it. After the "slow down"
  // screen nothing else would hold focus.
  // NewPinStep does the same.
  useEffect(() => {
    if (asksPinAgain(serverError)) input.current?.focus();
  }, [serverError]);
  const submit = () => {
    if (!validPin(pin.current)) {
      setLocalError("FORMAT_PIN");
      return;
    }
    setLocalError(undefined);
    const value = pin.current;
    pin.current = "";
    if (input.current !== null) input.current.value = "";
    onSubmit(value);
  };
  return (
    <StepForm onSubmit={submit}>
      <PinField
        id="pin"
        label={t.pinLabel}
        hint={t.pinHint}
        error={errorText(localError ?? serverError, t)}
        inputRef={input}
        onChange={(v) => {
          pin.current = v;
        }}
      />
      <ActionBar>
        <MainButton label={action} busy={busy} />
        {children}
      </ActionBar>
    </StepForm>
  );
}

export type FactorPass = { passkeyPass: string } | { emailPass: string };

/**
 * The second factor that never goes through Telnyx (D-076, D-081): a passkey checked here, or a
 * code emailed to the confirmed address; or "I have neither", which the caller turns into the
 * support message.
 */
export function FactorCheck({
  title,
  lede,
  onPass,
  onNeither,
}: {
  title: string;
  lede: string;
  onPass: (pass: FactorPass) => void;
  onNeither: () => void;
}): ReactNode {
  const { api, t } = usePage();
  const { busy, error, setError, run } = useAction();
  const [mode, setMode] = useState<"choose" | "email">("choose");
  const [passkeyFailed, setPasskeyFailed] = useState(false);
  // The check's options, fetched as the screen opens so the tap opens the passkey prompt directly
  // (WebKit wants a fresh user gesture, docs/overnight D21). "none": no passkey choice offered.
  const [options, setOptions] = useState<CheckOptions | "loading" | "none">("loading");
  const code = useRef("");

  const loadOptions = useCallback(() => {
    if (!passkeysSupported()) {
      setOptions("none");
      return;
    }
    setOptions("loading");
    void api.call("startPasskeyCheck", {}).then((result) => {
      setOptions(result.ok ? result.data.options : "none");
    });
  }, [api]);
  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    loadOptions();
  }, [loadOptions]);

  const usePasskey = () => {
    if (typeof options !== "object") return;
    setPasskeyFailed(false);
    // Called in the tap itself, before any other await.
    const pending = navigator.credentials.get({ publicKey: requestOptions(options) });
    void pending
      .catch(() => null)
      .then(async (credential) => {
        if (credential === null) {
          setPasskeyFailed(true);
          loadOptions();
          return;
        }
        const response = assertionToJson(
          credential as unknown as Parameters<typeof assertionToJson>[0],
        );
        await run(
          () => api.call("finishPasskeyCheck", { response }),
          (pass) => {
            onPass({ passkeyPass: pass.passkeyPass });
          },
          ["FORBIDDEN"],
          () => {
            setPasskeyFailed(true);
            loadOptions();
          },
        );
      });
  };

  const sendEmail = () =>
    void run(
      () => api.call("startEmailCode", {}),
      () => {
        setMode("email");
      },
    );

  if (mode === "email") {
    const verify = () => {
      if (!validOtp(code.current)) {
        setError("FORMAT_CODE");
        return;
      }
      void run(
        () => api.call("finishEmailCode", { code: code.current }),
        (pass) => {
          onPass({ emailPass: pass.emailPass });
        },
      );
    };
    return (
      <Screen title={t.emailCodeTitle} lede={t.emailCodeBody} art="envelope">
        <StepForm onSubmit={verify}>
          <CodeField
            id="email-code"
            fromEmail
            label={t.emailCodeLabel}
            error={errorText(error, t)}
            autoFocus
            onChange={(v) => {
              code.current = v;
            }}
          />
          <ActionBar>
            <MainButton label={t.continue} busy={busy} />
            <QuietButton label={t.otpResend} onClick={sendEmail} disabled={busy} />
          </ActionBar>
        </StepForm>
      </Screen>
    );
  }

  return (
    <Screen title={title} lede={lede} art="key">
      {passkeyFailed ? <Notice>{t.passkeyFailed}</Notice> : null}
      <ActionBar>
        {options === "none" ? null : (
          <MainButton
            type="button"
            label={t.resetUsePasskey}
            busy={busy || options === "loading"}
            onClick={usePasskey}
          />
        )}
        <QuietButton label={t.resetUseEmail} onClick={sendEmail} disabled={busy} />
        <QuietButton label={t.resetNeither} onClick={onNeither} disabled={busy} />
      </ActionBar>
    </Screen>
  );
}

/** The last screen of a page: what happened, then back to the chat (no deep link yet, D8). */
export function Done({
  title,
  body,
  art = "approve",
  notice,
}: {
  title: string;
  body?: string;
  art?: SketchName;
  /** What the person must know next (the 24-hour limit after a reset), as an info Banner. */
  notice?: { title: string; description: string };
}): ReactNode {
  const { t } = usePage();
  return (
    <Screen title={title} lede={body} art={art} centred>
      {notice === undefined ? null : (
        <Banner status="info" title={notice.title} description={notice.description} />
      )}
      <Text as="p" color="secondary" className="sp-back">
        {t.backToChat}
      </Text>
    </Screen>
  );
}
