"use client";

import { Card } from "@astryxdesign/core/Card";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { newIdempotencyKey } from "../lib/api";
import { approvableAmount, formatCad, formatTime } from "../lib/flow";
import { fill, type MessageKey } from "../lib/i18n";
import { milestones } from "../lib/milestones";
import { pollStep, startPayment } from "../lib/pay";
import { PIN_CALL, useAction, usePage } from "./context";
import { OrderSummary, type OrderStatusView } from "./OrderSummary";
import { PayForm } from "./PayForm";
import { StatusTimeline } from "./StatusTimeline";
import { Done, PinStep } from "./steps";
import {
  ActionBar,
  LoadingScreen,
  MainButton,
  Notice,
  QuietButton,
  Screen,
  type SketchName,
  StateScreen,
  StepForm,
} from "./ui";

/** Loads the order bound to the link (order-booking getStatus) once, on open. Reading changes nothing. */
function useOrder(): OrderStatusView | null {
  const { api } = usePage();
  const { run } = useAction();
  const [order, setOrder] = useState<OrderStatusView | null>(null);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run(() => api.call("getStatus", {}), setOrder);
  }, [api, run]);
  return order;
}

function Loading(): ReactNode {
  const { t } = usePage();
  return <LoadingScreen label={t.loading} />;
}

/**
 * "Text me a reset link" on its own screen (locked, reset required, forgot PIN): startPinReset texts
 * the reset link; the page learns only its expiry. Once sent, the whole screen becomes the "check
 * your messages" one (one heading per page).
 */
export function ResetLinkScreen({
  title,
  body,
  art = "padlock",
}: {
  title: string;
  body: string;
  art?: SketchName;
}): ReactNode {
  const { api, t, locale } = usePage();
  const { busy, run } = useAction();
  const key = useRef(newIdempotencyKey());
  const [until, setUntil] = useState<string | null>(null);
  if (until !== null) {
    return (
      <Done
        title={t.resetSentTitle}
        body={fill(t.resetSentBody, { time: formatTime(until, locale) })}
        art="ask"
      />
    );
  }
  return (
    <Screen title={title} lede={body} art={art} centred>
      <StepForm
        onSubmit={() =>
          void run(
            () => api.call("startPinReset", { idempotencyKey: key.current }),
            (data) => {
              setUntil(data.expiresAt);
            },
          )
        }
      >
        <ActionBar>
          <MainButton label={t.lockedAction} busy={busy} />
        </ActionBar>
      </StepForm>
    </Screen>
  );
}

/** The order's total no longer matches what the link was made for: nothing goes ahead. */
function NotApprovable(): ReactNode {
  const { t } = usePage();
  return <StateScreen title={t.notApprovableTitle} body={t.notApprovableBody} art="closed" />;
}

/**
 * PIN approve (D-074): the summary from order-booking with an explicit "Approve $X", then the PIN
 * under "Confirm $X" (the Muse rule, for every approve link: docs/overnight D4). The amount is the
 * order's total only while it awaits payment and equals the link's amount; otherwise the page
 * refuses (golden rule 8).
 */
export function ApproveFlow(): ReactNode {
  const { api, t, locale, view } = usePage();
  const { busy, error, run } = useAction();
  const order = useOrder();
  const [step, setStep] = useState<"review" | "pin" | "forgot" | "done">("review");
  if (step === "done") return <Done title={t.approveDoneTitle} body={t.approveDoneBody} />;
  if (order === null) return <Loading />;
  const cents = approvableAmount(order, view.amountCents);
  if (cents === null) return <NotApprovable />;
  const amount = formatCad(cents, locale);
  if (step === "forgot") {
    return <ResetLinkScreen title={t.resetTitle} body={t.lockedBody} />;
  }
  if (step === "review") {
    return (
      <Screen title={t.approveTitle} lede={t.approveBody} art="bag">
        {/* The summary is inside the form, so the bar stays stuck to the bottom while it scrolls. */}
        <StepForm
          onSubmit={() => {
            setStep("pin");
          }}
        >
          <OrderSummary status={order} t={t} locale={locale} />
          <ActionBar>
            <MainButton label={fill(t.approveButton, { amount })} />
          </ActionBar>
        </StepForm>
      </Screen>
    );
  }
  return (
    <Screen title={t.approvePinTitle} lede={fill(t.approvePinBody, { amount })} art="key">
      <PinStep
        action={fill(t.approvePinButton, { amount })}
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
      >
        <QuietButton
          label={t.forgotPin}
          onClick={() => {
            setStep("forgot");
          }}
          disabled={busy}
        />
      </PinStep>
    </Screen>
  );
}

/** How often, and how long, the page asks for the order's status after Stripe authorised the card. */
const POLL_MS = 3_000;
const POLL_TRIES = 20;

type PayStage = "review" | "card" | "confirming" | "done" | "pending" | "ended" | "refused";

/**
 * Pay link (D-074, D-152): our summary first, then "Pay $X" starts the payment
 * (src/lib/pay.ts `startPayment`): Stripe's card form embedded under the summary (PayForm), or,
 * for a link opened in Checkout mode (NOT_FOUND only), Stripe's hosted checkout. Once Stripe
 * authorised the card the page polls the order's status: only the webhook confirms it. A retry
 * keeps the idempotency key; every call solves its own Turnstile token.
 */
