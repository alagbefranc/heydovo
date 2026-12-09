"use client";

import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Avatar } from "@astryxdesign/core/Avatar";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { MoreMenu } from "@astryxdesign/core/MoreMenu";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import {
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from "@astryxdesign/core/Table";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Thumbnail } from "@astryxdesign/core/Thumbnail";
import { Timestamp } from "@astryxdesign/core/Timestamp";
import { Toast } from "@astryxdesign/core/Toast";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { type Answer, post } from "../lib/client";
import { type Lang, MESSAGES, SUPPORT_EMAIL, fill } from "../lib/i18n";
import {
  ACTIVE_STATUSES,
  type Action,
  DECLINE_REASONS,
  DONE_STATUSES,
  type DeclineReason,
  TABS,
  type Tab as OrderTab,
  type VendorOrder,
  actionBody,
  actionPath,
  actionSlot,
  afterRefusal,
  actionsFor,
  canAct,
  minutesLeft,
  money,
  ordersHref,
  pickupCodeOf,
  readOrders,
  sortOrders,
  tabOf,
  todayStats,
} from "../lib/orders";
import { ORDERS_TEXT, orderErrorText, orderStatusText, viaText } from "../lib/orders-i18n";
import { type ObjectName, objectSrc } from "../lib/photos";
import { type Group, groupOf, portalOf, recallGroup } from "../lib/setup";
import { type StoreSummary, readVendor } from "../lib/vendor";
import { StudioObject } from "./PhotoSlot";
import { type Account, PortalShell } from "./PortalShell";

/** The inbox refreshes every 12 s while the page is visible (D-167 Q6: 10 to 15 s). */
export const POLL_MS = 12_000;
const LIST = "/api/order-booking-service/listVendorOrders";

type StoreView = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; store: StoreSummary };
type ListView = "loading" | "ready" | "failed";
type Dialogs =
  | { kind: "decline"; order: VendorOrder }
  | { kind: "ready"; order: VendorOrder }
  | { kind: "handOver"; order: VendorOrder };

const EMPTY_OBJECT: Readonly<Record<OrderTab, ObjectName>> = {
  new: "service-bell",
  progress: "checklist",
  ready: "grocery-bag",
  done: "receipt",
};

/**
 * The Orders page (D-198): the live inbox of an approved store (paused and closed stores read it),
 * the same orders Dovo texts the store about. The owner's pick of 2026-12-09: Shopify admin's warm
 * grey page with a totals card around Mangomint's sales table, the order in a panel beside it with
 * one next step pinned at its foot (a phone: the order full screen with Back). It polls `listVendorOrders` every 12 s while
 * visible, as a background call (the idle clock keeps its deadline). Actions go through the
 * gateway with one idempotency key per attempt, kept for a retry after a failure that may have
 * landed and dropped once answered. A refusal from the service is shown in words and the list
 * refreshed: the first action wins, by text or here (ALGORITHMS §14).
 */
