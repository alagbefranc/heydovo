"use client";

import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { FieldStatus } from "@astryxdesign/core/FieldStatus";
import { Link } from "@astryxdesign/core/Link";
import { TextInput } from "@astryxdesign/core/TextInput";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { LEGAL_VERSION } from "../config/legal";
import { createApi, newIdempotencyKey } from "../lib/api";
import { setupPinStep } from "../lib/flow";
import { type Messages, fill, legalHref } from "../lib/i18n";
import {
  type RegistrationOptions,
  attestationToJson,
  creationOptions,
  passkeysSupported,
} from "../lib/webauthn";
import { PIN_CALL, useAction, usePage } from "./context";
import { Done, FactorCheck, type FactorPass, NewPinStep, OtpStep, PinStep } from "./steps";
import { ActionBar, LoadingScreen, MainButton, Notice, QuietButton, Screen, StepForm } from "./ui";

/**
 * Registers one passkey and/or one email with a registration ticket (`setPin` on setup,
 * `startFactorAdd` on the factor page, D-093). The ticket is used as the link token of these
 * calls, so this makes its own client for them; the ticket stays in memory only.
 */
function useTicketApi(ticket: string | undefined) {
  const { turnstile } = usePage();
  return useMemo(
    () => (ticket === undefined ? undefined : createApi({ token: ticket, turnstile })),
    [ticket, turnstile],
  );
}

function PasskeyOffer({
  ticket,
  onNext,
  title,
}: {
  ticket: string;
  /** `added`: a passkey was registered (not skipped, failed or offered). */
  onNext: (added: boolean) => void;
  title: string;
}): ReactNode {
  const { t } = usePage();
  const ticketApi = useTicketApi(ticket);
  const { busy, run } = useAction();
  const [failed, setFailed] = useState(false);
  // The registration options, fetched as the screen opens so the tap opens the passkey prompt
  // directly (WebKit wants a fresh user gesture, docs/overnight D21). If they cannot be fetched,
  // the offer is skipped, as on a browser without passkeys.
  const [options, setOptions] = useState<RegistrationOptions | "loading" | "none">(
    passkeysSupported() && ticketApi !== undefined ? "loading" : "none",
  );
  const loadOptions = useCallback(() => {
    if (ticketApi === undefined) return;
    setOptions("loading");
    void ticketApi.call("startPasskeyRegistration", {}).then((result) => {
      setOptions(result.ok ? result.data.options : "none");
    });
  }, [ticketApi]);
  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current || options !== "loading") return;
    loaded.current = true;
    loadOptions();
  }, [options, loadOptions]);
  useEffect(() => {
    if (options === "none") onNext(false);
  }, [options, onNext]);
  if (options === "none" || ticketApi === undefined) return null;
  // No offer flashes up before it is known it can be made.
  if (options === "loading" && !failed) return <LoadingScreen label={t.loading} />;
  const add = () => {
    if (options === "loading") return;
    setFailed(false);
    // Called in the tap itself, before any other await.
    const pending = navigator.credentials.create({ publicKey: creationOptions(options) });
    void pending
      .catch(() => null)
      .then(async (credential) => {
        if (credential === null) {
          setFailed(true);
          loadOptions();
          return;
        }
        const response = attestationToJson(
          credential as unknown as Parameters<typeof attestationToJson>[0],
        );
        await run(
          () => ticketApi.call("finishPasskeyRegistration", { response }),
          () => {
            onNext(true);
          },
          ["FORBIDDEN"],
          () => {
            setFailed(true);
            loadOptions();
          },
        );
      });
  };
  return (
    <Screen title={title} lede={t.passkeyBody} art="approve" centred>
      {failed ? <Notice>{t.passkeyFailed}</Notice> : null}
      <ActionBar>
        <MainButton
          type="button"
          label={t.passkeyAdd}
          busy={busy || options === "loading"}
          onClick={add}
        />
        <QuietButton
          label={t.passkeySkip}
          onClick={() => {
            onNext(false);
          }}
          disabled={busy}
        />
      </ActionBar>
    </Screen>
  );
}

