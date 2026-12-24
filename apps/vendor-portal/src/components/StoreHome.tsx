"use client";

import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Link } from "@astryxdesign/core/Link";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Toast } from "@astryxdesign/core/Toast";
import { HeyDovoTheme } from "@heydovo/ui";
import { type ReactNode, useEffect, useState } from "react";

import { catalogueWords } from "../lib/catalogue-i18n";
import { post } from "../lib/client";
import {
  type Earnings,
  dayText,
  homeOrders,
  newOrders,
  readEarnings,
  weekPeriod,
  zoneOf,
} from "../lib/home";
import { type Lang, MESSAGES, SUPPORT_EMAIL, fill, statusText } from "../lib/i18n";
import { type VendorOrder, money, tabOf } from "../lib/orders";
import { ORDERS_TEXT, itemCount, orderStatusText } from "../lib/orders-i18n";
import { GROUP_OBJECT, objectSrc } from "../lib/photos";
import { type Group, portalOf } from "../lib/setup";
import type { StoreSummary } from "../lib/vendor";
import { BookingsSoon } from "./GetStarted";
import { StudioObject } from "./PhotoSlot";
import type { LiveOrders } from "./useOrders";

type Week =
  | { kind: "loading" }
  | { kind: "failed" }
  /** Staff: the figures and the pause are the owner's and managers' only. */
  | { kind: "staff" }
  | { kind: "ready"; earnings: Earnings };

/**
 * Home once open (D-208, Understory's dashboard): the headline is what waits for the store, with
 * the one lime button for it; then today's orders beside the week's money, adding a product (D-210)
 * and the store's pause. Only what the backend serves is here: changing hours comes with its page.
 */
