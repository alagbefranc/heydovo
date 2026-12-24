"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  type Kind,
  type ListTab,
  type ProductRow,
  type ServiceRow,
  listCall,
  path,
  photoBatches,
  readPhotos,
  readProduct,
  readProducts,
  readService,
  readServices,
  shownBody,
  stockBody,
} from "../lib/catalogue";
import type { Door } from "../lib/catalogue-save";
import { type Answer, post } from "../lib/client";
import type { Lang } from "../lib/i18n";

export type Row = ProductRow | ServiceRow;
export const isProductRow = (row: Row): row is ProductRow => "inStock" in row;

export const door: Door = { post, newKey: () => crypto.randomUUID() };

/** No product has this id: asked for, an owner or a manager is told "not found", staff "forbidden". */
const NOBODY = "00000000-0000-7000-8000-000000000000";

/** A failure whose request may still have landed. */
export const isUnsure = (answer: Extract<Answer, { ok: false }>): boolean =>
  answer.status === 0 || answer.status >= 500;

/** What a switch on the list came to: "unsure" read the list again, if it could (`isRead`). */
export type Change =
  { kind: "done" } | { kind: "unsure"; isRead: boolean } | { kind: "refused"; code: string };
type CameTo = Exclude<Change, { kind: "unsure" }> | { kind: "unsure" };

export interface Catalogue {
  tab: ListTab;
  setTab: (tab: ListTab) => void;
  view: "loading" | "ready" | "failed";
  rows: Row[];
  /** The person may add and edit (owner or manager); undefined until known. */
  manages: boolean | undefined;
  hasMore: boolean;
  isReadingMore: boolean;
  showMore: () => Promise<boolean>;
  /** Reads the first page again, keeping what shows until it is here (or if it cannot be read). */
  reload: () => Promise<void>;
  /** One just saved: its row changes where it stands; one not on the list has it read again. */
  settle: (row: Row) => void;
  /** Rows a change is on its way for. */
  busy: ReadonlySet<string>;
  setStock: (row: ProductRow, inStock: boolean) => Promise<Change>;
  setState: (row: Row, shown: boolean) => Promise<Change>;
}

/**
 * The store's list (D-210): one tab at a time, a page at a time, newest change first. A switch
 * changes its row where it stands, so nothing moves under the finger and it can be switched back;
 * the tabs sort it out on the next read.
 */