/**
 * The optional email. `onNext(added)` tells the caller whether an email was taken: an address the
 * service finds invalid keeps the person on the step; one it refuses (FORBIDDEN) is said so.
 */
function EmailOffer({
  ticket,
  onNext,
}: {
  ticket: string;
  onNext: (added: boolean) => void;
}): ReactNode {
  const { t } = usePage();
  const ticketApi = useTicketApi(ticket);
  const { busy, run } = useAction();
  const [email, setEmail] = useState("");
  const [result, setResult] = useState<"sent" | "refused" | null>(null);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    if (ticketApi === undefined) onNext(false);
  }, [ticketApi, onNext]);
  if (ticketApi === undefined) return null;
  if (result !== null) {
    return (
      <Screen
        title={t.emailTitle}
        lede={result === "sent" ? t.emailSent : t.emailNotAdded}
        art="envelope"
      >
        <ActionBar>
          <MainButton
            type="button"
            label={t.continue}
            onClick={() => {
              onNext(result === "sent");
            }}
          />
        </ActionBar>
      </Screen>
    );
  }
  const submit = () => {
    setInvalid(false);
    void run(
      () => ticketApi.call("addEmail", { email: email.trim() }),
      () => {
        setResult("sent");
      },
      ["FORBIDDEN", "VALIDATION_FAILED"],
      (code) => {
        if (code === "VALIDATION_FAILED") setInvalid(true);
        else setResult("refused");
      },
    );
  };
  return (
    <Screen title={t.emailTitle} lede={t.emailBody} art="envelope">
      <StepForm onSubmit={submit}>
        <TextInput
          type="email"
          label={t.emailLabel}
          value={email}
          onChange={(v) => {
            setEmail(v);
          }}
          autoComplete="email"
          inputMode="email"
          autoCapitalize="none"
          hasAutoCorrect={false}
          hasSpellCheck={false}
          size="lg"
          width="100%"
          {...(invalid ? { status: { type: "error" as const, message: t.emailInvalid } } : {})}
        />
        <ActionBar>
          <MainButton label={t.emailAdd} busy={busy} disabled={email.trim() === ""} />
          <QuietButton
            label={t.emailSkip}
            onClick={() => {
              onNext(false);
            }}
            disabled={busy}
          />
        </ActionBar>
      </StepForm>
    </Screen>
  );
}

/**
 * Setup (onboarding, D-079): OTP → Terms + Privacy (+ the unticked marketing choice) → PIN twice →
 * passkey offer → optional email → done. Every customer sets a PIN here, wallet or not.
 */