export function OrdersPage({ lang }: { lang: Lang }): ReactNode {
  const t = ORDERS_TEXT[lang];
  const [storeView, setStoreView] = useState<StoreView>({ kind: "loading" });
  const [remembered, setRemembered] = useState<Group | undefined>(undefined);
  const [listView, setListView] = useState<ListView>("loading");
  const [stale, setStale] = useState(false);
  const [orders, setOrders] = useState<VendorOrder[]>([]);
  const [tab, setTab] = useState<OrderTab>("new");
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [dialog, setDialog] = useState<Dialogs | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const [toast, setToast] = useState<string | undefined>(undefined);
  const [now, setNow] = useState(() => Date.now());
  const [more, setMore] = useState(false);
  const keys = useRef(new Map<string, string>());
  const loaded = useRef(false);
  /** The latest list read: an older answer that lands after a newer one is dropped. */
  const reads = useRef(0);

  const ended = useCallback((): void => {
    window.location.assign(`/${lang}/sign-in?r=ended`);
  }, [lang]);

  useEffect(() => {
    setRemembered(recallGroup(window.localStorage));
    void (async () => {
      const answer = await post("/api/vendor-service/getVendor");
      if (!answer.ok && answer.status === 401) {
        ended();
        return;
      }
      const store = answer.ok ? readVendor(answer.body) : undefined;
      setStoreView(store === undefined ? { kind: "failed" } : { kind: "ready", store });
    })();
  }, [ended]);

  const store = storeView.kind === "ready" ? storeView.store : undefined;
  const group = store === undefined ? remembered : (groupOf(store.categories) ?? remembered);
  const menu = portalOf(group).menu;
  const href = ordersHref(lang, { status: store?.status, menu, kind: store?.kind });
  const allowed = store !== undefined && canAct(store.status);

  /** Both lists: what the store still handles, and the latest finished. */
  const refresh = useCallback(
    async (background: boolean): Promise<void> => {
      const ask = (status: readonly string[], limit: number): Promise<Answer> =>
        post(LIST, { status, page: { limit } }, { background });
      reads.current += 1;
      const read = reads.current;
      const [active, done] = await Promise.all([ask(ACTIVE_STATUSES, 50), ask(DONE_STATUSES, 25)]);
      if (read !== reads.current) return;
      if ((!active.ok && active.status === 401) || (!done.ok && done.status === 401)) {
        ended();
        return;
      }
      const a = active.ok ? readOrders(active.body) : undefined;
      const d = done.ok ? readOrders(done.body) : undefined;
      if (a === undefined || d === undefined) {
        // Keep what is on screen, saying so; with nothing yet, "try again".
        if (loaded.current) setStale(true);
        else setListView("failed");
        return;
      }
      loaded.current = true;
      setStale(false);
      setMore(a.nextCursor !== undefined);
      setOrders(sortOrders([...a.items, ...d.items]));
      setListView("ready");
      setNow(Date.now());
    },
    [ended],
  );

  // The live inbox: a first read, then every POLL_MS while the page is visible; at once on return.
  useEffect(() => {
    if (href === undefined) return;
    void refresh(false);
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = (): void => {
      timer ??= setInterval(() => {
        void refresh(true);
      }, POLL_MS);
    };
    const stop = (): void => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };
    const onVisibility = (): void => {
      if (document.hidden) stop();
      else {
        void refresh(true);
        start();
      }
    };
    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVisibility);
    const clock = setInterval(() => {
      setNow(Date.now());
    }, 15_000);
    return () => {
      stop();
      clearInterval(clock);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [href, refresh]);

  const act = async (
    action: Action,
    order: VendorOrder,
    extra: { reason?: DeclineReason; pickupCode?: string } = {},
  ): Promise<void> => {
    // One key per attempt: kept after a failure that may have landed, so the retry is the same
    // request; dropped once the service has answered.
    const slot = actionSlot(action, order.ref, extra);
    const key = keys.current.get(slot) ?? crypto.randomUUID();
    keys.current.set(slot, key);
    setBusy(true);
    setActionError(undefined);
    const answer = await post(actionPath(action), actionBody(action, order.ref, key, extra));
    setBusy(false);
    if (answer.ok) {
      keys.current.delete(slot);
      setDialog(undefined);
      setToast(fill(t[`done_${action}`], { ref: order.ref }));
      await refresh(false);
      return;
    }
    if (answer.status === 401) {
      ended();
      return;
    }
    const next = afterRefusal(answer.status, answer.code);
    if (!next.keepKey) keys.current.delete(slot);
    const text = next.unsure ? t.err_unsure : orderErrorText(lang, answer.code);
    if (next.close) {
      // The order moved on or left the list: the panel may change with the refresh, so the toast
      // carries the words.
      setDialog(undefined);
      setActionError(undefined);
      setToast(text);
    } else {
      setActionError(text);
    }
    if (next.refresh) await refresh(false);
  };

  const counts = Object.fromEntries(
    TABS.map((k) => [k, orders.filter((o) => tabOf(o.status) === k).length]),
  ) as Record<OrderTab, number>;
  const shown = orders.filter((o) => tabOf(o.status) === tab);
  const open = orders.find((o) => o.orderId === selected);

  const account: Account | undefined =
    store === undefined
      ? undefined
      : {
          name: store.name,
          place: store.city,
          state:
            store.status === "paused" || (store.status === "approved" && store.paused)
              ? "paused"
              : store.status === "approved"
                ? "open"
                : "notOpen",
        };

  // On a wide screen the panel stays open beside the list (Mangomint): the first order of the tab is
  // shown when none is chosen. On a phone the list is the page and a tap opens the order.
  const wide = useWide();
  const pick = (id: string | undefined): void => {
    setActionError(undefined);
    setSelected(id);
    // On a phone the order or the list replaces the page: start it at the top.
    if (!wide) window.scrollTo(0, 0);
  };
  const shownOpen = open;
  const panel = shownOpen ?? (wide ? shown[0] : undefined);
  const stats = todayStats(orders, now);

  /** The next step on an order: accept and a pickup's ready go at once, the rest ask first. */
  const start = (action: Action, order: VendorOrder): void => {
    setActionError(undefined);
    if (action === "accept") void act("accept", order);
    else if (action === "ready" && order.fulfilment === "pickup") void act("ready", order);
    else setDialog({ kind: action, order });
  };

  return (
    <PortalShell
      lang={lang}
      account={account}
      setup={undefined}
      menu={menu}
      mainHref={href}
      current="main"
    >
      <div
        className={
          panel !== undefined && !wide ? "vp-page vp-orders vp-orders--detail" : "vp-page vp-orders"
        }
      >
        <header className="vp-orders__head">
          <Heading level={1} className="vp-title">
            {t.title}
          </Heading>
          <Text as="p" color="secondary" className="vp-orders__lead">
            {t.lead}
          </Text>
        </header>

        {storeView.kind === "loading" || (href !== undefined && listView === "loading") ? (
          <ListLoading label={t.loading} />
        ) : null}

        {storeView.kind === "failed" || (href !== undefined && listView === "failed") ? (
          <EmptyState
            className="vp-state"
            headingLevel={2}
            icon={<StudioObject name="clock" />}
            title={t.failedTitle}
            description={t.failedBody}
            actions={
              <Button
                className="vp-btn vp-btn--secondary"
                label={t.tryAgain}
                variant="secondary"
                size="lg"
                onClick={() => {
                  window.location.reload();
                }}
              />
            }
          />
        ) : null}

        {store !== undefined && href === undefined ? (
          <EmptyState
            className="vp-state"
            headingLevel={2}
            icon={<StudioObject name="storefront" />}
            title={MESSAGES[lang].queueEmptyTitle}
            description={MESSAGES[lang].queueEmptyBody}
            actions={
              <Button
                className="vp-btn vp-btn--secondary"
                label={MESSAGES[lang].navHome}
                variant="secondary"
                size="lg"
                href={`/${lang}`}
              />
            }
          />
        ) : null}

        {href !== undefined && listView === "ready" ? (
          <>
            {allowed ? null : (
              <Banner
                className="vp-notice"
                role="status"
                status="info"
                title={fill(t.readOnly, { email: SUPPORT_EMAIL })}
              />
            )}
            {stale ? (
              <Banner className="vp-notice" role="status" status="info" title={t.stale} />
            ) : null}
            {more ? (
              <Banner className="vp-notice" role="status" status="info" title={t.more} />
            ) : null}

            <section className="vp-stats" aria-label={t.statsLabel}>
              <Stat label={t.statOrders} value={String(stats.orders)} />
              <Stat label={t.statItems} value={String(stats.items)} />
              <Stat
                label={t.statSales}
                value={money(stats.salesCents, lang)}
                hint={t.statSalesHint}
              />
            </section>

            <div
              className={
                panel === undefined ? "vp-orders__body vp-orders__body--solo" : "vp-orders__body"
              }
            >
              <section className="vp-orders__list" aria-label={t.listLabel}>
                <TabList
                  className="vp-orders__tabs"
                  aria-label={t.tabsLabel}
                  role="tablist"
                  value={tab}
                  onChange={(value) => {
                    setTab(value as OrderTab);
                    pick(undefined);
                  }}
                  layout="hug"
                  overflow="auto"
                  size="md"
                >
                  {TABS.map((k) => (
                    <Tab
                      key={k}
                      value={k}
                      label={t[`tab_${k}`]}
                      panelId="vp-orders-panel"
                      endContent={
                        k === "done" || counts[k] === 0 ? undefined : (
                          <span className="vp-orders__count">
                            {counts[k]}
                            <VisuallyHidden>{` ${t.countSuffix}`}</VisuallyHidden>
                          </span>
                        )
                      }
                    />
                  ))}
                </TabList>
                <div id="vp-orders-panel" role="tabpanel" aria-label={t[`tab_${tab}`]}>
                  {shown.length === 0 ? (
                    <EmptyState
                      className="vp-empty"
                      headingLevel={2}
                      icon={
                        <StudioObject
                          name={
                            tab === "ready" && portalOf(group).niche === "food"
                              ? "takeout-bag"
                              : EMPTY_OBJECT[tab]
                          }
                        />
                      }
                      title={t[`empty_${tab}_title`]}
                      description={t[`empty_${tab}_body`]}
                    />
                  ) : (
                    <OrderTable
                      lang={lang}
                      orders={shown}
                      now={now}
                      selected={panel?.orderId}
                      onOpen={(order) => {
                        pick(order.orderId);
                      }}
                    />
                  )}
                </div>
              </section>

              {panel === undefined ? null : (
                <OrderPanel
                  lang={lang}
                  order={panel}
                  niche={portalOf(group).niche}
                  now={now}
                  allowed={allowed}
                  busy={busy}
                  error={dialog === undefined ? actionError : undefined}
                  onBack={() => {
                    pick(undefined);
                  }}
                  onAction={(action) => {
                    start(action, panel);
                  }}
                />
              )}
            </div>
          </>
        ) : null}
      </div>

      {dialog?.kind === "decline" ? (
        <DeclineDialog
          lang={lang}
          order={dialog.order}
          busy={busy}
          error={actionError}
          onClose={() => {
            setDialog(undefined);
            setActionError(undefined);
          }}
          onDecline={(reason) => {
            void act("decline", dialog.order, { reason });
          }}
        />
      ) : null}

      {dialog?.kind === "ready" ? (
        <AlertDialog
          isOpen
          onOpenChange={(isOpen) => {
            if (!isOpen) {
              setDialog(undefined);
              setActionError(undefined);
            }
          }}
          title={fill(t.readyDeliveryTitle, { ref: dialog.order.ref })}
          description={actionError ?? t.readyDeliveryBody}
          actionLabel={t.readyDeliveryConfirm}
          actionVariant="primary"
          cancelLabel={t.notYet}
          isActionLoading={busy}
          onAction={() => act("ready", dialog.order)}
        />
      ) : null}

      {dialog?.kind === "handOver" ? (
        <HandOverDialog
          lang={lang}
          order={dialog.order}
          busy={busy}
          error={actionError}
          onClose={() => {
            setDialog(undefined);
            setActionError(undefined);
          }}
          onHandOver={(pickupCode) => {
            void act("handOver", dialog.order, { pickupCode });
          }}
        />
      ) : null}

      {toast === undefined ? null : (
        <div className="vp-toast vp-toast--over-bar">
          {/* Keyed by its words: each message gets its own timer, so the timer of a toast still
              showing never hides the next action's. */}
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
    </PortalShell>
  );
}

function itemCount(lang: Lang, order: VendorOrder): string {
  const t = ORDERS_TEXT[lang];
  const count = order.items.reduce((sum, i) => sum + i.qty, 0);
  return count === 1 ? t.itemCountOne : fill(t.itemCount, { count: String(count) });
}

/** Wide enough for the list and the panel side by side (portal.css's 1024 px). */
function useWide(): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 1024px)");
    setWide(query.matches);
    const onChange = (): void => {
      setWide(query.matches);
    };
    query.addEventListener("change", onChange);
    return () => {
      query.removeEventListener("change", onChange);
    };
  }, []);
  return wide;
}