export function useCatalogue(lang: Lang, kind: Kind | undefined, ended: () => void): Catalogue {
  const [tab, setTabState] = useState<ListTab>("all");
  const [view, setView] = useState<Catalogue["view"]>("loading");
  const [rows, setRows] = useState<Row[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [isReadingMore, setReadingMore] = useState(false);
  const [manages, setManages] = useState<boolean | undefined>(undefined);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  /** The latest list read: an answer to an older one is dropped. */
  const reads = useRef(0);

  const read = useCallback(
    async (from?: string, isAgain = false): Promise<boolean> => {
      if (kind === undefined) return false;
      reads.current += 1;
      const mine = reads.current;
      const call = listCall(kind, tab, from);
      const answer = await post(call.path, call.body);
      if (mine !== reads.current) return true;
      if (!answer.ok && answer.status === 401) {
        ended();
        return true;
      }
      const parse = kind === "product" ? readProducts : readServices;
      const page = answer.ok ? parse(answer.body) : undefined;
      if (page === undefined) {
        // Read again and not reached: what shows stays, it is still the store's.
        if (from === undefined) setView((had) => (isAgain && had === "ready" ? had : "failed"));
        return false;
      }
      setCursor(page.nextCursor);
      setRows((had) => {
        if (from === undefined) return page.items;
        // One changed meanwhile can come round again.
        const known = new Set(had.map((row) => row.id));
        return [...had, ...page.items.filter((row) => !known.has(row.id))];
      });
      setView("ready");
      return true;
    },
    [kind, tab, ended],
  );

  /** The tab showing now, whichever was when a request left. */
  const latest = useRef(read);
  useEffect(() => {
    latest.current = read;
    setView("loading");
    void read();
  }, [read]);

  // Nothing says who may edit but the service's refusal: a read only they may make.
  useEffect(() => {
    if (kind === undefined) return;
    let live = true;
    void askRole(kind).then((role) => {
      if (!live) return;
      if (role === "ended") ended();
      else setManages(role === "manages");
    });
    return () => {
      live = false;
    };
  }, [kind, ended]);

  const patch = (id: string, change: Partial<ProductRow>): void => {
    setRows((had) => had.map((row) => (row.id === id ? { ...row, ...change } : row)));
  };
  const cameTo = (answer: Answer): CameTo => {
    if (answer.ok) return { kind: "done" };
    if (answer.status === 401) {
      ended();
      return { kind: "done" };
    }
    return isUnsure(answer) ? { kind: "unsure" } : { kind: "refused", code: answer.code };
  };
  const during = async (id: string, work: () => Promise<CameTo>): Promise<Change> => {
    setBusy((had) => new Set(had).add(id));
    const change = await work();
    // Unsure: the list says how it stands.
    const told: Change =
      change.kind === "unsure"
        ? { kind: "unsure", isRead: await latest.current(undefined, true) }
        : change;
    setBusy((had) => new Set([...had].filter((other) => other !== id)));
    return told;
  };

  return {
    tab,
    setTab: setTabState,
    view,
    rows,
    manages,
    hasMore: cursor !== undefined,
    isReadingMore,
    showMore: async () => {
      setReadingMore(true);
      const done = await read(cursor);
      setReadingMore(false);
      return done;
    },
    reload: async () => {
      await latest.current(undefined, true);
    },
    settle: (row) => {
      if (rows.some(({ id }) => id === row.id))
        setRows((had) => had.map((other) => (other.id === row.id ? row : other)));
      else void latest.current(undefined, true);
    },
    busy,
    setStock: (row, inStock) =>
      during(row.id, async () => {
        // Each press is its own request: it sets a state, so a repeat changes nothing.
        const answer = await post(
          path("setProductStock"),
          stockBody(row.id, inStock, door.newKey()),
        );
        if (answer.ok) patch(row.id, { inStock });
        return cameTo(answer);
      }),
    setState: (row, shown) =>
      during(row.id, async () => {
        // The whole listing read, then sent back with only that changed.
        const isProduct = isProductRow(row);
        const read = await post(
          path(isProduct ? "getVendorProduct" : "getVendorService"),
          isProduct ? { productId: row.id } : { serviceId: row.id },
        );
        if (!read.ok && read.status === 401) return cameTo(read);
        const held = read.ok
          ? isProduct
            ? readProduct(read.body)
            : readService(read.body)
          : undefined;
        // Nothing was sent yet, so nothing can be unsure.
        if (held === undefined)
          return { kind: "refused", code: read.ok ? "UNAVAILABLE" : read.code };
        const answer = await post(
          path(isProduct ? "upsertProduct" : "upsertService"),
          shownBody(held, shown, door.newKey()),
        );
        if (answer.ok) patch(row.id, { active: shown });
        return cameTo(answer);
      }),
  };
}

/**
 * Whether the person may edit: a read only the owner and managers may make, of a product no store
 * has. Only "forbidden" and "not found" say so, so anything else is asked again; never told, the
 * page shows the owner's, and the service still refuses what staff may not do.
 */
export async function askRole(kind: Kind): Promise<"manages" | "staff" | "ended"> {
  for (let tries = 1; ; tries += 1) {
    const answer = await (kind === "product"
      ? post(path("getVendorProduct"), { productId: NOBODY })
      : post(path("getVendorService"), { serviceId: NOBODY }));
    if (!answer.ok && answer.status === 401) return "ended";
    if (!answer.ok && answer.status === 403) return "staff";
    if (answer.ok || answer.status === 404 || tries === 3) return "manages";
    await new Promise((again) => setTimeout(again, 500 * tries));
  }
}

export interface Photos {
  /** The small copy to show, once it is here. */
  get: (imageKey: string | undefined) => string | undefined;
  /** Reads the ones not asked for yet. */
  want: (rows: readonly { id: string; imageKey: string | undefined }[]) => void;
}

/** The store's product photos, small, each read once a visit; one that fails keeps the placeholder. */
export function usePhotos(ended: () => void): Photos {
  const [seen, setSeen] = useState<ReadonlyMap<string, string>>(new Map());
  const asked = useRef(new Set<string>());
  const want = useCallback<Photos["want"]>(
    (rows) => {
      for (const images of photoBatches(rows, asked.current)) {
        for (const { imageKey } of images) asked.current.add(imageKey);
        void post(path("getProductImages"), { images }).then((answer) => {
          if (answer.ok) setSeen((had) => new Map([...had, ...readPhotos(answer.body)]));
          else if (answer.status === 401) ended();
        });
      }
    },
    [ended],
  );
  return { get: (key) => (key === undefined ? undefined : seen.get(key)), want };
}
