"use client";

import { Button } from "@astryxdesign/core/Button";
import type { LinkPurpose, Locale } from "@heydovo/contracts";
import { Wordmark } from "@heydovo/ui";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { createApi } from "../lib/api";
import {
  type FailureState,
  PAGE_FOR_PURPOSE,
  entryState,
  failureState,
  tokenFromPath,
  transient,
} from "../lib/flow";
import { MESSAGES, type Messages } from "../lib/i18n";
import { createTurnstile } from "../lib/turnstile";
import { Asked, Ctx, type LinkView, type PageContext } from "./context";
import { FactorFlow, MuseFlow, ResetFlow, SetupFlow, UnfreezeFlow } from "./flows-account";
import { ApproveFlow, PayFlow, ResetLinkScreen, TrackFlow } from "./flows-order";
import {
  ClientsFlow,
  EmailConfirmFlow,
  FactorCancelFlow,
  FreezeFlow,
  PrivacyFlow,
  VendorActionFlow,
} from "./flows-simple";
import { FinalPriceFlow, LateCancelFlow } from "./flows-booking";
import { VaultFlow } from "./flows-vault";
import { HumanCheck } from "./HumanCheck";
import { OtpStep } from "./steps";
import {
  AstryxLocale,
  LegalLinks,
  LoadingScreen,
  MainButton,
  type SketchName,
  StateScreen,
} from "./ui";

/**
 * Inlined at build time (docs/ENV.md: a public value). Empty means no call can be made, so a
 * staging or production build without it is refused (next.config.ts, src/config/site-key.ts).
 */
const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? "";

const STATE_TEXT: Readonly<Record<FailureState, [keyof Messages, keyof Messages]>> = {
  expired: ["expiredTitle", "expiredBody"],
  used: ["usedTitle", "usedBody"],
  invalid: ["invalidTitle", "invalidBody"],
  frozen: ["frozenTitle", "frozenBody"],
  locked: ["lockedTitle", "lockedBody"],
  reset_required: ["resetRequiredTitle", "resetRequiredBody"],
  reset_hold: ["resetHoldTitle", "resetHoldBody"],
  blocked: ["blockedTitle", "blockedBody"],
  slow_down: ["slowDownTitle", "slowDownBody"],
  retry: ["retryTitle", "retryBody"],
  unchecked: ["uncheckedTitle", "uncheckedBody"],
  check_silent: ["uncheckedTitle", "checkSilentBody"],
  vault_closed: ["vaultClosedTitle", "vaultClosedBody"],
};

/** Each state's sketch: time ran out, locked, closed, unplugged… */
const STATE_ART: Readonly<Record<FailureState, SketchName>> = {
  expired: "hourglass",
  used: "padlock",
  invalid: "unplugged",
  frozen: "closed",
  locked: "padlock",
  reset_required: "key",
  reset_hold: "hourglass",
  blocked: "closed",
  slow_down: "hourglass",
  retry: "unplugged",
  unchecked: "unplugged",
  check_silent: "unplugged",
  vault_closed: "wallet",
};

/**
 * The Vault's own words where they differ: its link cannot text a reset link (startPinReset is for
 * pin_approve links), so a lock or a needed reset says to ask Dovo in chat, and says nothing about
 * payment links (D-156 item 6).
 */
const VAULT_STATE_BODY: Partial<Record<FailureState, keyof Messages>> = {
  locked: "vaultLockedBody",
  reset_required: "vaultResetRequiredBody",
};

/**
 * Each purpose's own words (the Vault's above; the booking pages'): a used final-price link means the price was answered or its wait
 * ended (D-169 M2); a late cancel's PIN cannot text a reset link, so a lock says to ask Dovo.
 */
const STATE_BODY_BY_PURPOSE: Partial<
  Record<LinkPurpose, Partial<Record<FailureState, keyof Messages>>>
> = {
  vault: VAULT_STATE_BODY,
  final_price: { used: "finalUsedBody" },
  late_cancel: { locked: "lateLockedBody", reset_required: "lateResetRequiredBody" },
};

