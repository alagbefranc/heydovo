"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import { type Answer, post } from "../lib/client";
import {
  type Call,
  type Money,
  type Month,
  type Payouts,
  type Period,
  type Statement,
  heldCall,
  isQuiet,
  lifetime,
  monthPeriod,
  monthsOf,
  payoutsCall,
  readMoney,
  readPayouts,
  readStatement,
  readTimezone,
  statementCall,
} from "../lib/earnings";
import { zoneOf } from "../lib/home";
import type { StoreSummary } from "../lib/vendor";

export type Load<T> = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; value: T };
export type Payments = Money & Payouts;

export interface EarningsRead {
  /** The page as a whole; `owner`: only the owner sees it, not this person; `new`: no sale ever. */
  view: "loading" | "failed" | "owner" | "new" | "ready";
  /** The store's months, newest first; none until the store is read. */
  months: readonly Month[];
  month: Month;
  /** The timezone those months are in. */
  zone: string;
  statement: Load<Statement>;
  payments: Load<Payments>;
  isReadingMore: boolean;
  reload: () => void;
  /** Shows another month, or asks again for one that failed. */
  pick: (month: Month) => void;
  /** The days asked for now, for the file. */
  periodOf: (month: Month) => Period;
  reloadPayments: () => void;
  /** The next page of payouts; false when it could not be read. */
  showMore: () => Promise<boolean>;
}

const LOADING = { kind: "loading" } as const;
const FAILED = { kind: "failed" } as const;

/**
 * The page's reads, for a store that has earnings (undefined: nothing is asked). They run when the
 * page opens, when its newest month changes and when the person asks, never by themselves. The
 * month's statement goes first: this Worker's own refusal (OWNER_ONLY) says the person is not the
 * owner, and nothing else is asked for them; any other refusal is a failure like another.
 */
export function useEarnings(
  store: StoreSummary | undefined,
  now: number,
  onEnded: () => void,
): EarningsRead {
  const [view, setView] = useState<EarningsRead["view"]>("loading");
  const [month, setMonth] = useState<Month>("");
  const [statement, setStatement] = useState<Load<Statement>>(LOADING);
  const [payments, setPayments] = useState<Load<Payments>>(LOADING);
  const [isReadingMore, setIsReadingMore] = useState(false);
  /** The one in the wallet's first answer, then kept: a later one never starts the reads again. */
  const [timezone, setTimezone] = useState<string | undefined>(undefined);
  /** Counts the months asked for, so a late answer never lands on another month. */
  const asked = useRef(0);
  /** The same for the balance and the payouts. */
  const paid = useRef(0);
  const opened = useRef(false);

  const zone = timezone ?? (store === undefined ? "UTC" : zoneOf(store));
  // Compared as text: the months are read again only when one of them is another.
  const listIn = (own: string): string =>
    store === undefined ? "" : monthsOf(store.since, own, now).join(" ");
  const list = listIn(zone);
  const months = useMemo(() => (list === "" ? [] : list.split(" ")), [list]);

  const ask = async ({ path, body }: Call, background = false): Promise<Answer> => {
    const answer = await post(path, body, { background });
    if (answer.ok || answer.status !== 401) return answer;
    onEnded();
    // The page is leaving for sign-in: nothing more to show.
    return new Promise<never>(() => undefined);
  };

  const readPayments = async (own: string, background = false): Promise<Load<Payments>> => {
    const [held, page] = await Promise.all([
      ask(heldCall(own, Date.now()), background),
      ask(payoutsCall(), background),
    ]);
    const money = held.ok ? readMoney(held.body) : undefined;
    const payouts = page.ok ? readPayouts(page.body) : undefined;
    return money === undefined || payouts === undefined
      ? FAILED
      : { kind: "ready", value: { ...money, ...payouts } };
  };

  const showPayments = async (coming: Promise<Load<Payments>>): Promise<void> => {
    paid.current += 1;
    const mine = paid.current;
    setPayments(LOADING);
    const read = await coming;
    if (mine === paid.current) setPayments(read);
  };

  /** Nothing owed, disputed or paid, and no sale in any month. Unsure is not new. */
  const isNewStore = async (
    read: Load<Payments>,
    all: readonly Month[],
    own: string,
    background: boolean,
  ): Promise<boolean> => {
    if (read.kind !== "ready") return false;
    const { heldCents, disputeCents, items } = read.value;
    if (heldCents !== 0 || disputeCents !== 0 || items.length > 0) return false;
    if (all.length === 1) return true;
    const answer = await ask(statementCall(lifetime(all, own, Date.now())), background);
    const ever = answer.ok ? readStatement(answer.body) : undefined;
    return ever !== undefined && isQuiet(ever);
  };

  const load = async (background: boolean): Promise<void> => {
    asked.current += 1;
    const mine = asked.current;
    const newest = months[0] ?? "";
    setView("loading");
    setMonth(newest);
    const answer = await ask(statementCall(monthPeriod(newest, zone, Date.now())), background);
    if (mine !== asked.current) return;
    if (!answer.ok && answer.code === "OWNER_ONLY") {
      setView("owner");
      return;
    }
    const value = answer.ok ? readStatement(answer.body) : undefined;
    if (!answer.ok || value === undefined) {
      setView("failed");
      return;
    }
    const own = timezone ?? readTimezone(answer.body) ?? zone;
    setTimezone(own);
    // The store's own calendar has other months: the list changes, which reads the page once more.
    if (listIn(own) !== list) return;
    const coming = readPayments(own, background);
    const shown = showPayments(coming);
    const isNew = isQuiet(value) && (await isNewStore(await coming, months, own, background));
    if (mine !== asked.current) return;
    if (isNew) {
      setView("new");
      return;
    }
    setStatement({ kind: "ready", value });
    setView("ready");
    await shown;
  };

  const onMonths = useEffectEvent((): void => {
    // A month that turned under an open page is not the person acting (the 12-hour idle clock).
    void load(opened.current);
    opened.current = true;
  });
  useEffect(() => {
    if (months.length > 0) onMonths();
  }, [months]);

  const pick = (next: Month): void => {
    // The one showing, or on its way, is not asked for twice.
    if (next === month && statement.kind !== "failed") return;
    asked.current += 1;
    const mine = asked.current;
    setMonth(next);
    setStatement(LOADING);
    void ask(statementCall(monthPeriod(next, zone, Date.now()))).then((answer) => {
      if (mine !== asked.current) return;
      const value = answer.ok ? readStatement(answer.body) : undefined;
      setStatement(value === undefined ? FAILED : { kind: "ready", value });
    });
  };

  const showMore = async (): Promise<boolean> => {
    if (payments.kind !== "ready" || payments.value.nextCursor === undefined) return true;
    const mine = paid.current;
    setIsReadingMore(true);
    const answer = await ask(payoutsCall(payments.value.nextCursor));
    setIsReadingMore(false);
    // The list was read again meanwhile: this page belongs to the one before.
    if (mine !== paid.current) return true;
    const next = answer.ok ? readPayouts(answer.body) : undefined;
    if (next === undefined) return false;
    const { value } = payments;
    setPayments({
      kind: "ready",
      value: { ...value, items: [...value.items, ...next.items], nextCursor: next.nextCursor },
    });
    return true;
  };

  return {
    view,
    months,
    month,
    zone,
    statement,
    payments,
    isReadingMore,
    reload: () => {
      void load(false);
    },
    pick,
    periodOf: (of) => monthPeriod(of, zone, Date.now()),
    reloadPayments: () => {
      void showPayments(readPayments(zone));
    },
    showMore,
  };
}