export function SetupFlow(): ReactNode {
  const { api, t, view, locale } = usePage();
  const { busy, error, run } = useAction();
  const [step, setStep] = useState<"otp" | "consent" | "pin" | "passkey" | "email" | "done">("otp");
  const [terms, setTerms] = useState(false);
  const [privacy, setPrivacy] = useState(false);
  const [marketing, setMarketing] = useState(false);
  const [consentError, setConsentError] = useState(false);
  const [ticket, setTicket] = useState<string | undefined>(undefined);
  const keys = useRef({
    terms: newIdempotencyKey(),
    privacy: newIdempotencyKey(),
    casl: newIdempotencyKey(),
  });

  if (step === "otp")
    return (
      <OtpStep
        onDone={() => {
          setStep("consent");
        }}
      />
    );

  if (step === "consent") {
    const record = async () => {
      if (!terms || !privacy) {
        setConsentError(true);
        return;
      }
      setConsentError(false);
      const consents = [
        { kind: "terms", granted: true, idempotencyKey: keys.current.terms },
        { kind: "privacy", granted: true, idempotencyKey: keys.current.privacy },
        { kind: "marketing_casl", granted: marketing, idempotencyKey: keys.current.casl },
      ];
      for (const c of consents) {
        const ok = await run(
          () => api.call("recordConsent", { ...c, version: LEGAL_VERSION, source: "setup_page" }),
          () => undefined,
        );
        if (!ok) return;
      }
      setStep("pin");
    };
    return (
      <Screen
        title={t.consentTitle}
        lede={
          view.firstName === undefined ? undefined : fill(t.setupGreeting, { name: view.firstName })
        }
      >
        <StepForm onSubmit={() => void record()}>
          <div className="sp-consent">
            <CheckboxInput label={t.consentTerms} value={terms} onChange={setTerms} />
            <Link
              className="sp-link"
              href={legalHref("terms", locale)}
              isExternalLink
              rel="noopener noreferrer"
            >
              {t.legalTerms}
            </Link>
          </div>
          <div className="sp-consent">
            <CheckboxInput label={t.consentPrivacy} value={privacy} onChange={setPrivacy} />
            <Link
              className="sp-link"
              href={legalHref("privacy", locale)}
              isExternalLink
              rel="noopener noreferrer"
            >
              {t.legalPrivacy}
            </Link>
          </div>
          <div className="sp-consent">
            <CheckboxInput label={t.consentMarketing} value={marketing} onChange={setMarketing} />
          </div>
          {consentError ? (
            <FieldStatus type="error" message={t.consentRequired} variant="detached" />
          ) : null}
          <ActionBar>
            <MainButton label={t.continue} busy={busy} />
          </ActionBar>
        </StepForm>
      </Screen>
    );
  }

  if (step === "pin" && setupPinStep(view.pinState) === "existing") {
    // Setup resumed (D-147): the PIN already chosen, once; a wrong one stays on the step, a lock
    // turns the page into the lock screen (useAction).
    return (
      <Screen title={t.pinExistingTitle} lede={t.pinExistingBody} art="key">
        <PinStep
          action={t.continue}
          busy={busy}
          serverError={error}
          onSubmit={(pin) =>
            void run(
              () => api.call("setPin", { pin, pinConfirm: pin }),
              (data) => {
                setTicket(data.registrationTicket);
                setStep(data.registrationTicket === undefined ? "done" : "passkey");
              },
              [],
              undefined,
              PIN_CALL,
            )
          }
        />
      </Screen>
    );
  }

  if (step === "pin") {
    return (
      <NewPinStep
        title={t.pinNewTitle}
        lede={t.pinNewBody}
        busy={busy}
        serverError={error}
        onSubmit={(pin, pinConfirm) =>
          run(
            () => api.call("setPin", { pin, pinConfirm }),
            (data) => {
              setTicket(data.registrationTicket);
              setStep(data.registrationTicket === undefined ? "done" : "passkey");
            },
            [],
            undefined,
            PIN_CALL,
          )
        }
      />
    );
  }

  if (step === "passkey" && ticket !== undefined) {
    return (
      <PasskeyOffer
        ticket={ticket}
        title={t.passkeyTitle}
        onNext={() => {
          setStep("email");
        }}
      />
    );
  }
  if (step === "email" && ticket !== undefined) {
    return (
      <EmailOffer
        ticket={ticket}
        onNext={() => {
          setStep("done");
        }}
      />
    );
  }
  return <Done title={t.setupDoneTitle} body={t.setupDoneBody} />;
}

/**
 * PIN reset (D-076): a second factor that never goes through Telnyx (passkey, or the emailed code),
 * then the new PIN twice, then the 24-hour notice. With neither, the support message; no PIN is
 * set. The texted code is asked when the gateway answers OTP_REQUIRED ([CONFIRM D-076]).
 */
export function ResetFlow(): ReactNode {
  const { api, t } = usePage();
  const { busy, error, run } = useAction();
  const [pass, setPass] = useState<FactorPass | null>(null);
  const [step, setStep] = useState<"factor" | "pin" | "support" | "done">("factor");
  if (step === "support") return <Done title={t.supportTitle} body={t.supportBody} art="closed" />;
  if (step === "done") {
    return (
      <Done
        title={t.resetDoneTitle}
        notice={{ title: t.resetDoneNotice, description: t.resetDoneBody }}
      />
    );
  }
  if (step === "factor" || pass === null) {
    return (
      <FactorCheck
        title={t.resetTitle}
        lede={t.resetFactorBody}
        onPass={(p) => {
          setPass(p);
          setStep("pin");
        }}
        onNeither={() => {
          setStep("support");
        }}
      />
    );
  }
  return (
    <NewPinStep
      title={t.pinNewTitle}
      lede={t.pinNewBody}
      busy={busy}
      serverError={error}
      onSubmit={(pin, pinConfirm) =>
        run(
          () => api.call("setPin", { pin, pinConfirm, ...pass }),
          () => {
            setStep("done");
          },
          // A pass that was used or ran out: start the check again.
          ["FORBIDDEN"],
          () => {
            setPass(null);
            setStep("factor");
          },
          PIN_CALL,
        )
      }
    />
  );
}