export function FailureScreen({
  state,
  t,
  purpose,
}: {
  state: FailureState;
  t: Messages;
  purpose: LinkPurpose | undefined;
}): ReactNode {
  const [title, stateBody] = STATE_TEXT[state];
  const body =
    (purpose === undefined ? undefined : STATE_BODY_BY_PURPOSE[purpose]?.[state]) ?? stateBody;
  if (purpose === "pin_approve" && (state === "locked" || state === "reset_required")) {
    return <ResetLinkScreen title={t[title]} body={t[body]} art={STATE_ART[state]} />;
  }
  return <StateScreen title={t[title]} body={t[body]} art={STATE_ART[state]} />;
}

function Page({ view }: { view: LinkView }): ReactNode {
  const t = MESSAGES[view.locale];
  switch (PAGE_FOR_PURPOSE[view.purpose]) {
    case "setup":
      return <SetupFlow />;
    case "approve":
      return <ApproveFlow />;
    case "reset":
      return <ResetFlow />;
    case "pay":
      return <PayFlow />;
    case "track":
      return <TrackFlow />;
    case "privacy":
      return <PrivacyFlow />;
    case "not_me":
      return <FreezeFlow title={t.notMeTitle} body={t.notMeBody} />;
    case "factor_undo":
      return <FreezeFlow title={t.factorUndoTitle} body={t.factorUndoBody} />;
    case "factor_cancel":
      return <FactorCancelFlow />;
    case "email_confirm":
      return <EmailConfirmFlow />;
    case "unfreeze":
      return <UnfreezeFlow />;
    case "muse":
      return <MuseFlow />;
    case "clients":
      return <ClientsFlow />;
    case "vendor_action":
      return <VendorActionFlow />;
    case "factor":
      return <FactorFlow />;
    case "retired":
      return <StateScreen title={t.retiredTitle} body={t.retiredBody} art="wallet" />;
    case "vault":
      return <VaultFlow />;
    case "final_price":
      return <FinalPriceFlow />;
    case "late_cancel":
      return <LateCancelFlow />;
    case "invalid":
    default:
      // A purpose this build does not know (an answer newer than the page): never a blank page.
      return <StateScreen title={t.invalidTitle} body={t.invalidBody} art="unplugged" />;
  }
}

/**
 * The secure page in the browser: reads the token from the path (never sent anywhere but the
 * `x-link-token` header), resolves the link, then shows the page for its purpose. Nothing is
 * stored: a reload starts again from the link.
 */
/**
 * The link token, read once per page load: the pay page takes it out of the address before
 * Stripe.js loads (D-152 amendment), so a later read of the address has none.
 */
let tokenAtLoad: string | null | undefined;
function linkToken(): string | null {
  tokenAtLoad ??= tokenFromPath(window.location.pathname);
  return tokenAtLoad;
}

