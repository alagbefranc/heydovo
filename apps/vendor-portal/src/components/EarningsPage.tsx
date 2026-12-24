"use client";

import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { Selector } from "@astryxdesign/core/Selector";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Toast } from "@astryxdesign/core/Toast";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { type ReactNode, useCallback, useEffect, useState } from "react";

import { post } from "../lib/client";
import {
  type Month,
  type Period,
  type Statement,
  earnedText,
  earningsHref,
  hasEarnings,
  isQuiet,
  monthText,
  monthTitle,
  payoutLine,
  readFile,
  statementCall,
} from "../lib/earnings";
import { EARNINGS_TEXT } from "../lib/earnings-i18n";
import { newOrders } from "../lib/home";
import { type Lang, MESSAGES, SUPPORT_EMAIL, fill } from "../lib/i18n";
import { money, ordersHref } from "../lib/orders";
import type { ObjectName } from "../lib/photos";
import { type Group, groupOf, portalOf, recallGroup } from "../lib/setup";
import { type StoreSummary, readVendor } from "../lib/vendor";
import { StudioObject } from "./PhotoSlot";
import { PortalShell, accountOf, catalogueItem } from "./PortalShell";
import { type Load, type Payments, useEarnings } from "./useEarnings";
import { useOrders } from "./useOrders";

type StoreView = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; store: StoreSummary };

/**
 * Earnings: what the store sold in a month, our fee and what it earned, beside what is not paid out
 * yet and the payouts sent. The owner's alone (D-167 Q3): the menu item is theirs, and anyone else
 * who opens the address is told so, with no figure asked for them. Only what the wallet returns is
 * here, in the store's own months (D-220).
 */