/**
 * The second factor's pass for a PIN call. auth-security spends it before it looks at the PIN
 * (its src/freeze.ts `unfreeze`, src/factor-page.ts `beforePin`), so after a wrong PIN, or a
 * FORBIDDEN while one is held (spent, run out, or sent again by a retried call), the pass is
 * dropped and the check runs again. A FORBIDDEN after one such re-check is a real refusal: no loop.
 */
function useFactorPass(setError: (code: string | undefined) => void) {
  const [pass, setPass] = useState<FactorPass | null>(null);
  const [rechecked, setRechecked] = useState(false);
  const spent: readonly string[] =
    pass === null ? [] : rechecked ? ["PIN_INCORRECT"] : ["PIN_INCORRECT", "FORBIDDEN"];
  const take = (p: FactorPass) => {
    setError(undefined);
    setPass(p);
  };
  /** Drops the spent pass; a wrong PIN stays said on the check. */
  const drop = (code: string) => {
    setPass(null);
    if (code === "FORBIDDEN") setRechecked(true);
    setError(code === "PIN_INCORRECT" ? code : undefined);
  };
  return { pass: pass ?? {}, spent, take, drop };
}

/** The check's words: after a wrong PIN, that first. */
function factorLede(error: string | undefined, t: Messages): string {
  return error === "PIN_INCORRECT" ? `${t.pinIncorrect} ${t.resetFactorBody}` : t.resetFactorBody;
}

/** Unfreeze (§18): the texted code, the second factor when one counts, then the PIN. */
export function UnfreezeFlow(): ReactNode {
  const { api, t } = usePage();
  const { busy, error, setError, run } = useAction();
  const [step, setStep] = useState<"otp" | "factor" | "pin" | "support" | "done">("otp");
  const { pass, spent, take, drop } = useFactorPass(setError);
  if (step === "otp")
    return (
      <OtpStep
        onDone={() => {
          setStep("factor");
        }}
      />
    );
  if (step === "support") {
    return <Done title={t.unfreezeTitle} body={t.unfreezeNotLiftable} art="closed" />;
  }
  if (step === "done") return <Done title={t.unfreezeDoneTitle} body={t.backToChat} />;
  if (step === "factor") {
    return (
      <FactorCheck
        title={t.unfreezeTitle}
        lede={factorLede(error, t)}
        onPass={(p) => {
          take(p);
          setStep("pin");
        }}
        // With neither factor, the code alone (the gateway decides, D-081).
        onNeither={() => {
          setStep("pin");
        }}
      />
    );
  }
  return (
    <Screen title={t.unfreezeTitle} lede={t.factorPinBody} art="padlock">
      <PinStep
        action={t.unfreezeButton}
        busy={busy}
        serverError={error}
        onSubmit={(pin) =>
          void run(
            () => api.call("unfreeze", { pin, ...pass }),
            () => {
              setStep("done");
            },
            ["BLOCK_NOT_LIFTABLE", ...spent],
            (code) => {
              if (code === "BLOCK_NOT_LIFTABLE") {
                setStep("support");
                return;
              }
              drop(code);
              setStep("factor");
            },
            PIN_CALL,
          )
        }
      />
    </Screen>
  );
}

/** Muse link (§24): code → what Muse may do → PIN (the YES) → done. */
export function MuseFlow(): ReactNode {
  const { api, t } = usePage();
  const { busy, error, run } = useAction();
  const [step, setStep] = useState<"otp" | "pin" | "done">("otp");
  if (step === "otp")
    return (
      <OtpStep
        onDone={() => {
          setStep("pin");
        }}
      />
    );
  if (step === "done") return <Done title={t.museDoneTitle} body={t.museDoneBody} />;
  return (
    <Screen title={t.museTitle} lede={t.museBody} art="key">
      <PinStep
        action={t.museButton}
        busy={busy}
        serverError={error}
        onSubmit={(pin) =>
          void run(
            () => api.call("verifyPin", { pin }),
            () => {
              setStep("done");
            },
            [],
            undefined,
            PIN_CALL,
          )
        }
      />
    </Screen>
  );
}