export function SecurePage({
  initialLocale,
  vaultPage,
}: {
  initialLocale: Locale;
  /** The Vault page's flag, from the Worker's header (src/lib/vault-page.ts). */
  vaultPage: boolean;
}): ReactNode {
  const [locale, setLocale] = useState<Locale>(initialLocale);
  const [view, setView] = useState<LinkView | null>(null);
  const [failure, setFailure] = useState<FailureState | null>(null);
  // The first answer dropped (network, Turnstile, the gateway busy): the failure offers Try again.
  const [canRetry, setCanRetry] = useState(false);
  const [otpRetry, setOtpRetry] = useState<(() => void) | null>(null);
  const [paused, setPaused] = useState<{ state: FailureState; retry: () => void } | null>(null);
  const widget = useRef<HTMLDivElement>(null);
  // Whether Cloudflare waits for the person to tick its box; how many calls have come for a check.
  const [asked, setAsked] = useState(false);
  const [calls, setCalls] = useState(0);
  const t = MESSAGES[locale];

  const token = useMemo(() => (typeof window === "undefined" ? null : linkToken()), []);
  // The page's language for Cloudflare's box, read as each check starts. Set before the page's own
  // effects run, since a flow's first call is one of them.
  const localeNow = useRef(initialLocale);
  useLayoutEffect(() => {
    localeNow.current = locale;
  }, [locale]);
  const turnstile = useMemo(() => {
    let solve: (() => Promise<string>) | undefined;
    return () => {
      if (widget.current === null) return Promise.reject(new Error("No widget"));
      solve ??= createTurnstile({
        siteKey: SITE_KEY,
        container: widget.current,
        locale: () => localeNow.current,
        onAsk: setAsked,
      });
      setCalls((n) => n + 1);
      return solve();
    };
  }, []);
  const api = useMemo(
    () => (token === null ? null : createApi({ token, turnstile })),
    [token, turnstile],
  );

  useEffect(() => {
    document.documentElement.lang = locale === "fr" ? "fr-CA" : "en-CA";
  }, [locale]);

  const resolve = useCallback(() => {
    if (api === null) {
      setFailure("invalid");
      return;
    }
    void api.call("resolveLink", {}).then((result) => {
      if (!result.ok) {
        setCanRetry(transient(result.code));
        setFailure(failureState(result.code));
        return;
      }
      setLocale(result.data.locale);
      setView(result.data);
      const entry = entryState(result.data, vaultPage);
      if (entry !== "page") setFailure(entry);
    });
  }, [api, vaultPage]);
  useEffect(() => {
    resolve();
  }, [resolve]);

  const fail = useCallback((state: FailureState) => {
    setFailure(state);
  }, []);
  const requireOtp = useCallback((retry: () => void) => {
    setOtpRetry(() => retry);
  }, []);
  const pause = useCallback((state: FailureState, retry: () => void) => {
    setPaused({ state, retry });
  }, []);
  // A full load, never a client-side step: Stripe.js, once loaded, stays in a document until it
  // is left. `replace` keeps one history entry, as the token-free address replaced it.
  const reopen = useCallback(() => {
    if (token !== null) window.location.replace(`/l/${token}`);
  }, [token]);

  const ctx: PageContext | null =
    api === null || view === null
      ? null
      : {
          api,
          turnstile,
          t,
          locale,
          view: { ...view, locale },
          fail,
          requireOtp,
          pause,
          reopen,
        };

  let body: ReactNode;
  if (failure !== null && canRetry) {
    const [title, text] = STATE_TEXT[failure];
    body = (
      <StateScreen title={t[title]} body={t[text]} art={STATE_ART[failure]}>
        <MainButton
          type="button"
          label={t.tryAgain}
          onClick={() => {
            setCanRetry(false);
            setFailure(null);
            resolve();
          }}
        />
      </StateScreen>
    );
  } else if (failure !== null) {
    body = <FailureScreen state={failure} t={t} purpose={view?.purpose} />;
  } else if (ctx === null) {
    body = <LoadingScreen label={t.loading} />;
  } else {
    // The page (and the code step over it) stay mounted under the "try again" screen, so their
    // idempotency keys survive a dropped answer.
    const [pausedTitle, pausedBody] = paused === null ? [] : STATE_TEXT[paused.state];
    body = (
      <>
        {paused === null || pausedTitle === undefined || pausedBody === undefined ? null : (
          <StateScreen title={t[pausedTitle]} body={t[pausedBody]} art={STATE_ART[paused.state]}>
            <MainButton
              type="button"
              label={t.tryAgain}
              onClick={() => {
                const { retry } = paused;
                setPaused(null);
                retry();
              }}
            />
          </StateScreen>
        )}
        {otpRetry === null ? null : (
          <div className="sp-layer" hidden={paused !== null}>
            <OtpStep
              onDone={() => {
                const retry = otpRetry;
                setOtpRetry(null);
                retry();
              }}
            />
          </div>
        )}
        <div className="sp-layer" hidden={otpRetry !== null || paused !== null}>
          <Page view={ctx.view} />
        </div>
      </>
    );
  }

  return (
    <AstryxLocale locale={locale}>
      <Ctx.Provider value={ctx}>
        <div className="sp-shell">
          <header className="sp-header">
            <span className="sp-brand">
              <Wordmark />
            </span>
            {/* Named in the other language: the `lang` sits on a box that draws nothing, since
              Astryx's Button takes none. */}
            <span className="sp-lang-box" lang={t.switchToLang}>
              <Button
                className="sp-lang"
                label={t.switchTo}
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => {
                  setLocale(locale === "en" ? "fr" : "en");
                }}
              />
            </span>
          </header>
          <main id="main" className="sp-main">
            <div className="sp-body" aria-busy={view === null && failure === null}>
              <Asked.Provider value={asked}>{body}</Asked.Provider>
            </div>
            <HumanCheck asked={asked} calls={calls} box={widget} line={t.checkAsk} />
          </main>
          <footer className="sp-footer">
            <LegalLinks locale={locale} />
          </footer>
        </div>
      </Ctx.Provider>
    </AstryxLocale>
  );
}