export function StoreHome({
  lang,
  store,
  group,
  ordersAt,
  catalogueAt,
  live,
  onReread,
  onPaused,
  onEnded,
}: {
  lang: Lang;
  store: StoreSummary;
  group: Group | undefined;
  /** The Orders page's address; undefined while it is not open for this store. */
  ordersAt: string | undefined;
  /** Its list's address (Products, Menu, Services); undefined while it may not read it. */
  catalogueAt: string | undefined;
  live: LiveOrders;
  /** Reads the store again and shows it as it is now; undefined when it could not. */
  onReread: () => Promise<StoreSummary | undefined>;
  onPaused: (paused: boolean) => void;
  onEnded: () => void;
}): ReactNode {
  const t = MESSAGES[lang];
  const approved = store.status === "approved";
  const { bookingsSoon } = portalOf(group);
  const zone = zoneOf(store);
  const week = useWeek(approved && !bookingsSoon, zone, onEnded);
  const pause = usePause(lang, store, { onReread, onPaused, onEnded });
  const waiting = newOrders(live.orders);
  const toAccept = approved && ordersAt !== undefined && waiting > 0;
  // Only the owner is told apart: the figures' 403 is what says "staff". While the figures cannot be
  // read the pause stays, so an outage there never keeps an owner from it (staff are refused).
  const manages =
    approved &&
    (week.kind === "ready" || week.kind === "failed") &&
    store.places === 1 &&
    store.place !== undefined;
  const beside = approved && week.kind !== "staff";

  // Bookings are not open yet, so there are no figures to tell staff by: the page itself does.
  const adds =
    catalogueAt !== undefined &&
    (bookingsSoon || week.kind === "ready" || week.kind === "failed") ? (
      <Button
        className="vp-act"
        variant="ghost"
        label={catalogueWords(lang, store.kind, portalOf(group).niche).add}
        icon={
          <img src={objectSrc(GROUP_OBJECT[group ?? "grocer"])} alt="" width={64} height={64} />
        }
        href={`${catalogueAt}#add`}
      />
    ) : null;

  const headline = !approved
    ? statusText(lang, store.status)
    : toAccept
      ? waiting === 1
        ? t.home_new_one
        : fill(t.home_new, { count: String(waiting) })
      : store.paused
        ? t.home_paused
        : bookingsSoon || ordersAt === undefined || live.view !== "ready"
          ? fill(t.homeWelcomeName, { name: store.name })
          : t.home_none;

  return (
    <>
      <header className="vp-hello">
        <div aria-live="polite">
          <Heading level={1} id="vp-title" className="vp-title vp-page__title">
            {headline}
          </Heading>
          <Text as="p" color="secondary" className="vp-hello__day">
            {dayText(store.place?.timezone, live.now, lang)}
          </Text>
        </div>
        {toAccept ? (
          <Button className="vp-btn" label={t.seeNew} variant="primary" size="lg" href={ordersAt} />
        ) : approved && store.paused && manages ? (
          <Button
            className="vp-btn"
            label={t.resume}
            variant="primary"
            size="lg"
            isLoading={pause.busy}
            onClick={pause.resume}
          />
        ) : null}
      </header>

      {store.status === "paused" || store.status === "closed" ? (
        <HeyDovoTheme mode="dark">
          <Banner
            className="vp-caution"
            role="status"
            status="warning"
            title={fill(store.status === "paused" ? t.pausedBody : t.closedBody, {
              email: SUPPORT_EMAIL,
            })}
          />
        </HeyDovoTheme>
      ) : null}
      {bookingsSoon ? <BookingsSoon lang={lang} /> : null}
      {bookingsSoon ? adds : null}

      {bookingsSoon ? null : (
        <div className={beside ? "vp-home-grid vp-home-grid--two" : "vp-home-grid"}>
          <Today lang={lang} group={group} ordersAt={ordersAt} live={live} zone={zone} />
          {beside ? (
            <div className="vp-home-side">
              <WeekCard lang={lang} week={week} />
              {adds}
              {/* While paused, the lime button above ends it; when orders wait that place is theirs. */}
              {manages && (!store.paused || toAccept) ? (
                <Button
                  className="vp-act"
                  variant="ghost"
                  label={store.paused ? t.resume : t.pause}
                  icon={<img src={objectSrc("sign")} alt="" width={64} height={64} />}
                  isLoading={store.paused && pause.busy}
                  onClick={store.paused ? pause.resume : pause.ask}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      )}
      {pause.ui}
    </>
  );
}

/** Today's orders: each row opens its order on the Orders page. */
function Today({
  lang,
  group,
  ordersAt,
  live,
  zone,
}: {
  lang: Lang;
  group: Group | undefined;
  ordersAt: string | undefined;
  live: LiveOrders;
  zone: string;
}): ReactNode {
  const t = MESSAGES[lang];
  const o = ORDERS_TEXT[lang];
  const rows = homeOrders(live.orders, live.now, zone);
  const bag = (
    <StudioObject name={portalOf(group).niche === "food" ? "takeout-bag" : "grocery-bag"} />
  );
  return (
    <Card className="vp-card" role="region" aria-labelledby="vp-today-title">
      <div className="vp-card__head">
        <Heading level={2} id="vp-today-title" className="vp-card__title">
          {t.today}
        </Heading>
        {ordersAt === undefined ? null : (
          <Link className="vp-link" href={ordersAt} hasUnderline>
            {t.allOrders}
          </Link>
        )}
      </div>
      {live.stale ? (
        <Banner className="vp-notice" role="status" status="info" title={o.stale} />
      ) : null}
      {ordersAt === undefined ? (
        <EmptyState
          className="vp-empty"
          headingLevel={3}
          icon={bag}
          title={t.queueEmptyTitle}
          description={t.queueEmptyBody}
        />
      ) : live.view === "loading" ? (
        <Text as="p" color="secondary" role="status" className="vp-card__body">
          {o.loading}
        </Text>
      ) : live.view === "failed" ? (
        <EmptyState
          className="vp-empty"
          headingLevel={3}
          title={o.failedTitle}
          description={o.failedBody}
          actions={
            <Button
              className="vp-btn vp-btn--secondary"
              label={o.tryAgain}
              variant="secondary"
              size="lg"
              onClick={() => {
                void live.refresh(false);
              }}
            />
          }
        />
      ) : rows.length === 0 ? (
        <EmptyState
          className="vp-empty"
          headingLevel={3}
          icon={bag}
          title={t.todayEmpty}
          description={o.empty_new_body}
        />
      ) : (
        <List className="vp-rows" edge="flush" aria-labelledby="vp-today-title">
          {rows.map((order) => (
            <OrderLine
              key={order.orderId}
              lang={lang}
              order={order}
              href={`${ordersAt}#${order.ref}`}
            />
          ))}
        </List>
      )}
    </Card>
  );
}

function OrderLine({
  lang,
  order,
  href,
}: {
  lang: Lang;
  order: VendorOrder;
  href: string;
}): ReactNode {
  const o = ORDERS_TEXT[lang];
  const isNew = tabOf(order.status) === "new";
  return (
    <ListItem
      className="vp-order"
      href={href}
      label={order.firstName ?? order.ref}
      description={`${itemCount(lang, order)}, ${(order.fulfilment === "pickup" ? o.pickup : o.delivery).toLowerCase()}`}
      endContent={
        <span className="vp-order__end">
          <span className="vp-order__sum">{money(order.subtotalCents, lang)}</span>
          <Badge
            className={isNew ? "vp-badge vp-badge--next" : "vp-badge"}
            label={orderStatusText(lang, order.status)}
          />
        </span>
      }
    />
  );
}

function WeekCard({ lang, week }: { lang: Lang; week: Week }): ReactNode {
  const t = MESSAGES[lang];
  return (
    <Card className="vp-card" role="region" aria-labelledby="vp-week-title">
      <Heading level={2} id="vp-week-title" className="vp-card__title">
        {t.week}
      </Heading>
      {week.kind === "loading" ? (
        // On the client only (the page's own reads came first): Skeleton writes a style attribute.
        <div aria-hidden="true" className="vp-week__shape">
          <Skeleton className="vp-sk vp-sk--title" />
          <Skeleton className="vp-sk vp-sk--line" index={1} />
        </div>
      ) : week.kind !== "ready" ? (
        <Text as="p" color="secondary" className="vp-card__body">
          {t.weekFailed}
        </Text>
      ) : (
        <>
          <Text as="p" className="vp-week__sum">
            {money(week.earnings.salesCents, lang)}
          </Text>
          <Text as="p" color="secondary" className="vp-week__note">
            {t.weekSales}
          </Text>
          <MetadataList className="vp-week__rows">
            {week.earnings.taxCents === 0 ? null : (
              <MetadataListItem label={t.weekTax}>
                {money(week.earnings.taxCents, lang)}
              </MetadataListItem>
            )}
            <MetadataListItem label={t.weekFee}>
              {money(-week.earnings.feeCents, lang)}
            </MetadataListItem>
            {week.earnings.refundsCents === 0 ? null : (
              <MetadataListItem label={t.weekRefunds}>
                {money(-week.earnings.refundsCents, lang)}
              </MetadataListItem>
            )}
            <MetadataListItem className="vp-week__earned" label={t.weekEarned}>
              {money(week.earnings.earnedCents, lang)}
            </MetadataListItem>
          </MetadataList>
        </>
      )}
    </Card>
  );
}

/** The week's figures (wallet `getVendorEarnings`), read once: they move when an order is charged. */
function useWeek(on: boolean, zone: string, onEnded: () => void): Week {
  const [week, setWeek] = useState<Week>({ kind: "loading" });
  useEffect(() => {
    if (!on) return;
    let live = true;
    void post(
      "/api/wallet-payments-service/getVendorEarnings",
      { period: weekPeriod(zone, Date.now()) },
      { background: true },
    ).then((answer) => {
      if (!live) return;
      if (answer.ok) {
        const earnings = readEarnings(answer.body);
        setWeek(earnings === undefined ? { kind: "failed" } : { kind: "ready", earnings });
      } else if (answer.status === 401) onEnded();
      else setWeek({ kind: answer.status === 403 ? "staff" : "failed" });
    });
    return () => {
      live = false;
    };
  }, [on, zone, onEnded]);
  return week;
}

/**
 * Pause and take orders again (vendor-service, owner and manager): the pause asks first, since it
 * stops the store's orders. When the answer is a refusal, or never came, the store is read again and
 * shows as it is: paused after all, or stopped by Hey Dovo meanwhile. Each press is its own request
 * (its own idempotency key): it sets a state, so a repeat changes nothing, while a kept key would
 * bring back its old answer after the store was paused or opened again by text.
 */
function usePause(
  lang: Lang,
  store: StoreSummary,
  {
    onReread,
    onPaused,
    onEnded,
  }: {
    onReread: () => Promise<StoreSummary | undefined>;
    onPaused: (paused: boolean) => void;
    onEnded: () => void;
  },
): { busy: boolean; ask: () => void; resume: () => void; ui: ReactNode } {
  const t = MESSAGES[lang];
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [toast, setToast] = useState<string | undefined>(undefined);

  const send = async (method: "pauseLocation" | "resumeLocation"): Promise<void> => {
    if (store.place === undefined) return;
    const wanted = method === "pauseLocation";
    setBusy(true);
    setError(undefined);
    const answer = await post(`/api/vendor-service/${method}`, {
      locationId: store.place.id,
      idempotencyKey: crypto.randomUUID(),
    });
    if (!answer.ok && answer.status === 401) {
      onEnded();
      return;
    }
    const now = answer.ok ? undefined : await onReread();
    setBusy(false);
    if (now !== undefined && now.status !== "approved") {
      // Hey Dovo stopped the store meanwhile: the page now says so itself.
      setAsking(false);
      return;
    }
    if (answer.ok || now?.paused === wanted) {
      setAsking(false);
      setToast(wanted ? t.pausedToast : t.resumedToast);
      onPaused(wanted);
      return;
    }
    const text = answer.status === 403 ? t.pauseRefused : t.pauseUnsure;
    if (wanted) setError(text);
    else setToast(text);
  };

  return {
    busy,
    ask: () => {
      setError(undefined);
      setAsking(true);
    },
    resume: () => {
      void send("resumeLocation");
    },
    ui: (
      <>
        {asking ? (
          <AlertDialog
            isOpen
            onOpenChange={(isOpen) => {
              if (!isOpen) setAsking(false);
            }}
            title={t.pauseTitle}
            description={error ?? t.pauseBody}
            actionLabel={t.pauseConfirm}
            actionVariant="primary"
            cancelLabel={t.pauseCancel}
            isActionLoading={busy}
            onAction={() => send("pauseLocation")}
          />
        ) : null}
        {toast === undefined ? null : (
          <div className="vp-toast vp-toast--over-bar">
            <Toast
              key={toast}
              type="info"
              body={toast}
              isAutoHide
              autoHideDuration={6000}
              onDismiss={() => {
                setToast(undefined);
              }}
            />
          </div>
        )}
      </>
    ),
  };
}
