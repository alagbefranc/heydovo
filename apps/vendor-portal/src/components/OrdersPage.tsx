"use client";

import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Drawer, DrawerHeader } from "@astryxdesign/core/Drawer";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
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
} from "../lib/orders";
import { ORDERS_TEXT, orderErrorText, orderStatusText, viaText } from "../lib/orders-i18n";
import type { ObjectName } from "../lib/photos";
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
 * the same orders Dovo texts the store about. Shopify's order list and detail (status tabs, a dated
 * row with the total right; items then one full-width next step), GlossGenius's right drawer with
 * its action bar and centred confirm, Instagram's single next step per state
 * (docs/design/VENDOR_PORTAL_GLOSSGENIUS.md §1 C). It polls `listVendorOrders` every 12 s while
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
      // The order moved on or left the list: the drawer may close with the refresh, so the toast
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

  return (
    <PortalShell
      lang={lang}
      account={account}
      setup={undefined}
      menu={menu}
      mainHref={href}
      current="main"
    >
      <div className="vp-page vp-orders">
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
            <TabList
              className="vp-orders__tabs"
              aria-label={t.tabsLabel}
              role="tablist"
              value={tab}
              onChange={(value) => {
                setTab(value as OrderTab);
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
                <List className="vp-orders__list" aria-label={t.listLabel} hasDividers>
                  {shown.map((order) => (
                    <OrderRow
                      key={order.orderId}
                      lang={lang}
                      order={order}
                      now={now}
                      onOpen={() => {
                        setActionError(undefined);
                        setSelected(order.orderId);
                      }}
                    />
                  ))}
                </List>
              )}
            </div>
          </>
        ) : null}
      </div>

      {open === undefined ? null : (
        <OrderDrawer
          lang={lang}
          order={open}
          now={now}
          allowed={allowed}
          busy={busy}
          error={dialog === undefined ? actionError : undefined}
          onClose={() => {
            setSelected(undefined);
            setActionError(undefined);
          }}
          onAction={(action) => {
            setActionError(undefined);
            if (action === "accept") void act("accept", open);
            else if (action === "ready" && open.fulfilment === "pickup") void act("ready", open);
            else setDialog({ kind: action, order: open });
          }}
        />
      )}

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
          <Toast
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

/** One order in the list: who, the ref and time, what, and the total right with its status. */
function OrderRow({
  lang,
  order,
  now,
  onOpen,
}: {
  lang: Lang;
  order: VendorOrder;
  now: number;
  onOpen: () => void;
}): ReactNode {
  const t = ORDERS_TEXT[lang];
  const isNew = order.status === "CONFIRMED";
  return (
    <ListItem
      className={isNew ? "vp-order vp-order--new" : "vp-order"}
      itemKey={order.orderId}
      onClick={onOpen}
      label={
        <span className="vp-order__name">
          {order.firstName ?? t.customer}
          <span className="vp-order__ref"> · {order.ref}</span>
        </span>
      }
      description={
        <span className="vp-order__meta">
          {order.fulfilment === "pickup" ? t.pickup : t.delivery} ·{" "}
          <Timestamp value={order.createdAt} format="time" type="inherit" /> ·{" "}
          {itemCount(lang, order)}
          {isNew && order.acceptDeadline !== undefined ? (
            <>
              {" · "}
              <span className="vp-order__due">{dueText(lang, order.acceptDeadline, now)}</span>
            </>
          ) : null}
        </span>
      }
      endContent={
        <span className="vp-order__end">
          <Text as="span" weight="semibold" className="vp-order__total">
            {money(order.subtotalCents, lang)}
          </Text>
          <StatusBadge lang={lang} order={order} />
        </span>
      }
    />
  );
}

function dueText(lang: Lang, deadline: string, now: number): string {
  const t = ORDERS_TEXT[lang];
  const minutes = minutesLeft(deadline, now);
  return minutes <= 0 ? t.timeUp : fill(t.acceptWithin, { minutes: String(minutes) });
}