/** One total in the strip (Shopify admin's home): the label small, the figure large. */
function Stat({ label, value, hint }: { label: string; value: string; hint?: string }): ReactNode {
  return (
    <div className="vp-stat">
      <Text as="span" color="secondary" className="vp-stat__label">
        {label}
      </Text>
      <Text as="span" weight="semibold" className="vp-stat__value">
        {value}
      </Text>
      {hint === undefined ? null : (
        <Text as="span" color="secondary" className="vp-stat__hint">
          {hint}
        </Text>
      )}
    </div>
  );
}

const BACK = (
  <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" className="vp-glyph">
    <path d="M12.5 4.5 7 10l5.5 5.5" />
  </svg>
);
const PICKUP = (
  <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" className="vp-glyph">
    <path d="M5 7h10l-1 9H6L5 7ZM7.5 7V5.5a2.5 2.5 0 0 1 5 0V7" />
  </svg>
);
const DELIVERY = (
  <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" className="vp-glyph">
    <path d="M2.5 5.5h9v8h-9zM11.5 8.5h3l3 3v2h-6M6 15.5a1.5 1.5 0 1 1 0-.01M14.5 15.5a1.5 1.5 0 1 1 0-.01" />
  </svg>
);

function FulfilmentBadge({ lang, order }: { lang: Lang; order: VendorOrder }): ReactNode {
  const t = ORDERS_TEXT[lang];
  return (
    <Badge
      className="vp-badge"
      icon={order.fulfilment === "pickup" ? PICKUP : DELIVERY}
      label={order.fulfilment === "pickup" ? t.pickup : t.delivery}
    />
  );
}

