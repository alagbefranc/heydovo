"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Heading, Text } from "@astryxdesign/core/Text";
import { type ReactNode, useCallback, useEffect, useState } from "react";

import { post } from "../lib/client";
import { earningsHref } from "../lib/earnings";
import { newOrders } from "../lib/home";
import { type Lang, MESSAGES } from "../lib/i18n";
import { justApplied } from "../lib/just-applied";
import { ordersHref } from "../lib/orders";
import { type Access, type Arrival, accessOf, arrivalOf, noAccessText } from "../lib/payouts";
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
import { useStripe } from "./useStripe";

type View =
  | { kind: "loading" }
  | { kind: "failed" }
  /** `store`: none yet for an applicant whose token does not name it. */
  | { kind: "ready"; access: Access; store: StoreSummary | undefined };

/**
 * The bank page (D-255): where the owner goes to Stripe to say where the store is paid, and where
 * Stripe sends them back. It says that they are back and never that the account is set up: only
 * Stripe knows, and nothing tells the portal yet (docs/PENDING.md). It reads the store once and asks
 * Stripe for nothing until the button is pressed.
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
        {view.kind === "loading" ? <LoadingStore label={t.payoutsOpening} /> : null}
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
        {view.kind === "ready" && view.access === "open" ? (
          <StripeCard lang={lang} arrival={arrival} isNotOpenYet={isNotOpenYet(view.store)} />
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

/** The one thing to do here, in the words of how the person came. */
function StripeCard({
  lang,
  arrival,
  isNotOpenYet,
}: {
  lang: Lang;
  arrival: Arrival;
  isNotOpenYet: boolean;
}): ReactNode {
  const t = MESSAGES[lang];
  const { open, isOpening, problem, dialog } = useStripe(lang);
  const [title, body] =
    arrival === "done"
      ? [t.payoutsBackTitle, t.payoutsBackBody]
      : arrival === "refresh"
        ? [t.payoutsExpiredTitle, t.payoutsExpiredBody]
        : [t.payoutsSetUp, `${t.payoutsBody} ${t.payoutsNeed} ${t.payoutsStripeOnly}`];
  const isBack = arrival === "done";
  return (
    <>
      <Card className="vp-card vp-bank" role="region" aria-labelledby="vp-bank-title">
        <div className="vp-bank__say">
          <Heading level={2} id="vp-bank-title" className="vp-card__title">
            {title}
          </Heading>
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
            {isBack && isNotOpenYet ? (
              <Button
                className="vp-btn"
                label={t.doneButton}
                variant="primary"
                size="lg"
                href={`/${lang}`}
              />
            ) : null}
            <Button
              className={isBack ? "vp-btn vp-btn--secondary" : "vp-btn"}
              label={isBack ? t.payoutsAgain : t.payoutsButton}
              variant={isBack ? "secondary" : "primary"}
              size="lg"
              isLoading={isOpening}
              onClick={open}
            />
          </div>
        </div>
        <StudioObject name="jar" />
      </Card>
      {dialog}
    </>
  );
}
