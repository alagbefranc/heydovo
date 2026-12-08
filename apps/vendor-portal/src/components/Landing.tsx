"use client";

import { AppShell } from "@astryxdesign/core/AppShell";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { SideNav, SideNavItem } from "@astryxdesign/core/SideNav";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { HeyDovoTheme, Wordmark } from "@heydovo/ui";
import { type ReactNode, useCallback, useEffect, useState } from "react";

import { post } from "../lib/client";
import { type Lang, MESSAGES, SUPPORT_EMAIL, fill, statusText } from "../lib/i18n";
import { type StoreSummary, readVendor } from "../lib/vendor";
import { takeWelcome } from "../lib/welcome";
import { Sketch } from "./Sketch";

type View =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "no-store" }
  | { kind: "ready"; store: StoreSummary };

/**
 * The landing page (slice 1): the shell (Astryx AppShell, SideNav on wide screens, its drawer on
 * phones), the store bar with the store's name and status from vendor-service `getVendor`, and the
 * place where the orders queue goes in slice 2. A 401 means the session is over: back to sign-in,
 * saying so. A 403 or 404 means this sign-in has no store (yet): saying so, with no "try again",
 * which would not change it. Anything else is "try again" (UNAVAILABLE never signs anyone out,
 * docs/AUTH.md §3).
 */
export function Landing({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const [view, setView] = useState<View>({ kind: "loading" });
  const [leaving, setLeaving] = useState(false);
  const [welcome, setWelcome] = useState(false);

  useEffect(() => {
    setWelcome(takeWelcome(window.sessionStorage));
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setView({ kind: "loading" });
    const answer = await post("/api/vendor-service/getVendor");
    if (!answer.ok && answer.status === 401) {
      window.location.assign(`/${lang}/sign-in?r=ended`);
      return;
    }
    if (!answer.ok && (answer.status === 403 || answer.status === 404)) {
      setView({ kind: "no-store" });
      return;
    }
    const store = answer.ok ? readVendor(answer.body) : undefined;
    setView(store === undefined ? { kind: "failed" } : { kind: "ready", store });
  }, [lang]);

  useEffect(() => {
    void load();
  }, [load]);

  const signOut = async (): Promise<void> => {
    setLeaving(true);
    const answer = await post("/auth/sign-out");
    // Signed out here either way; say so honestly when the server could not end the session.
    window.location.assign(`/${lang}/sign-in?r=${answer.ok ? "out" : "out-local"}`);
  };

  const nav = (
    <SideNav
      header={
        <a className="vp-home" href={`/${lang}`}>
          <Wordmark />
        </a>
      }
      footer={
        <Button
          label={leaving ? t.signingOut : t.signOut}
          variant="ghost"
          size="lg"
          className="vp-full vp-nav-out"
          isLoading={leaving}
          onClick={() => {
            void signOut();
          }}
        />
      }
    >
      <SideNavItem label={t.navOrders} href={`/${lang}`} isSelected />
    </SideNav>
  );

  return (
    <AppShell sideNav={nav}>
      <div className="vp-page">
        {view.kind === "loading" ? <LoadingStore label={t.loading} /> : null}
        {view.kind === "failed" ? (
          <EmptyState
            className="vp-state"
            headingLevel={1}
            title={t.loadFailedTitle}
            description={t.loadFailedBody}
            icon={<Sketch name="unplugged" className="vp-state__art" />}
            actions={
              <Button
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
            title={t.noStoreTitle}
            description={fill(t.noStoreBody, { email: SUPPORT_EMAIL })}
            icon={<Sketch name="closed" className="vp-state__art" />}
          />
        ) : null}
        {view.kind === "ready" ? <Store lang={lang} store={view.store} welcome={welcome} /> : null}
      </div>
    </AppShell>
  );
}

/** Statuses that stop the store: shown in an ink region (ink = caution, the direction's L9). */
const CAUTION = new Set(["paused", "rejected", "closed"]);

function Store({
  lang,
  store,
  welcome,
}: {
  lang: Lang;
  store: StoreSummary;
  welcome: boolean;
}): ReactNode {
  const t = MESSAGES[lang];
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
        <Card className="vp-welcome" role="status">
          <Icon icon="success" size="lg" color="primary" className="vp-welcome__icon" aria-hidden />
          <span className="vp-welcome__text">
            <Text as="p" weight="semibold" className="vp-welcome__title">
              {t.welcomeTitle}
            </Text>
            <Text as="p" color="secondary" className="vp-welcome__body">
              {t.welcomeBody}
            </Text>
          </span>
        </Card>
      ) : null}
      <header className="vp-store" aria-labelledby="vp-title">
        <Text as="p" color="secondary" weight="medium" className="vp-kicker">
          {t.storeLabel}
        </Text>
        <Heading level={1} id="vp-title" className="vp-title vp-store__name">
          {store.name}
        </Heading>
        <p className="vp-store__status">
          <StatusDot variant={live ? "accent" : "neutral"} label={status} />
          <span>{status}</span>
          {store.city === undefined ? null : (
            <>
              <span aria-hidden="true" className="vp-store__sep">
                ·
              </span>
              <span>{store.city}</span>
            </>
          )}
        </p>
      </header>
      {caution ? (
        <HeyDovoTheme mode="dark">
          <Card className="vp-caution" role="status">
            <Text as="p" className="vp-caution__text">
              {fill(cautionBody, { email: SUPPORT_EMAIL })}
            </Text>
          </Card>
        </HeyDovoTheme>
      ) : null}
      {store.status === "under_review" || store.status === "applied" ? (
        <Text as="p" color="secondary" className="vp-note" role="status">
          {t.reviewBody}
        </Text>
      ) : null}
      <section className="vp-queue" aria-labelledby="vp-queue-title">
        <Heading level={2} id="vp-queue-title" className="vp-section-title">
          {t.queueTitle}
        </Heading>
        <EmptyState
          className="vp-empty"
          headingLevel={3}
          title={t.queueEmptyTitle}
          description={t.queueEmptyBody}
          icon={<Sketch name="bag" className="vp-empty__art" />}
        />
      </section>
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
