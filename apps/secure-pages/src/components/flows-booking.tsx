"use client";

import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Heading, Text } from "@astryxdesign/core/Text";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { type Output, newIdempotencyKey } from "../lib/api";
import {
  type FinalPriceOutcome,
  declineConfirmBody,
  finalPriceOutcome,
  finalPriceView,
  lateCancelAmount,
} from "../lib/booking";
import { formatCad } from "../lib/flow";
import { fill, type Messages } from "../lib/i18n";
import { BookingSummary, Rows } from "./BookingSummary";
import { PIN_CALL, useAction, usePage } from "./context";
import { useOrder } from "./flows-order";
import { Done, PinStep } from "./steps";
import {
  ActionBar,
  LoadingScreen,
  MainButton,
  QuietButton,
  Screen,
  StateScreen,
  StepForm,
} from "./ui";

/**
 * The booking pages (D-166 items 17, 18; D-169; D-184): the final price (approve or decline) and
 * the late cancel (confirmed with the PIN), plus the booking's details the tracking page shows.
 * Every amount comes from order-booking, never from the conversation (golden rule 8). References
 * (Refero): Fresha's appointment details (7a22416a…, d3204ba8…) for the service, pro and time as
 * plain label rows; Airbnb's price details (84ff1a9a…) for the breakdown in two aligned columns;
 * Loóna's offer (f130a521…) for one main action with a quiet decline beside it.
 */

type FinalQuote = Output<"getFinalQuote">;

function Loading(): ReactNode {
  const { t } = usePage();
  return <LoadingScreen label={t.loading} />;
}

/** What the page shows instead of the answer (D-169 M2; answerFinalQuote's refusals). */
type FinalState =
  "replaced" | "answered_approved" | "answered_declined" | "closed" | "not_approvable";

const FINAL_STATE: Readonly<
  Record<FinalState, [keyof Messages, keyof Messages, "closed" | "approve" | "ask"]>
> = {
  replaced: ["finalReplacedTitle", "finalReplacedBody", "closed"],
  answered_approved: ["finalAnsweredApprovedTitle", "finalAnsweredApprovedBody", "approve"],
  answered_declined: ["finalAnsweredDeclinedTitle", "finalAnsweredDeclinedBody", "ask"],
  closed: ["finalClosedTitle", "finalClosedBody", "closed"],
  not_approvable: ["finalNotApprovableTitle", "finalNotApprovableBody", "closed"],
};

/** answerFinalQuote's refusals the page answers itself. */
const ANSWER_REFUSALS: Readonly<Record<string, FinalState>> = {
  SUMMARY_CHANGED: "replaced",
  INVALID_TRANSITION: "closed",
  // A price that needs the PIN (never for a booking today, D-184 item 2).
  FORBIDDEN: "not_approvable",
};

/** The answer's outcome screen (D-166 items 4, 5, 21). */
function Outcome({ outcome, quote }: { outcome: FinalPriceOutcome; quote: FinalQuote }): ReactNode {
  const { t, locale } = usePage();
  const vars = {
    pro: quote.vendorName,
    total: formatCad(quote.totals.totalCents, locale),
    approved: formatCad(quote.approvedCents, locale),
    extra: formatCad(quote.extraCents, locale),
  };
  switch (outcome) {
    case "approved":
      return <Done title={t.finalApprovedTitle} body={fill(t.finalApprovedBody, vars)} />;
    case "pay_difference":
      return <Done title={t.finalPayTitle} body={fill(t.finalPayBody, vars)} art="envelope" />;
    case "declined_revisable":
      return <Done title={t.finalDeclinedTitle} body={fill(t.finalDeclinedBody, vars)} art="ask" />;
    case "declined_final":
      return (
        <Done title={t.finalDeclinedTitle} body={fill(t.finalDeclinedFinalBody, vars)} art="ask" />
      );
  }
}

/**
 * The final-price page (D-166 items 2 to 5, 18, 21; D-184): the job, its price against what was
 * approved, and the difference; then Approve (the explicit yes, golden rule 8) or Decline, sent to
 * answerFinalQuote with the summary hash shown. A higher price is paid by a second link Dovo texts
 * (the page never receives it, D-169 item 6). Only the pending price the link is bound to can be
 * answered (`finalPriceView`); each answer keeps its own idempotency key across "Try again".
 */