/** Status in words; a new order's dot is ink (the one state that waits on the store). */
function StatusBadge({ lang, order }: { lang: Lang; order: VendorOrder }): ReactNode {
  return (
    <Badge
      className="vp-badge"
      icon={
        <StatusDot
          variant={order.status === "CONFIRMED" ? "accent" : "neutral"}
          label=""
          aria-hidden
        />
      }
      label={orderStatusText(lang, order.status)}
    />
  );
}

/** The order's detail: GlossGenius's right drawer (full width on a phone), the next step pinned. */
function OrderDrawer({
  lang,
  order,
  now,
  allowed,
  busy,
  error,
  onClose,
  onAction,
}: {
  lang: Lang;
  order: VendorOrder;
  now: number;
  allowed: boolean;
  busy: boolean;
  error: string | undefined;
  onClose: () => void;
  onAction: (action: Action) => void;
}): ReactNode {
  const t = ORDERS_TEXT[lang];
  const actions = actionsFor(order, allowed);
  const tab = tabOf(order.status);
  const title = fill(t.orderTitle, { ref: order.ref });
  const close = (isOpen: boolean): void => {
    if (!isOpen) onClose();
  };
  return (
    <Drawer
      isOpen
      onOpenChange={close}
      label={title}
      width={440}
      experimental={{ isFullWidthOnMobile: true }}
      className="vp-drawer"
    >
      <Layout
        header={
          <DrawerHeader
            title={title}
            subtitle={
              order.status === "CONFIRMED" && order.acceptDeadline !== undefined
                ? `${orderStatusText(lang, order.status)} · ${dueText(lang, order.acceptDeadline, now)}`
                : orderStatusText(lang, order.status)
            }
            onOpenChange={close}
          />
        }
        content={
          <LayoutContent>
            <div className="vp-drawer__body">
              {error === undefined ? null : (
                <Banner className="vp-notice" role="alert" status="error" title={error} />
              )}
              <section aria-labelledby="vp-drawer-items" className="vp-drawer__section">
                <Heading level={3} id="vp-drawer-items" className="vp-drawer__heading">
                  {t.items}
                </Heading>
                <List className="vp-drawer__items" hasDividers density="compact">
                  {order.items.map((item, i) => (
                    <ListItem
                      key={`${String(i)}-${item.name}`}
                      startContent={<span className="vp-qty">{item.qty}×</span>}
                      label={item.name}
                    />
                  ))}
                </List>
                <div className="vp-drawer__total">
                  <Text as="span" weight="semibold">
                    {t.subtotal}
                  </Text>
                  <Text as="span" weight="semibold" className="vp-order__total">
                    {money(order.subtotalCents, lang)}
                  </Text>
                </div>
                <Text as="p" color="secondary" className="vp-drawer__note">
                  {t.subtotalNote}
                </Text>
              </section>
              <section aria-labelledby="vp-drawer-details" className="vp-drawer__section">
                <Heading level={3} id="vp-drawer-details" className="vp-drawer__heading">
                  {t.details}
                </Heading>
                <MetadataList columns="single" label={{ position: "start" }}>
                  <MetadataListItem label={t.customer}>{order.firstName ?? "—"}</MetadataListItem>
                  <MetadataListItem label={t.fulfilment}>
                    {order.fulfilment === "pickup" ? t.pickup : t.delivery}
                  </MetadataListItem>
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
              {actions.length === 0 ? (
                <Text as="p" color="secondary" className="vp-drawer__note">
                  {!allowed && tab !== "done"
                    ? fill(t.readOnly, { email: SUPPORT_EMAIL })
                    : tab === "done"
                      ? t.doneNote
                      : t.courierNote}
                </Text>
              ) : null}
            </div>
          </LayoutContent>
        }
        footer={
          actions.length === 0 ? undefined : (
            <LayoutFooter>
              <div className="vp-drawer__actions">
                {actions.map((action, i) => (
                  <Button
                    key={action}
                    className={i === 0 ? "vp-btn" : "vp-btn vp-btn--secondary"}
                    label={t[action]}
                    variant={i === 0 ? "primary" : "secondary"}
                    size="lg"
                    isLoading={busy && i === 0}
                    isDisabled={busy}
                    onClick={() => {
                      onAction(action);
                    }}
                  />
                ))}
              </div>
            </LayoutFooter>
          )
        }
      />
    </Drawer>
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
