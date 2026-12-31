"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { post } from "../lib/client";
import { earningsHref } from "../lib/earnings";
import { newOrders } from "../lib/home";
import { type Lang, MESSAGES, SUPPORT_EMAIL, fill } from "../lib/i18n";
import { appliedLately, justApplied } from "../lib/just-applied";
import {
  type Group,
  type SetupSource,
  groupOf,
  isBeforeApproval,
  portalOf,
  readApplication,
  recallGroup,
  type StepId,
} from "../lib/setup";
import { readDocuments } from "../lib/documents";
import { ordersHref } from "../lib/orders";
import { askPayoutSetup, bankHref } from "../lib/payouts";
import { renewSession } from "../lib/step-up";
import { savedSteps, whereFromSetup } from "../lib/steps";
import { type StoreSummary, readVendor } from "../lib/vendor";
import { takeWelcome } from "../lib/welcome";
import { GetStarted } from "./GetStarted";
import { StudioObject } from "./PhotoSlot";
import { PortalShell, accountOf, catalogueItem } from "./PortalShell";
import { StoreHome } from "./StoreHome";
import { useOrders } from "./useOrders";

type View =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "no-store" }
  | { kind: "ready"; source: SetupSource };

/** How often an open store is read again while the page is visible. */
const STORE_MS = 60_000;

/**
 * Home (D-208): before approval the checklist (GetStarted), once approved the open store's day
 * (StoreHome). The store comes from vendor-service
 * `getVendor`; a sign-in with no store yet (403 or 404, D-023: the token carries no vendor until it
 * refreshes) reads `getApplication`, and its 404 is an applicant who has not applied. A 503 also
 * tries `getApplication`: under local wrangler dev auth-security's FORBIDDEN for an applicant token
 * reaches the gateway as a broken call (503); in a real outage both fail and it says "try again".
 * The niche (src/lib/setup.ts portalOf) comes from the store's category, or the answer this browser
 * kept until the token carries the store. A 401 means
 * the session is over: back to sign-in, saying so. Anything else is "try again" (UNAVAILABLE never
 * signs anyone out, docs/AUTH.md §3). An open store is read again when the person comes back to the
 * page and every STORE_MS: it can be paused by text, or by Hey Dovo, while Home shows.
 */
export function Landing({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const [view, setView] = useState<View>({ kind: "loading" });
  const [welcome, setWelcome] = useState(false);
  const [stored, setStored] = useState<ReadonlySet<StepId>>(new Set());

  useEffect(() => {
    setWelcome(takeWelcome(window.sessionStorage));
  }, []);

  const ended = useCallback((): void => {
    window.location.assign(`/${lang}/sign-in?r=ended`);
  }, [lang]);

  const load = useCallback(async (): Promise<void> => {
    setView({ kind: "loading" });
    const answer = await post("/api/vendor-service/getVendor");
    if (answer.ok) {
      const store = readVendor(answer.body, answer.isOwner);
      // The licence card is done once the store has a document (D-195).
      const sent: StepId[] = readDocuments(answer.body).length > 0 ? ["licence"] : [];
      const isApplying = store?.status === "applied" || store?.status === "under_review";
      // Whether Stripe has all it needs for step 4 (D-256): the owner's to ask, once, and the list
      // below does not wait for it.
      const payouts =
        isApplying && bankHref(lang, store) !== undefined
          ? askPayoutSetup({
              post: (path) => post(path, {}, { background: true }),
              renew: renewSession,
            })
          : undefined;
      // Step 2 from the store itself (D-191): applied and under review only; any failure leaves
      // the card to what this device kept.
      if (isApplying) {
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
      const setup = await payouts;
      if (setup === "ended") ended();
      else if (setup?.state === "ready") setStored(new Set<StepId>([...sent, "payouts"]));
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
    const refused = application.status === 403 || application.status === 503;
    // A store that applied here a moment ago is not known everywhere yet: once more, shortly.
    if (refused && (await justApplied(window.sessionStorage))) return load();
    // 403: a sign-in that is neither an applicant nor on a store (staff of a closed store, say);
    // not from a tab that applied within the hour, whose store is only slow to be known: try again.
    const noStore = application.status === 403 && !appliedLately(window.sessionStorage);
    setView({ kind: noStore ? "no-store" : "failed" });
  }, [lang, ended]);

  useEffect(() => {
    void load();
  }, [load]);

  /** The latest read of an open store: an answer from before a pause or a newer read is dropped. */
  const reads = useRef(0);
  const reread = useCallback(async (): Promise<StoreSummary | undefined> => {
    reads.current += 1;
    const read = reads.current;
    const answer = await post("/api/vendor-service/getVendor", {}, { background: true });
    if (read !== reads.current) return undefined;
    if (!answer.ok) {
      if (answer.status === 401) ended();
      return undefined;
    }
    const store = readVendor(answer.body, answer.isOwner);
    if (store !== undefined) setView({ kind: "ready", source: { kind: "vendor", store } });
    return store;
  }, [ended]);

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
  const { menu } = portalOf(group);
  const store = source?.kind === "vendor" ? source.store : undefined;
  const ordersAt = ordersHref(lang, { status: store?.status, menu, kind: store?.kind });
  const catalogue = catalogueItem(lang, store, group);
  const live = useOrders(ordersAt !== undefined, ended);
  const open = store !== undefined && !before;
  useEffect(() => {
    if (!open) return;
    const again = (): void => {
      if (!document.hidden) void reread();
    };
    document.addEventListener("visibilitychange", again);
    const timer = setInterval(again, STORE_MS);
    return () => {
      document.removeEventListener("visibilitychange", again);
      clearInterval(timer);
    };
  }, [open, reread]);
  const account =
    source === undefined
      ? undefined
      : store === undefined
        ? { name: t.accountNew, open: false, state: t.pillNotOpen }
        : accountOf(lang, store, live.now);

  return (
    <PortalShell
      lang={lang}
      account={account}
      menu={menu}
      mainHref={ordersAt}
      catalogue={catalogue}
      earnings={earningsHref(lang, store)}
      waiting={newOrders(live.orders)}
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
            icon={<StudioObject name="sign" />}
            title={t.noStoreTitle}
            description={fill(t.noStoreBody, { email: SUPPORT_EMAIL })}
          />
        ) : null}
        {welcome && source !== undefined ? (
          <Banner
            className="vp-welcome"
            role="status"
            status="success"
            title={t.welcomeTitle}
            description={t.welcomeBody}
          />
        ) : null}
        {source === undefined ? null : before ? (
          <GetStarted lang={lang} source={source} group={group} saved={saved} stored={stored} />
        ) : store === undefined ? null : (
          <StoreHome
            lang={lang}
            store={store}
            group={group}
            ordersAt={ordersAt}
            catalogueAt={catalogue?.href}
            live={live}
            onReread={reread}
            onPaused={(paused) => {
              reads.current += 1;
              setView({ kind: "ready", source: { kind: "vendor", store: { ...store, paused } } });
            }}
            onEnded={ended}
          />
        )}
      </div>
    </PortalShell>
  );
}

/** Loading: the store bar's shape in grey; Skeletons are sized by class (CSP: no inline style). */
export function LoadingStore({ label }: { label: string }): ReactNode {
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