export function PayFlow(): ReactNode {
  const { api, t, locale, view } = usePage();
  const { busy, run } = useAction();
  const order = useOrder();
  const key = useRef(newIdempotencyKey());
  const [stage, setStage] = useState<PayStage>("review");
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  // Stripe authorised the card on this page (not only a CONFLICT from the wallet): only then does
  // the page say the card was approved.
  const [authorised, setAuthorised] = useState(false);

  useEffect(() => {
    if (stage !== "confirming") return;
    let live = true;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      tries += 1;
      const result = await api.call("getStatus", {});
      if (!live) return;
      // A dropped answer is asked again: the payment is authorised, so no "nothing was charged".
      // A link that can no longer be read (used, expired) stops at "almost done": Dovo texts.
      const step = result.ok ? pollStep(result.data.status) : "wait";
      if (step !== "wait") setStage(step);
      else if (!result.ok && result.code.startsWith("LINK_")) setStage("pending");
      else if (tries >= POLL_TRIES) setStage("pending");
      else timer = setTimeout(() => void tick(), POLL_MS);
    };
    timer = setTimeout(() => void tick(), POLL_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [stage, api]);

  if (stage === "done") return <Done title={t.payDoneTitle} body={t.payDoneBody} />;
  if (stage === "pending") {
    return authorised ? (
      <Done title={t.payPendingTitle} body={t.payPendingBody} />
    ) : (
      <Done title={t.payUncheckedTitle} body={t.payUncheckedBody} />
    );
  }
  if (stage === "ended") {
    return <StateScreen title={t.payEndedTitle} body={t.payEndedBody} art="closed" />;
  }
  if (stage === "confirming") {
    return <StateScreen title={t.payConfirmingTitle} body={t.payConfirmingBody} art="hourglass" />;
  }
  if (stage === "refused") return <NotApprovable />;
  if (order === null) return <Loading />;
  // A pay link may carry no amount; when it does, the total must be it (golden rule 8).
  const amount = approvableAmount(order, view.amountCents ?? order.totals?.totalCents);
  if (amount === null) return <NotApprovable />;
  const payLabel = fill(t.payButton, { amount: formatCad(amount, locale) });
  const summary = <OrderSummary status={order} t={t} locale={locale} />;

  const pay = () =>
    void run(
      () => startPayment(api, key.current),
      (data) => {
        if (data.mode === "checkout") {
          setLeaving(true);
          window.location.assign(data.url);
          return;
        }
        // The PaymentIntent must be for the total shown, or nothing goes ahead (golden rule 8).
        if (data.amountCents !== amount) {
          setStage("refused");
          return;
        }
        // The same session again keeps the form; a new PaymentIntent mounts a new one.
        setClientSecret(data.clientSecret);
        setStage("card");
      },
      // Not proof of payment (the intent may be authorised but not yet confirmed, or not match
      // the link): the order's status decides, as after an authorisation.
      ["CONFLICT"],
      () => {
        setStage("confirming");
      },
    );

  if (stage === "card" && clientSecret !== null) {
    return (
      <Screen title={t.payTitle} lede={t.payBody} art="wallet">
        <PayForm
          clientSecret={clientSecret}
          payLabel={payLabel}
          onAuthorised={() => {
            setAuthorised(true);
            setStage("confirming");
          }}
          onFailed={pay}
          checking={busy}
        >
          {summary}
        </PayForm>
      </Screen>
    );
  }

  return (
    <Screen title={t.payTitle} lede={t.payBody} art="wallet">
      <StepForm onSubmit={pay}>
        {summary}
        <ActionBar>
          <MainButton label={payLabel} busy={busy || leaving} />
          {leaving ? <Notice>{t.payRedirecting}</Notice> : null}
        </ActionBar>
      </StepForm>
    </Screen>
  );
}

/** Track: read-only. Never the pickup code (the contract does not carry it, §16). */
export function TrackFlow(): ReactNode {
  const { t, locale } = usePage();
  const order = useOrder();
  if (order === null) return <Loading />;
  const m = milestones(order);
  const last = m.steps.at(-1);
  // The headline is the outcome: when it ended, when it arrived, or the step it is at.
  const lede =
    m.ended !== undefined
      ? t[`status_${m.ended.status}` as MessageKey]
      : m.finished && last?.at !== undefined
        ? fill(t[`trackAt_${last.key}` as MessageKey], { time: formatTime(last.at, locale) })
        : m.current >= 0
          ? t[`trackStep_${m.steps[m.current]?.key}` as MessageKey]
          : t[`status_${order.status}`];
  const live = m.ended === undefined && !m.finished;
  return (
    <Screen
      title={fill(t.trackTitle, { ref: order.ref })}
      lede={lede}
      art={m.ended === undefined ? "bag" : "closed"}
    >
      {!live || order.etaAt === undefined ? null : (
        <p className="sp-eta">{fill(t.trackEta, { time: formatTime(order.etaAt, locale) })}</p>
      )}
      {!live || order.courierTrackingUrl === undefined ? null : (
        <a
          className="sp-link"
          href={order.courierTrackingUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t.trackCourier}
        </a>
      )}
      <StatusTimeline status={order} t={t} locale={locale} />
      <Card className="sp-track-card">
        <OrderSummary status={order} t={t} locale={locale} />
      </Card>
    </Screen>
  );
}
