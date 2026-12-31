"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button, type ButtonProps } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Icon } from "@astryxdesign/core/Icon";
import { Heading, Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { post } from "../lib/client";
import { earningsHref } from "../lib/earnings";
import { newOrders } from "../lib/home";
import { type Lang, MESSAGES, SUPPORT_EMAIL } from "../lib/i18n";
import { justApplied } from "../lib/just-applied";
import { ordersHref } from "../lib/orders";
import {
  type Access,
  type Arrival,
  type BankAct,
  type BankCard,
  type Problem,
  accessOf,
  arrivalOf,
  bankCard,
  noAccessText,
} from "../lib/payouts";
import {
  type Group,
  groupOf,
  portalOf,
  readApplication,
  readStanding,
  recallGroup,
} from "../lib/setup";
import { type StoreSummary, readVendor } from "../lib/vendor";
import { LoadingStore } from "./Landing";
import { Notice } from "./Notice";
import { StudioObject } from "./PhotoSlot";
import { PortalShell, accountOf, catalogueItem } from "./PortalShell";
import { useOrders } from "./useOrders";
import { usePayoutSetup } from "./usePayoutSetup";
import { useStripe } from "./useStripe";

type View =
  | { kind: "loading" }
  | { kind: "failed" }
  /** `store`: none yet for an applicant whose token does not name it. */
  | { kind: "ready"; access: Access; store: StoreSummary | undefined };

/**
 * The bank page (D-255): where the owner goes to Stripe to say where the store is paid, and where
 * Stripe sends them back. It reads the store once, then where the set-up stands at Stripe
 * (usePayoutSetup, D-256), and says that; coming back proves nothing. Stripe's own page is asked for
 * only when the button is pressed.
 */
export function PayoutsPage({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const [view, setView] = useState<View>({ kind: "loading" });
  const [arrival, setArrival] = useState<Arrival>(undefined);
  const [remembered, setRemembered] = useState<Group | undefined>(undefined);

  const ended = useCallback((): void => {
    window.location.assign(`/${lang}/sign-in?r=ended`);
  }, [lang]);

  useEffect(() => {
    setArrival(arrivalOf(window.location.search));
    setRemembered(recallGroup(window.localStorage));
    void readStanding(post, () => justApplied(window.sessionStorage)).then((standing) => {
      if (standing.kind === "ended") ended();
      // Nobody to pay yet: the store's details come first, as for every step after them.
      else if (standing.kind === "none") window.location.replace(`/${lang}/setup/business`);
      else setView(viewOf(standing));
    });
  }, [lang, ended]);

  const store = view.kind === "ready" ? view.store : undefined;
  const group = store === undefined ? remembered : (groupOf(store.categories) ?? remembered);
  const portal = portalOf(group);
  const ordersAt = ordersHref(lang, {
    status: store?.status,
    menu: portal.menu,
    kind: store?.kind,
  });
  const live = useOrders(ordersAt !== undefined, ended);
  const earnings = earningsHref(lang, store);
  const isOpen = view.kind === "ready" && view.access === "open";
  const { setup, isChecking, check } = usePayoutSetup(lang, isOpen);

  return (
    <PortalShell
      lang={lang}
      account={store === undefined ? undefined : accountOf(lang, store, live.now)}
      waiting={newOrders(live.orders)}
      menu={portal.menu}
      mainHref={ordersAt}
      catalogue={catalogueItem(lang, store, group)}
      earnings={earnings}
      current={earnings === undefined ? "home" : "earnings"}
    >
      <div className="vp-page">
        <header className="vp-hello">
          <div>
            <Heading level={1} className="vp-title vp-page__title">
              {t.bankTitle}
            </Heading>
            <Text as="p" color="secondary" className="vp-hello__day">
              {t.bankLead}
            </Text>
          </div>
        </header>
        {view.kind === "loading" || (isOpen && setup === undefined) ? (
          <LoadingStore label={t.payoutsOpening} />
        ) : null}
        {view.kind === "failed" ? (
          <Notice
            object="clock"
            title={t.loadFailedTitle}
            body={t.loadFailedBody}
            action={{
              label: t.tryAgain,
              onClick: () => {
                window.location.reload();
              },
            }}
          />
        ) : null}
        {view.kind === "ready" && view.access !== "open" ? (
          <Notice
            object={view.access === "owner" ? "keys" : "sign"}
            {...noAccessText(lang, view.access)}
            action={{ label: t.navHome, href: `/${lang}` }}
          />
        ) : null}
        {isOpen && setup !== undefined ? (
          <StripeCard
            lang={lang}
            card={bankCard(lang, setup, {
              arrival,
              isNotOpenYet: isNotOpenYet(store),
              timezone: store?.place?.timezone,
            })}
            isChecking={isChecking}
            onCheck={check}
          />
        ) : null}
      </div>
    </PortalShell>
  );
}

function viewOf(
  standing: Exclude<Awaited<ReturnType<typeof readStanding>>, { kind: "ended" } | { kind: "none" }>,
): View {
  if (standing.kind === "store") {
    const store = readVendor(standing.body, standing.isOwner);
    return store === undefined
      ? { kind: "failed" }
      : { kind: "ready", access: accessOf(store), store };
  }
  const source = standing.kind === "application" ? readApplication(standing.body) : undefined;
  return source?.kind === "application"
    ? // Whoever applied is the store's owner.
      {
        kind: "ready",
        access: accessOf({ status: source.status, isOwner: true }),
        store: undefined,
      }
    : { kind: "failed" };
}

/** Whether the store is still on its way to opening, so that Get started has its other steps. */
const isNotOpenYet = (store: StoreSummary | undefined): boolean =>
  store === undefined || store.status === "applied" || store.status === "under_review";

/** Where the set-up stands, and what to do about it: the next step first, in lime. */
function StripeCard({
  lang,
  card: { title, body, isDone, next, quiet },
  isChecking,
  onCheck,
}: {
  lang: Lang;
  card: BankCard;
  isChecking: boolean;
  onCheck: () => void;
}): ReactNode {
  const t = MESSAGES[lang];
  const { open, isOpening, problem: refusal, dialog } = useStripe(lang);
  const heading = useRef<HTMLHeadingElement>(null);
  /** What the card said when "Check again" was pressed, while its answer is on the way. */
  const before = useRef<string | undefined>(undefined);
  const [said, setSaid] = useState("");
  /** What went wrong at Stripe before "Check again" is not said about the answer after it. */
  const [past, setPast] = useState<Problem | undefined>(undefined);
  const problem = refusal === past ? undefined : refusal;

  // The answer to a press may take the pressed button away: its words are where the person goes on.
  // The same answer leaves the focus on the button, so it is read out instead.
  const words = `${title} ${body}`;
  useEffect(() => {
    if (isChecking || before.current === undefined) return;
    if (before.current === words) setSaid(title);
    else heading.current?.focus();
    before.current = undefined;
  }, [isChecking, words, title]);

  const toStripe = (): void => {
    // The person has gone on: a late answer to "Check again" leaves the focus where it is.
    before.current = undefined;
    open();
  };
  const acts: Record<BankAct, Pick<ButtonProps, "label" | "href" | "isLoading" | "onClick">> = {
    open: { label: t.payoutsButton, isLoading: isOpening, onClick: toStripe },
    again: { label: t.payoutsAgain, isLoading: isOpening, onClick: toStripe },
    check: {
      label: t.payoutsCheck,
      isLoading: isChecking,
      onClick: () => {
        before.current = words;
        setSaid("");
        setPast(refusal);
        onCheck();
      },
    },
    home: { label: t.doneButton, href: `/${lang}` },
    support: { label: t.payoutsSupport, href: `mailto:${SUPPORT_EMAIL}` },
  };
  return (
    <>
      <Card className="vp-card vp-bank" role="region" aria-labelledby="vp-bank-title">
        <div className="vp-bank__say">
          <div className="vp-bank__head">
            {isDone ? (
              <span className="vp-step__num is-done">
                <Icon icon="check" size="sm" aria-hidden />
              </span>
            ) : null}
            <Heading
              level={2}
              id="vp-bank-title"
              ref={heading}
              tabIndex={-1}
              className="vp-card__title"
            >
              {title}
            </Heading>
          </div>
          <Text as="p" color="secondary" className="vp-card__body">
            {body}
          </Text>
          {problem === undefined ? null : (
            <Banner
              className="vp-notice"
              role="alert"
              status="error"
              title={problem.title}
              {...(problem.detail === undefined
                ? {}
                : {
                    description: (
                      <>
                        {problem.detail} <span className="vp-ref">{problem.ref}</span>
                      </>
                    ),
                  })}
            />
          )}
          <div className="vp-bank__acts">
            {next === undefined ? null : (
              <Button key={next} className="vp-btn" variant="primary" size="lg" {...acts[next]} />
            )}
            {quiet.map((act, i) => (
              <Button
                key={act}
                className={i === 0 ? "vp-btn vp-btn--secondary" : "vp-btn vp-bank__quiet"}
                variant={i === 0 ? "secondary" : "ghost"}
                size="lg"
                {...acts[act]}
              />
            ))}
          </div>
        </div>
        <StudioObject name="jar" />
      </Card>
      <VisuallyHidden>
        <span role="status">{said}</span>
      </VisuallyHidden>
      {dialog}
    </>
  );
}