export function EarningsPage({ lang }: { lang: Lang }): ReactNode {
  const t = EARNINGS_TEXT[lang];
  const m = MESSAGES[lang];
  const [storeView, setStoreView] = useState<StoreView>({ kind: "loading" });
  const [remembered, setRemembered] = useState<Group | undefined>(undefined);
  const [toast, setToast] = useState<{ n: number; text: string } | undefined>(undefined);

  const ended = useCallback((): void => {
    window.location.assign(`/${lang}/sign-in?r=ended`);
  }, [lang]);
  const say = (text: string): void => {
    setToast((had) => ({ n: (had?.n ?? 0) + 1, text }));
  };

  useEffect(() => {
    setRemembered(recallGroup(window.localStorage));
    void (async () => {
      const answer = await post("/api/vendor-service/getVendor");
      if (!answer.ok && answer.status === 401) {
        ended();
        return;
      }
      const store = answer.ok ? readVendor(answer.body, answer.isOwner) : undefined;
      setStoreView(store === undefined ? { kind: "failed" } : { kind: "ready", store });
    })();
  }, [ended]);

  const store = storeView.kind === "ready" ? storeView.store : undefined;
  const group = store === undefined ? remembered : (groupOf(store.categories) ?? remembered);
  const portal = portalOf(group);
  const isOn = store !== undefined && hasEarnings(store.status);
  const ordersAt = ordersHref(lang, {
    status: store?.status,
    menu: portal.menu,
    kind: store?.kind,
  });
  const catalogue = catalogueItem(lang, store, group);
  const live = useOrders(ordersAt !== undefined, ended);
  const read = useEarnings(isOn ? store : undefined, live.now, ended);

  const isLoading = storeView.kind === "loading" || (isOn && read.view === "loading");
  const home = { label: m.navHome, href: `/${lang}` };

  return (
    <PortalShell
      lang={lang}
      account={store === undefined ? undefined : accountOf(lang, store, live.now)}
      waiting={newOrders(live.orders)}
      menu={portal.menu}
      mainHref={ordersAt}
      catalogue={catalogue}
      earnings={earningsHref(lang, store)}
      current="earnings"
    >
      <div className="vp-page vp-earnings">
        <header className="vp-hello">
          <div>
            <Heading level={1} className="vp-title vp-page__title">
              {t.title}
            </Heading>
            <Text as="p" color="secondary" className="vp-hello__day">
              {t.lead}
            </Text>
          </div>
        </header>

        {isLoading ? <PageLoading label={t.loading} /> : null}
        {storeView.kind === "failed" || (isOn && read.view === "failed") ? (
          <Notice
            object="clock"
            title={t.failedTitle}
            body={t.failedBody}
            action={{
              label: m.tryAgain,
              onClick: () => {
                if (storeView.kind === "failed") window.location.reload();
                else read.reload();
              },
            }}
          />
        ) : null}
        {store !== undefined && !isOn ? (
          <Notice
            object="sign"
            title={store.status === "rejected" ? m.reviewTitle_rejected : t.notOpenTitle}
            body={
              store.status === "rejected"
                ? fill(t.rejectedBody, { email: SUPPORT_EMAIL })
                : t.notOpenBody
            }
            action={home}
          />
        ) : null}
        {isOn && read.view === "owner" ? (
          <Notice object="keys" title={t.ownerTitle} body={t.ownerBody} action={home} />
        ) : null}
        {isOn && read.view === "new" ? (
          <Notice
            object="receipt"
            title={t.newTitle}
            body={t.newBody}
            action={
              catalogue === undefined
                ? home
                : { label: fill(t.goTo, { page: catalogue.label }), href: catalogue.href }
            }
          />
        ) : null}
        {isOn && read.view === "ready" ? (
          <div className="vp-home-grid vp-home-grid--two">
            <MonthCard
              lang={lang}
              months={read.months}
              month={read.month}
              statement={read.statement}
              onPick={read.pick}
              periodOf={read.periodOf}
              onEnded={ended}
              say={say}
            />
            <PayoutsCard
              lang={lang}
              zone={read.zone}
              payments={read.payments}
              isReadingMore={read.isReadingMore}
              onRetry={read.reloadPayments}
              onMore={() => {
                void read.showMore().then((done) => {
                  if (!done) say(t.moreFailed);
                });
              }}
            />
          </div>
        ) : null}
      </div>

      {toast === undefined ? null : (
        <div className="vp-toast vp-toast--over-bar">
          <Toast
            key={toast.n}
            type="info"
            body={toast.text}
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

/** The month's statement: what the store earned, how that adds up, and the file. */
function MonthCard({
  lang,
  months,
  month,
  statement,
  onPick,
  periodOf,
  onEnded,
  say,
}: {
  lang: Lang;
  /** Newest first. */
  months: readonly Month[];
  month: Month;
  statement: Load<Statement>;
  /** Another month, or the same one again after a failure. */
  onPick: (month: Month) => void;
  periodOf: (month: Month) => Period;
  onEnded: () => void;
  say: (text: string) => void;
}): ReactNode {
  const t = EARNINGS_TEXT[lang];
  const [isSaving, setIsSaving] = useState(false);
  const figures =
    statement.kind === "ready" && !isQuiet(statement.value) ? statement.value : undefined;

  const download = async (): Promise<void> => {
    setIsSaving(true);
    const { path, body } = statementCall(periodOf(month), "csv");
    const answer = await post(path, body);
    setIsSaving(false);
    if (!answer.ok && answer.status === 401) {
      onEnded();
      return;
    }
    const file = answer.ok ? readFile(answer.body) : undefined;
    if (file === undefined) say(t.downloadFailed);
    else saveFile(file.filename, file.csv);
  };

  return (
    <Card className="vp-card" role="region" aria-labelledby="vp-month-title">
      <div className="vp-earn__head">
        <Heading level={2} id="vp-month-title" className="vp-card__title">
          {t.statement}
        </Heading>
        <div className="vp-month">
          <Selector
            label={t.month}
            isLabelHidden
            options={months.map((value) => ({ value, label: monthTitle(value, lang) }))}
            value={month}
            onChange={onPick}
            size="lg"
            placement="below"
            presentation="adaptive"
          />
        </div>
      </div>
      {/* Always here, so a screen reader hears the new month's figure when it lands. */}
      <div aria-live="polite">
        {statement.kind === "loading" ? (
          <SumLoading label={fill(t.monthLoading, { month: monthText(month, lang) })} />
        ) : null}
        {statement.kind === "failed" ? (
          <Text as="p" color="secondary" className="vp-card__body">
            {fill(t.monthFailed, { month: monthText(month, lang) })}
          </Text>
        ) : null}
        {statement.kind === "ready" && figures === undefined ? (
          <EmptyState
            className="vp-empty"
            headingLevel={3}
            icon={<StudioObject name="receipt" />}
            title={fill(t.quietTitle, { month: monthText(month, lang) })}
            description={t.quietBody}
          />
        ) : null}
        {figures === undefined ? null : (
          <>
            <Text as="p" className="vp-week__sum">
              {money(figures.earnedCents, lang)}
            </Text>
            <Text as="p" color="secondary" className="vp-week__note">
              {earnedText(figures, month === months[0], lang)}
            </Text>
          </>
        )}
      </div>
      {statement.kind === "failed" ? (
        <Retry
          label={MESSAGES[lang].tryAgain}
          onClick={() => {
            onPick(month);
          }}
        />
      ) : null}
      {figures === undefined ? null : (
        <>
          <MetadataList className="vp-week__rows">
            <MetadataListItem label={t.sales}>{money(figures.salesCents, lang)}</MetadataListItem>
            {figures.taxCents === 0 ? null : (
              <MetadataListItem label={t.tax}>{money(figures.taxCents, lang)}</MetadataListItem>
            )}
            <MetadataListItem label={t.fee}>{money(-figures.feeCents, lang)}</MetadataListItem>
            {figures.refundsCents === 0 ? null : (
              <MetadataListItem label={t.refunds}>
                {money(-figures.refundsCents, lang)}
              </MetadataListItem>
            )}
          </MetadataList>
          {figures.refundsCents === 0 ? null : (
            <Text as="p" color="secondary" className="vp-earn__note">
              {t.refundNote}
            </Text>
          )}
          <Button
            className="vp-btn vp-btn--secondary vp-earn__action"
            label={t.download}
            variant="secondary"
            size="lg"
            isLoading={isSaving}
            onClick={() => {
              void download();
            }}
          />
        </>
      )}
    </Card>
  );
}

/** What is not paid out yet, then the payouts, newest first. */
function PayoutsCard({
  lang,
  zone,
  payments,
  isReadingMore,
  onRetry,
  onMore,
}: {
  lang: Lang;
  zone: string;
  payments: Load<Payments>;
  isReadingMore: boolean;
  onRetry: () => void;
  onMore: () => void;
}): ReactNode {
  const t = EARNINGS_TEXT[lang];
  return (
    <Card className="vp-card" role="region" aria-labelledby="vp-payouts-title">
      <div className="vp-earn__head">
        <Heading level={2} id="vp-payouts-title" className="vp-card__title">
          {t.payouts}
        </Heading>
      </div>
      <div aria-live="polite">
        {payments.kind === "loading" ? <SumLoading label={t.payoutsLoading} /> : null}
        {payments.kind === "failed" ? (
          <Text as="p" color="secondary" className="vp-card__body">
            {t.payoutsFailed}
          </Text>
        ) : null}
        {payments.kind === "ready" ? (
          <>
            <Text as="p" className="vp-week__sum">
              {money(payments.value.heldCents, lang)}
            </Text>
            <Text as="p" color="secondary" className="vp-week__note">
              {t.held}
            </Text>
          </>
        ) : null}
      </div>
      {payments.kind === "failed" ? (
        <Retry label={MESSAGES[lang].tryAgain} onClick={onRetry} />
      ) : null}
      {payments.kind === "ready" ? (
        <PayoutList
          lang={lang}
          zone={zone}
          payments={payments.value}
          isReadingMore={isReadingMore}
          onMore={onMore}
        />
      ) : null}
    </Card>
  );
}

function PayoutList({
  lang,
  zone,
  payments,
  isReadingMore,
  onMore,
}: {
  lang: Lang;
  zone: string;
  payments: Payments;
  isReadingMore: boolean;
  onMore: () => void;
}): ReactNode {
  const t = EARNINGS_TEXT[lang];
  const { items, nextCursor, disputeCents } = payments;
  return (
    <>
      {disputeCents === 0 ? null : (
        <Text as="p" className="vp-earn__dispute">
          {fill(t.dispute, { amount: money(disputeCents, lang) })}
        </Text>
      )}
      {items.length === 0 ? (
        <Text as="p" color="secondary" className="vp-earn__none">
          {t.payoutsNone}
        </Text>
      ) : (
        <List className="vp-rows" edge="flush">
          {items.map((payout) => {
            const { label, note } = payoutLine(payout, zone, lang);
            return (
              <ListItem
                key={payout.id}
                className={payout.status === "sent" ? "vp-payout" : "vp-payout vp-payout--not-sent"}
                label={<span className="vp-payout__label">{label}</span>}
                description={<span className="vp-payout__note">{note}</span>}
                endContent={
                  <span className="vp-order__sum">{money(payout.amountCents, lang)}</span>
                }
              />
            );
          })}
        </List>
      )}
      {nextCursor === undefined ? null : (
        <Button
          className="vp-btn vp-btn--secondary vp-earn__action"
          label={t.more}
          variant="secondary"
          size="lg"
          isLoading={isReadingMore}
          onClick={onMore}
        />
      )}
      <Text as="p" color="secondary" className="vp-earn__note">
        {items.length === 0 ? t.heldNote : `${t.heldNote} ${t.bankNote}`}
      </Text>
    </>
  );
}

/** The whole page's state when there are no figures to show. */
function Notice({
  object,
  title,
  body,
  action,
}: {
  object: ObjectName;
  title: string;
  body: string;
  action: { label: string; href?: string; onClick?: () => void };
}): ReactNode {
  return (
    <EmptyState
      className="vp-state"
      headingLevel={2}
      icon={<StudioObject name={object} />}
      title={title}
      description={body}
      actions={
        <Button className="vp-btn vp-btn--secondary" variant="secondary" size="lg" {...action} />
      }
    />
  );
}

function Retry({ label, onClick }: { label: string; onClick: () => void }): ReactNode {
  return (
    <Button
      className="vp-btn vp-btn--secondary vp-earn__action"
      label={label}
      variant="secondary"
      size="lg"
      onClick={onClick}
    />
  );
}

/**
 * A figure on its way, inside its card's live region (which says the label). Only after the page's
 * own reads, so never in server HTML (Skeleton's style).
 */
function SumLoading({ label }: { label: string }): ReactNode {
  return (
    <div>
      <VisuallyHidden>{label}</VisuallyHidden>
      <div aria-hidden="true" className="vp-week__shape">
        <Skeleton className="vp-sk vp-sk--title" />
        <Skeleton className="vp-sk vp-sk--line" index={1} />
      </div>
    </div>
  );
}

/** The page's own shape: the two cards. */
function PageLoading({ label }: { label: string }): ReactNode {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  return (
    <div className="vp-loading" role="status">
      <VisuallyHidden>{label}</VisuallyHidden>
      {mounted ? (
        <div aria-hidden="true" className="vp-home-grid vp-home-grid--two">
          {[0, 1].map((i) => (
            <div key={i} className="vp-card">
              <div className="vp-week__shape">
                <Skeleton className="vp-sk vp-sk--title" index={i} />
                <Skeleton className="vp-sk vp-sk--line" index={i + 1} />
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** A download only, never shown from this origin: an opaque type. */
function saveFile(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  link.click();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);
}