/** Status as a dot and a word (Mangomint); a new order's dot is ink, the one state that waits. */
function StatusText({ lang, order }: { lang: Lang; order: VendorOrder }): ReactNode {
  return (
    <span className="vp-status">
      <StatusDot
        variant={order.status === "CONFIRMED" ? "accent" : "neutral"}
        label=""
        aria-hidden
      />
      {orderStatusText(lang, order.status)}
    </span>
  );
}

/** The time left to accept, as an ink chip: the one thing on the row that asks for the store. */
function DueChip({ lang, order, now }: { lang: Lang; order: VendorOrder; now: number }): ReactNode {
  if (order.status !== "CONFIRMED" || order.acceptDeadline === undefined) return null;
  return (
    <Badge className="vp-badge vp-badge--next" label={dueText(lang, order.acceptDeadline, now)} />
  );
}

/**
 * The orders as a table (Mangomint's sales list): order and time, status, pickup or delivery,
 * customer, items, the time to accept on a new order, and the total right. The order's number is
 * the row's button (keyboard and screen reader); a click anywhere on the row does the same.
 */
function OrderTable({
  lang,
  orders,
  now,
  selected,
  onOpen,
}: {
  lang: Lang;
  orders: readonly VendorOrder[];
  now: number;
  selected: string | undefined;
  onOpen: (order: VendorOrder) => void;
}): ReactNode {
  const t = ORDERS_TEXT[lang];
  return (
    <Table className="vp-table" density="balanced" dividers="rows" hasHover>
      <TableHeader>
        <TableRow isHeaderRow>
          <TableHeaderCell scope="col">{t.colOrder}</TableHeaderCell>
          <TableHeaderCell scope="col">{t.colStatus}</TableHeaderCell>
          <TableHeaderCell scope="col" className="vp-col--wide">
            {t.colCustomer}
          </TableHeaderCell>
          <TableHeaderCell scope="col" className="vp-col--wide">
            {t.colFulfilment}
          </TableHeaderCell>
          <TableHeaderCell scope="col" className="vp-col--wide">
            {t.colItems}
          </TableHeaderCell>
          <TableHeaderCell scope="col" className="vp-col--end">
            {t.colTotal}
          </TableHeaderCell>
        </TableRow>
      </TableHeader>
      <TableBody>
        {orders.map((order) => {
          const isOpen = order.orderId === selected;
          return (
            <TableRow
              key={order.orderId}
              className={isOpen ? "vp-row is-selected" : "vp-row"}
              aria-current={isOpen ? "true" : undefined}
              onClick={() => {
                onOpen(order);
              }}
            >
              <TableCell>
                <button
                  type="button"
                  className="vp-row__open"
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpen(order);
                  }}
                >
                  <span className="vp-row__ref">{order.ref}</span>
                  <span className="vp-row__time">
                    <Timestamp value={order.createdAt} format="time" type="inherit" />
                  </span>
                </button>
              </TableCell>
              <TableCell>
                <span
                  className={
                    order.status === "CONFIRMED" && order.acceptDeadline !== undefined
                      ? "vp-row__state vp-row__state--due"
                      : "vp-row__state"
                  }
                >
                  <StatusText lang={lang} order={order} />
                  <DueChip lang={lang} order={order} now={now} />
                </span>
                <span className="vp-row__phone">
                  {order.firstName ?? t.customer} · {itemCount(lang, order)} ·{" "}
                  {order.fulfilment === "pickup" ? t.pickup : t.delivery}
                </span>
              </TableCell>
              <TableCell className="vp-col--wide">
                <span className="vp-who">
                  <Avatar
                    className="vp-who__avatar"
                    name={order.firstName ?? t.customer}
                    size={32}
                  />
                  {order.firstName ?? t.customer}
                </span>
              </TableCell>
              <TableCell className="vp-col--wide">
                <FulfilmentBadge lang={lang} order={order} />
              </TableCell>
              <TableCell className="vp-col--wide">{itemCount(lang, order)}</TableCell>
              <TableCell className="vp-col--end">
                <span className="vp-money">{money(order.subtotalCents, lang)}</span>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

function dueText(lang: Lang, deadline: string, now: number): string {
  const t = ORDERS_TEXT[lang];
  const minutes = minutesLeft(deadline, now);
  return minutes <= 0 ? t.timeUp : fill(t.acceptWithin, { minutes: String(minutes) });
}

/**
 * The order beside the list (Mangomint's side panel; on a phone the whole screen with Back):
 * the customer, the status with pickup or delivery (Shopify's round status header), the items with
 * their quantity on the picture's corner, the subtotal, the details, and the next step pinned at the
 * foot; Decline, the second action, in the "More" menu.
 */
function OrderPanel({
  lang,
  order,
  niche,
  now,
  allowed,
  busy,
  error,
  onBack,
  onAction,
}: {
  lang: Lang;
  order: VendorOrder;
  niche: string | undefined;
  now: number;
  allowed: boolean;
  busy: boolean;
  error: string | undefined;
  onBack: () => void;
  onAction: (action: Action) => void;
}): ReactNode {
  const t = ORDERS_TEXT[lang];
  const actions = actionsFor(order, allowed);
  const [main, ...rest] = actions;
  const tab = tabOf(order.status);
  const title = fill(t.orderTitle, { ref: order.ref });
  const picture = objectSrc(niche === "food" ? "takeout-bag" : "grocery-bag");
  return (
    <section className="vp-panel" aria-labelledby="vp-panel-title">
      <header className="vp-panel__head">
        <Button
          className="vp-panel__back"
          label={t.back}
          variant="ghost"
          size="md"
          icon={BACK}
          isIconOnly
          onClick={onBack}
        />
        <Heading level={2} id="vp-panel-title" className="vp-panel__title">
          {title}
        </Heading>
        {rest.length === 0 ? null : (
          <MoreMenu
            label={t.moreActions}
            items={rest.map((action) => ({
              label: t[action],
              onClick: () => {
                onAction(action);
              },
              isDisabled: busy,
            }))}
          />
        )}
      </header>

      <div className="vp-panel__body">
        {error === undefined ? null : (
          <Banner className="vp-notice" role="alert" status="error" title={error} />
        )}

        <div className="vp-who vp-who--large">
          <Avatar className="vp-who__avatar" name={order.firstName ?? t.customer} size={40} />
          <span className="vp-who__text">
            <Text as="span" weight="semibold">
              {order.firstName ?? t.customer}
            </Text>
            <Text as="span" color="secondary" className="vp-who__meta">
              {itemCount(lang, order)}
            </Text>
          </span>
        </div>

        <div className="vp-panel__state">
          <StatusText lang={lang} order={order} />
          <FulfilmentBadge lang={lang} order={order} />
          <DueChip lang={lang} order={order} now={now} />
        </div>

        <section aria-labelledby="vp-panel-items" className="vp-panel__section">
          <Heading level={3} id="vp-panel-items" className="vp-panel__heading">
            {t.items}
          </Heading>
          <ul className="vp-lines">
            {order.items.map((item, i) => (
              <li key={`${String(i)}-${item.name}`} className="vp-line">
                <span className="vp-line__pic">
                  <Thumbnail src={picture} alt="" label={item.name} />
                  <span className="vp-line__qty" aria-hidden="true">
                    {item.qty}
                  </span>
                </span>
                <span className="vp-line__name">
                  {item.name}
                  <VisuallyHidden>{`, ${fill(t.qtyLabel, { qty: String(item.qty) })}`}</VisuallyHidden>
                </span>
              </li>
            ))}
          </ul>
          <div className="vp-panel__total">
            <Text as="span" weight="semibold">
              {t.subtotal}
            </Text>
            <Text as="span" weight="semibold" className="vp-money">
              {money(order.subtotalCents, lang)}
            </Text>
          </div>
          <Text as="p" color="secondary" className="vp-panel__note">
            {t.subtotalNote}
          </Text>
        </section>

        <section aria-labelledby="vp-panel-details" className="vp-panel__section">
          <Heading level={3} id="vp-panel-details" className="vp-panel__heading">
            {t.details}
          </Heading>
          <MetadataList columns="single" label={{ position: "start" }}>
            <MetadataListItem label={t.placedAt}>
              <Timestamp value={order.createdAt} format="date_time" type="inherit" />
            </MetadataListItem>
            {order.readyAt === undefined ? null : (
              <MetadataListItem label={t.readyAtLabel}>
                <Timestamp value={order.readyAt} format="time" type="inherit" />
              </MetadataListItem>
            )}
            {order.lastAction === undefined ? null : (
              <MetadataListItem label={t.lastAction}>
                {fill(t.lastActionLine, {
                  status: orderStatusText(lang, order.lastAction.status),
                  via: viaText(lang, order.lastAction.via),
                })}{" "}
                · <Timestamp value={order.lastAction.at} format="time" type="inherit" />
              </MetadataListItem>
            )}
          </MetadataList>
        </section>

        {main === undefined ? (
          <Text as="p" color="secondary" className="vp-panel__note">
            {!allowed && tab !== "done"
              ? fill(t.readOnly, { email: SUPPORT_EMAIL })
              : tab === "done"
                ? t.doneNote
                : t.courierNote}
          </Text>
        ) : null}
      </div>

      {main === undefined ? null : (
        <footer className="vp-panel__foot">
          <Button
            className="vp-btn"
            label={t[main]}
            variant="primary"
            size="lg"
            isLoading={busy}
            onClick={() => {
              onAction(main);
            }}
          />
        </footer>
      )}
    </section>
  );
}

/** Decline with a reason (VENDOR_PORTAL screen 4, GlossGenius's centred confirm with radio rows). */
function DeclineDialog({
  lang,
  order,
  busy,
  error,
  onClose,
  onDecline,
}: {
  lang: Lang;
  order: VendorOrder;
  busy: boolean;
  error: string | undefined;
  onClose: () => void;
  onDecline: (reason: DeclineReason) => void;
}): ReactNode {
  const t = ORDERS_TEXT[lang];
  const [reason, setReason] = useState<DeclineReason | "">("");
  const [missing, setMissing] = useState(false);
  const title = fill(t.declineTitle, { ref: order.ref });
  return (
    <Dialog
      isOpen
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
      purpose="form"
      width={480}
      aria-label={title}
    >
      <Layout
        header={
          <DialogHeader
            title={title}
            onOpenChange={() => {
              onClose();
            }}
          />
        }
        content={
          <LayoutContent>
            <div className="vp-dialog__body">
              <Text as="p" color="secondary">
                {order.firstName === undefined
                  ? t.declineBodyNoName
                  : fill(t.declineBody, { name: order.firstName })}
              </Text>
              {error === undefined ? null : (
                <Banner className="vp-notice" role="alert" status="error" title={error} />
              )}
              <RadioList
                label={t.declineReason}
                value={reason}
                onChange={(value) => {
                  setReason(value as DeclineReason);
                  setMissing(false);
                }}
                isRequired
                {...(missing ? { status: { type: "error", message: t.chooseReason } } : {})}
              >
                {DECLINE_REASONS.map((r) => (
                  <RadioListItem key={r} value={r} label={t[`reason_${r}`]} />
                ))}
              </RadioList>
            </div>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <div className="vp-dialog__actions">
              <Button
                className="vp-btn vp-btn--secondary"
                label={t.keepOrder}
                variant="secondary"
                size="lg"
                isDisabled={busy}
                onClick={onClose}
              />
              <Button
                className="vp-btn"
                label={t.declineConfirm}
                variant="primary"
                size="lg"
                isLoading={busy}
                onClick={() => {
                  if (reason === "") setMissing(true);
                  else onDecline(reason);
                }}
              />
            </div>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}

/** Hand-over: the customer's code, read at the counter (VENDOR_PORTAL screen 6). */
function HandOverDialog({
  lang,
  order,
  busy,
  error,
  onClose,
  onHandOver,
}: {
  lang: Lang;
  order: VendorOrder;
  busy: boolean;
  error: string | undefined;
  onClose: () => void;
  onHandOver: (code: string) => void;
}): ReactNode {
  const t = ORDERS_TEXT[lang];
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  const title = fill(t.handOverTitle, { ref: order.ref });
  const submit = (): void => {
    if (busy) return;
    const code = pickupCodeOf(value);
    if (code === undefined) setInvalid(true);
    else onHandOver(code);
  };
  const message = invalid ? t.pickupCodeInvalid : error;
  return (
    <Dialog
      isOpen
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
      purpose="form"
      width={440}
      aria-label={title}
    >
      <Layout
        header={
          <DialogHeader
            title={title}
            onOpenChange={() => {
              onClose();
            }}
          />
        }
        content={
          <LayoutContent>
            <div className="vp-dialog__body">
              <Text as="p" color="secondary">
                {t.handOverBody}
              </Text>
              <TextInput
                label={t.pickupCode}
                description={t.pickupCodeHint}
                value={value}
                onChange={(next) => {
                  setValue(next);
                  setInvalid(false);
                }}
                onEnter={submit}
                autoComplete="off"
                autoCapitalize="characters"
                hasAutoCorrect={false}
                hasSpellCheck={false}
                hasAutoFocus
                size="lg"
                {...(message === undefined ? {} : { status: { type: "error", message } })}
                statusVariant="detached"
              />
            </div>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <div className="vp-dialog__actions">
              <Button
                className="vp-btn vp-btn--secondary"
                label={t.cancel}
                variant="secondary"
                size="lg"
                isDisabled={busy}
                onClick={onClose}
              />
              <Button
                className="vp-btn"
                label={t.handOverConfirm}
                variant="primary"
                size="lg"
                isLoading={busy}
                onClick={submit}
              />
            </div>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}

/** Loading: three rows' shape in grey, drawn once mounted (Skeleton sizes are inline styles). */
function ListLoading({ label }: { label: string }): ReactNode {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  return (
    <div className="vp-loading" role="status">
      <VisuallyHidden>{label}</VisuallyHidden>
      {mounted ? (
        <div aria-hidden="true" className="vp-orders__skeleton">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="vp-sk vp-sk--row" index={i} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
