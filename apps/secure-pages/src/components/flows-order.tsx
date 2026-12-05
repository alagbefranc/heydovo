"use client";

import { Card } from "@astryxdesign/core/Card";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { newIdempotencyKey } from "../lib/api";
import { approvableAmount, formatCad, formatTime, isStripeCheckoutUrl } from "../lib/flow";
import { fill } from "../lib/i18n";
import { PIN_CALL, useAction, usePage } from "./context";
import { OrderSummary, type OrderStatusView } from "./OrderSummary";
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

/**
 * Pay link (D-074): our summary first, then Stripe's hosted checkout. The browser goes only to
 * checkout.stripe.com (docs/overnight D10); a retry keeps the idempotency key.
 */
export function PayFlow(): ReactNode {
  const { api, t, locale, view, fail } = usePage();
  const { busy, run } = useAction();
  const order = useOrder();
  const key = useRef(newIdempotencyKey());
  const [leaving, setLeaving] = useState(false);
  if (order === null) return <Loading />;
  // A pay link may carry no amount; when it does, the total must be it (golden rule 8).
  const amount = approvableAmount(order, view.amountCents ?? order.totals?.totalCents);
  if (amount === null) return <NotApprovable />;
  const pay = () =>
    void run(
      () => api.call("getCheckoutUrl", { idempotencyKey: key.current }),
      (data) => {
        if (!isStripeCheckoutUrl(data.url)) {
          fail("retry");
          return;
        }
        setLeaving(true);
        window.location.assign(data.url);
      },
      ["CONFLICT"],
      () => {
        fail("used");
      },
    );
  return (
    <Screen title={t.payTitle} lede={t.payBody} art="wallet">
      <StepForm onSubmit={pay}>
        <OrderSummary status={order} t={t} locale={locale} />
        <ActionBar>
          <MainButton
            label={fill(t.payButton, { amount: formatCad(amount, locale) })}
            busy={busy || leaving}
          />
          {leaving ? <Notice>{t.payRedirecting}</Notice> : null}
        </ActionBar>
      </StepForm>
    </Screen>
  );
}

/** The statuses that end an order without it reaching the customer. */
const ENDED: ReadonlySet<OrderStatusView["status"]> = new Set<OrderStatusView["status"]>([
  "EXPIRED",
  "FAILED",
  "DECLINED",
  "AUTO_CANCELLED",
  "CANCELLED",
  "DELIVERY_FAILED",
  "UNCLAIMED",
  "CANCELLED_LATE",
  "VENDOR_CANCELLED",
  "NO_SHOW",
]);

/** Track: read-only. Never the pickup code (the contract does not carry it, §16). */
export function TrackFlow(): ReactNode {
  const { t, locale } = usePage();
  const order = useOrder();
  if (order === null) return <Loading />;
  const latest = order.timeline.at(-1)?.status ?? order.status;
  return (
    <Screen
      title={fill(t.trackTitle, { ref: order.ref })}
      lede={t[`status_${latest}`]}
      art={ENDED.has(latest) ? "closed" : "bag"}
    >
      {order.etaAt === undefined ? null : (
        <p className="sp-eta">{fill(t.trackEta, { time: formatTime(order.etaAt, locale) })}</p>
      )}
      {order.courierTrackingUrl === undefined ? null : (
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
