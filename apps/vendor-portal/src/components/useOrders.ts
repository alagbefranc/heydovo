"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { type Answer, post } from "../lib/client";
import {
  ACTIVE_STATUSES,
  DONE_STATUSES,
  type VendorOrder,
  readOrders,
  sortOrders,
} from "../lib/orders";

/** The inbox refreshes every 12 s while the page is visible (D-167 Q6: 10 to 15 s). */
export const POLL_MS = 12_000;
const LIST = "/api/order-booking-service/listVendorOrders";

export interface LiveOrders {
  view: "loading" | "ready" | "failed";
  orders: VendorOrder[];
  /** The last refresh failed: what shows is the list before it. */
  stale: boolean;
  /** More open orders than one page holds. */
  more: boolean;
  now: number;
  refresh: (background: boolean) => Promise<void>;
}

/**
 * The store's live orders, on Home and on Orders (D-198): what the store still handles and the
 * latest finished, read at once and then every POLL_MS while the page is visible, as background
 * calls (the idle clock keeps its deadline). `on` is false until the store may read its orders.
 */
export function useOrders(on: boolean, ended: () => void): LiveOrders {
  const [view, setView] = useState<LiveOrders["view"]>("loading");
  const [stale, setStale] = useState(false);
  const [orders, setOrders] = useState<VendorOrder[]>([]);
  const [more, setMore] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const loaded = useRef(false);
  /** The latest list read: an older answer that lands after a newer one is dropped. */
  const reads = useRef(0);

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
        else setView("failed");
        return;
      }
      loaded.current = true;
      setStale(false);
      setMore(a.nextCursor !== undefined);
      setOrders(sortOrders([...a.items, ...d.items]));
      setView("ready");
      setNow(Date.now());
    },
    [ended],
  );

  useEffect(() => {
    if (!on) return;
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
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [on, refresh]);

  // The page's clock (the day, "Open until", the time left to accept) runs with no orders to read.
  useEffect(() => {
    const clock = setInterval(() => {
      setNow(Date.now());
    }, 15_000);
    return () => {
      clearInterval(clock);
    };
  }, []);

  return { view, orders, stale, more, now, refresh };
}
