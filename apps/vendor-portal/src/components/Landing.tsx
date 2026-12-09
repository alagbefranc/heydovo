"use client";

import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { HeyDovoTheme } from "@heydovo/ui";
import { type ReactNode, useCallback, useEffect, useState } from "react";

import { post } from "../lib/client";
import { type Lang, MESSAGES, SUPPORT_EMAIL, fill, statusText } from "../lib/i18n";
import {
  type Group,
  type SetupSource,
  groupOf,
  isBeforeApproval,
  portalOf,
  readApplication,
  recallGroup,
  setupSteps,
  type StepId,
} from "../lib/setup";
import { readDocuments } from "../lib/documents";
import { ordersHref } from "../lib/orders";
import { ORDERS_TEXT } from "../lib/orders-i18n";
import { savedSteps, whereFromSetup } from "../lib/steps";
import { type StoreSummary, readVendor } from "../lib/vendor";
import { takeWelcome } from "../lib/welcome";
import { BookingsSoon, GetStarted } from "./GetStarted";
import { StudioObject } from "./PhotoSlot";
import { type Account, PortalShell } from "./PortalShell";

type View =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "no-store" }
  | { kind: "ready"; source: SetupSource };

/**
 * The home page in the GlossGenius shell (D-180). Before approval it is Get started; once approved,
 * slice 1's store bar and the place for the orders queue. The store comes from vendor-service
 * `getVendor`; a sign-in with no store yet (403 or 404, D-023: the token carries no vendor until it
 * refreshes) reads `getApplication`, and its 404 is an applicant who has not applied. A 503 also
 * tries `getApplication`: under local wrangler dev auth-security's FORBIDDEN for an applicant token
 * reaches the gateway as a broken call (503); in a real outage both fail and it says "try again".
 * The niche (src/lib/setup.ts portalOf) comes from the store's category, or the answer this browser
 * kept until the token carries the store. A 401 means
 * the session is over: back to sign-in, saying so. Anything else is "try again" (UNAVAILABLE never
 * signs anyone out, docs/AUTH.md §3).
 */