export function FinalPriceFlow(): ReactNode {
  const { api, t, locale, view } = usePage();
  const { busy, run } = useAction();
  const [quote, setQuote] = useState<FinalQuote | null>(null);
  const [state, setState] = useState<FinalState | null>(null);
  const [outcome, setOutcome] = useState<FinalPriceOutcome | null>(null);
  const [sending, setSending] = useState<"approve" | "decline" | null>(null);
  // The owner, 2026-12-08: "yes ask are you sure". Decline opens the confirm; only its yes answers.
  const [confirming, setConfirming] = useState(false);
  const [keys] = useState(() => ({ approve: newIdempotencyKey(), decline: newIdempotencyKey() }));
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run(() => api.call("getFinalQuote", {}), setQuote);
  }, [api, run]);

  if (quote === null) return <Loading />;
  if (outcome !== null) return <Outcome outcome={outcome} quote={quote} />;
  const shown = state ?? finalPriceView(quote, view);
  if (shown !== "review") {
    const [title, body, art] = FINAL_STATE[shown];
    return <StateScreen title={t[title]} body={t[body]} art={art} />;
  }

  const money = (cents: number) => formatCad(cents, locale);
  const total = money(quote.totals.totalCents);
  const approved = money(quote.approvedCents);
  const answer = (choice: "approve" | "decline") => {
    setSending(choice);
    void run(
      () =>
        api.call("answerFinalQuote", {
          summaryHash: quote.summaryHash,
          answer: choice,
          idempotencyKey: keys[choice],
        }),
      (data) => {
        setOutcome(finalPriceOutcome(choice, data.next, quote.revision));
      },
      Object.keys(ANSWER_REFUSALS),
      (code) => {
        setState(ANSWER_REFUSALS[code] ?? "closed");
      },
    );
  };

  return (
    <Screen
      kicker={fill(t.bookingKicker, { ref: quote.ref })}
      title={t.finalTitle}
      lede={fill(t.finalBody, { pro: quote.vendorName })}
      art="wallet"
    >
      <StepForm
        onSubmit={() => {
          answer("approve");
        }}
      >
        <section className="sp-summary" aria-label={t.finalWork}>
          <div className="sp-summary__head">
            <Heading level={2} className="sp-summary__store">
              {quote.serviceName}
            </Heading>
            {quote.work === undefined ? null : (
              <Text as="p" color="secondary" className="sp-summary__meta sp-work">
                {quote.work}
              </Text>
            )}
          </div>
          <Rows
            rows={[
              [t.finalJob, money(quote.totals.itemsSubtotalCents)],
              [t.summaryService, money(quote.totals.serviceFeeCents)],
              [t.summaryTax, money(quote.totals.taxCents)],
            ]}
            total={[t.finalTotal, total]}
          />
          {quote.extraCents > 0 ? (
            <Rows
              rows={[[t.finalApproved, approved]]}
              total={[t.finalExtra, money(quote.extraCents)]}
            />
          ) : (
            <Text as="p" color="secondary" className="sp-summary__meta">
              {t.finalSame}
            </Text>
          )}
          <Text as="p" color="secondary" className="sp-summary__meta">
            {fill(t.finalDeadline, { approved })}
          </Text>
        </section>
        <ActionBar>
          <MainButton
            label={fill(t.finalApprove, { amount: total })}
            busy={busy && sending === "approve"}
            disabled={busy}
          />
          <QuietButton
            label={t.finalDecline}
            disabled={busy}
            onClick={() => {
              setConfirming(true);
            }}
          />
        </ActionBar>
      </StepForm>
      {/* Focus starts on Go back and returns to Decline; Escape is Go back (Astryx AlertDialog). */}
      <AlertDialog
        isOpen={confirming}
        onOpenChange={setConfirming}
        title={t.finalDeclineConfirmTitle}
        description={fill(t[declineConfirmBody(quote.revision)], { approved })}
        cancelLabel={t.finalDeclineConfirmBack}
        actionLabel={t.finalDeclineConfirmYes}
        onAction={() => {
          setConfirming(false);
          answer("decline");
        }}
      />
    </Screen>
  );
}

/**
 * The late cancel (D-166 items 6, 17; D-079 item 2; D-184 item 8): the booking and the amount kept
 * (the link's amount, which must be the booking's whole total while it can still be cancelled),
 * then the PIN, which is the confirmation. verifyPin carries no card: nothing is held. Order-booking
 * cancels on `pin.verified`, so the page says the cancel is under way and Dovo confirms by text.
 */
export function LateCancelFlow(): ReactNode {
  const { api, t, locale, view } = usePage();
  const { busy, error, run } = useAction();
  const order = useOrder();
  const [step, setStep] = useState<"review" | "pin" | "done" | "kept">("review");
  if (step === "done") return <Done title={t.lateDoneTitle} body={t.lateDoneBody} />;
  if (step === "kept") return <Done title={t.lateKeptTitle} body={t.lateKeptBody} art="approve" />;
  if (order === null) return <Loading />;
  const cents = lateCancelAmount(order, view.amountCents);
  if (cents === null) {
    return (
      <StateScreen title={t.lateNotCancellableTitle} body={t.lateNotCancellableBody} art="closed" />
    );
  }
  const amount = formatCad(cents, locale);
  if (step === "pin") {
    return (
      <Screen title={t.approvePinTitle} lede={fill(t.latePinBody, { amount })} art="key">
        <PinStep
          action={t.latePinButton}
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
            label={t.back}
            disabled={busy}
            onClick={() => {
              setStep("review");
            }}
          />
        </PinStep>
      </Screen>
    );
  }
  return (
    <Screen
      kicker={fill(t.bookingKicker, { ref: order.ref })}
      title={t.lateTitle}
      lede={fill(t.lateBody, { amount })}
      art="hourglass"
    >
      {/* Keeping is the lime main action and the cancel, which costs money, the quiet destructive
          one, as the privacy page's close confirm; the PIN then confirms the cancel. */}
      <StepForm
        onSubmit={() => {
          setStep("kept");
        }}
      >
        <BookingSummary status={order} t={t} locale={locale} />
        <ActionBar>
          <MainButton label={t.lateKeep} />
          <QuietButton
            label={t.lateCancel}
            destructive
            onClick={() => {
              setStep("pin");
            }}
          />
        </ActionBar>
      </StepForm>
    </Screen>
  );
}