/**
 * The factor page (D-079): the counting factor's check when there is one, the current PIN, then
 * add (passkey or email, with the ticket; it counts after 72 hours) or remove.
 */
export function FactorFlow(): ReactNode {
  const { api, t } = usePage();
  const { busy, error, setError, run } = useAction();
  const [choice, setChoice] = useState<
    "addPasskey" | "addEmail" | "removePasskey" | "removeEmail" | null
  >(null);
  const [step, setStep] = useState<"otp" | "choose" | "factor" | "pin" | "register" | "done">(
    "otp",
  );
  const { pass, spent, take, drop } = useFactorPass(setError);
  const [ticket, setTicket] = useState<string | undefined>(undefined);
  const [result, setResult] = useState<"wait" | "removed" | "refused">("wait");

  if (step === "otp")
    return (
      <OtpStep
        onDone={() => {
          setStep("choose");
        }}
      />
    );
  if (step === "done") {
    const body =
      result === "removed"
        ? t.factorRemoved
        : result === "refused"
          ? t.factorRefused
          : t.factorWait;
    return <Done title={t.doneTitle} body={body} />;
  }
  if (step === "choose") {
    const pick = (c: NonNullable<typeof choice>) => () => {
      setChoice(c);
      setStep("factor");
    };
    return (
      <Screen title={t.factorTitle} lede={t.factorBody} art="key">
        <div className="sp-actions">
          <QuietButton label={t.factorAddPasskey} onClick={pick("addPasskey")} />
          <QuietButton label={t.factorAddEmail} onClick={pick("addEmail")} />
          <QuietButton label={t.factorRemovePasskey} onClick={pick("removePasskey")} />
          <QuietButton label={t.factorRemoveEmail} onClick={pick("removeEmail")} />
        </div>
      </Screen>
    );
  }
  if (step === "factor") {
    return (
      <FactorCheck
        title={t.factorTitle}
        lede={factorLede(error, t)}
        onPass={(p) => {
          take(p);
          setStep("pin");
        }}
        onNeither={() => {
          setStep("pin");
        }}
      />
    );
  }
  if (step === "register" && ticket !== undefined) {
    return choice === "addPasskey" ? (
      <PasskeyOffer
        ticket={ticket}
        title={t.factorAddPasskey}
        onNext={(added) => {
          // A passkey skipped or not registered adds nothing: never "counts after 72 hours".
          setResult(added ? "wait" : "refused");
          setStep("done");
        }}
      />
    ) : (
      <EmailOffer
        ticket={ticket}
        onNext={(added) => {
          // A refused or skipped email adds nothing: never "counts after 72 hours".
          setResult(added ? "wait" : "refused");
          setStep("done");
        }}
      />
    );
  }
  const refused = (code: string) => {
    if (spent.includes(code)) {
      drop(code);
      setStep("factor");
      return;
    }
    setResult("refused");
    setStep("done");
  };
  const submit = (pin: string) => {
    if (choice === "removePasskey" || choice === "removeEmail") {
      void run(
        () =>
          api.call("removeFactor", {
            pin,
            factor: choice === "removePasskey" ? "passkey" : "email",
            ...pass,
          }),
        () => {
          setResult("removed");
          setStep("done");
        },
        ["FORBIDDEN", ...spent],
        refused,
        PIN_CALL,
      );
      return;
    }
    void run(
      () => api.call("startFactorAdd", { pin, ...pass }),
      (data) => {
        setTicket(data.registrationTicket);
        setResult("wait");
        setStep("register");
      },
      ["FORBIDDEN", "RATE_LIMITED", ...spent],
      refused,
      PIN_CALL,
    );
  };
  return (
    <Screen title={t.factorTitle} lede={t.factorPinBody} art="key">
      <PinStep action={t.continue} busy={busy} serverError={error} onSubmit={submit} />
    </Screen>
  );
}