export function Landing({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const [view, setView] = useState<View>({ kind: "loading" });
  const [welcome, setWelcome] = useState(false);
  const [stored, setStored] = useState<ReadonlySet<StepId>>(new Set());

  useEffect(() => {
    setWelcome(takeWelcome(window.sessionStorage));
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setView({ kind: "loading" });
    const ended = (): void => {
      window.location.assign(`/${lang}/sign-in?r=ended`);
    };
    const answer = await post("/api/vendor-service/getVendor");
    if (answer.ok) {
      const store = readVendor(answer.body);
      // The licence card is done once the store has a document (D-195).
      const sent: StepId[] = readDocuments(answer.body).length > 0 ? ["licence"] : [];
      // Step 2 from the store itself (D-191): applied and under review only; any failure leaves
      // the card to what this device kept.
      if (store?.status === "applied" || store?.status === "under_review") {
        const setup = await post("/api/vendor-service/getSetup", {}, { background: true });
        const has =
          setup.ok && whereFromSetup(setup.body, portalOf(groupOf(store.categories))) !== undefined;
        if (has) sent.push("where");
      }
      setStored(new Set(sent));
      setView(
        store === undefined
          ? { kind: "failed" }
          : { kind: "ready", source: { kind: "vendor", store } },
      );
      return;
    }
    if (answer.status === 401) {
      ended();
      return;
    }
    if (answer.status !== 403 && answer.status !== 404 && answer.status !== 503) {
      setView({ kind: "failed" });
      return;
    }
    const application = await post("/api/vendor-service/getApplication");
    if (application.ok) {
      const source = readApplication(application.body);
      if (readDocuments(application.body).length > 0) setStored(new Set(["licence"] as const));
      setView(source === undefined ? { kind: "failed" } : { kind: "ready", source });
      return;
    }
    if (application.status === 401) {
      ended();
      return;
    }
    if (application.status === 404) {
      setView({ kind: "ready", source: { kind: "none" } });
      return;
    }
    // 403: a sign-in that is neither an applicant nor on a store (staff of a closed store, say).
    setView(application.status === 403 ? { kind: "no-store" } : { kind: "failed" });
  }, [lang]);

  useEffect(() => {
    void load();
  }, [load]);

  const source = view.kind === "ready" ? view.source : undefined;
  const before = source !== undefined && isBeforeApproval(source);
  const [remembered, setRemembered] = useState<Group | undefined>(undefined);
  const [saved, setSaved] = useState<ReadonlySet<StepId>>(new Set());
  useEffect(() => {
    setRemembered(recallGroup(window.localStorage));
    setSaved(savedSteps(window.localStorage));
  }, []);
  const group =
    source?.kind === "vendor" ? (groupOf(source.store.categories) ?? remembered) : remembered;
  const steps = before ? setupSteps(source, group, saved, stored) : undefined;
  const setup =
    steps === undefined
      ? undefined
      : { done: steps.filter((s) => s.done).length, total: steps.length };

  return (
    <PortalShell
      lang={lang}
      account={source === undefined ? undefined : account(lang, source)}
      setup={setup}
      menu={portalOf(group).menu}
      mainHref={ordersHref(lang, {
        status: source?.kind === "vendor" ? source.store.status : undefined,
        menu: portalOf(group).menu,
        kind: source?.kind === "vendor" ? source.store.kind : undefined,
      })}
    >
      <div className="vp-page">
        {view.kind === "loading" ? <LoadingStore label={t.loading} /> : null}
        {view.kind === "failed" ? (
          <EmptyState
            className="vp-state"
            headingLevel={1}
            icon={<StudioObject name="clock" />}
            title={t.loadFailedTitle}
            description={t.loadFailedBody}
            actions={
              <Button
                className="vp-btn vp-btn--secondary"
                label={t.tryAgain}
                variant="secondary"
                size="lg"
                onClick={() => {
                  void load();
                }}
              />
            }
          />
        ) : null}
        {view.kind === "no-store" ? (
          <EmptyState
            className="vp-state"
            headingLevel={1}
            icon={<StudioObject name="storefront" />}
            title={t.noStoreTitle}
            description={fill(t.noStoreBody, { email: SUPPORT_EMAIL })}
          />
        ) : null}
        {source === undefined ? null : before ? (
          <GetStarted
            lang={lang}
            source={source}
            group={group}
            storeName={source.kind === "vendor" ? source.store.name : undefined}
            saved={saved}
            stored={stored}
          />
        ) : source.kind === "vendor" ? (
          <Store lang={lang} store={source.store} group={group} welcome={welcome} />
        ) : null}
      </div>
    </PortalShell>
  );
}

/** The account pill: the store's name and city, and whether it takes orders now. */
function account(lang: Lang, source: SetupSource): Account {
  if (source.kind !== "vendor")
    return { name: MESSAGES[lang].accountNew, place: undefined, state: "notOpen" };
  const { store } = source;
  const state =
    store.status === "paused" || (store.status === "approved" && store.paused)
      ? "paused"
      : store.status === "approved"
        ? "open"
        : "notOpen";
  return { name: store.name, place: store.city, state };
}

/** Statuses that stop the store: shown in an ink region (ink = caution, the direction's L9). */
const CAUTION = new Set(["paused", "rejected", "closed"]);

function Store({
  lang,
  store,
  group,
  welcome,
}: {
  lang: Lang;
  store: StoreSummary;
  group: Group | undefined;
  welcome: boolean;
}): ReactNode {
  const t = MESSAGES[lang];
  const portal = portalOf(group);
  const o = ORDERS_TEXT[lang];
  const ordersAt = ordersHref(lang, { status: store.status, menu: portal.menu, kind: store.kind });
  const live = store.status === "approved" && !store.paused;
  const caution = CAUTION.has(store.status);
  const cautionBody =
    store.status === "paused"
      ? t.pausedBody
      : store.status === "rejected"
        ? t.rejectedBody
        : t.closedBody;
  const status =
    store.status === "approved" && store.paused ? t.locationPaused : statusText(lang, store.status);
  return (
    <>
      {welcome ? (
        <Banner
          className="vp-welcome"
          role="status"
          status="success"
          title={t.welcomeTitle}
          description={t.welcomeBody}
        />
      ) : null}
      <header className="vp-store" aria-labelledby="vp-title">
        <Text as="p" color="secondary" weight="medium" className="vp-kicker">
          {t.storeLabel}
        </Text>
        <Heading level={1} id="vp-title" className="vp-title vp-store__name">
          {store.name}
        </Heading>
        <div className="vp-store__status">
          <Badge
            className="vp-badge"
            icon={<StatusDot variant={live ? "accent" : "neutral"} label="" aria-hidden />}
            label={status}
          />
          {store.city === undefined ? null : (
            <Text as="span" color="secondary">
              {store.city}
            </Text>
          )}
        </div>
      </header>
      {caution ? (
        <HeyDovoTheme mode="dark">
          <Banner
            className="vp-caution"
            role="status"
            status="warning"
            title={fill(cautionBody, { email: SUPPORT_EMAIL })}
          />
        </HeyDovoTheme>
      ) : null}
      {store.status === "under_review" || store.status === "applied" ? (
        <Banner className="vp-notice" role="status" status="info" title={t.reviewBody} />
      ) : null}
      {portal.bookingsSoon ? (
        <BookingsSoon lang={lang} />
      ) : (
        <section className="vp-queue" aria-labelledby="vp-queue-title">
          <Heading level={2} id="vp-queue-title" className="vp-section-title">
            {t[portal.menu ?? "queueTitle"]}
          </Heading>
          {ordersAt === undefined ? (
            <EmptyState
              className="vp-empty"
              headingLevel={3}
              icon={<StudioObject name={portal.niche === "food" ? "takeout-bag" : "grocery-bag"} />}
              title={t.queueEmptyTitle}
              description={t.queueEmptyBody}
            />
          ) : (
            <EmptyState
              className="vp-empty"
              headingLevel={3}
              icon={<StudioObject name={portal.niche === "food" ? "takeout-bag" : "grocery-bag"} />}
              title={o.homeTitle}
              description={o.homeBody}
              actions={
                <Button
                  className="vp-btn"
                  label={o.homeOpen}
                  variant="secondary"
                  size="lg"
                  href={ordersAt}
                />
              }
            />
          )}
        </section>
      )}
    </>
  );
}

/** Loading: the store bar's shape in grey; Skeletons are sized by class (CSP: no inline style). */
function LoadingStore({ label }: { label: string }): ReactNode {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  return (
    <div className="vp-loading" role="status">
      <VisuallyHidden>{label}</VisuallyHidden>
      {mounted ? (
        <div aria-hidden="true" className="vp-loading__shape">
          <Skeleton className="vp-sk vp-sk--kicker" />
          <Skeleton className="vp-sk vp-sk--title" index={1} />
          <Skeleton className="vp-sk vp-sk--line" index={2} />
        </div>
      ) : null}
    </div>
  );
}
