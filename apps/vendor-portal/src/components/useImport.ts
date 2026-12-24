"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { type ProductRow, readProduct } from "../lib/catalogue";
import { post } from "../lib/client";
import type { FileRow, ReadProblem } from "../lib/import-csv";
import { type Came, type Door, type Stop, ask, listOf } from "../lib/import-door";
import {
  type Draft,
  type DraftItem,
  type Result,
  type Save,
  type Unfinished,
  landedAs,
  openDrafts,
  publishItems,
  rereadPages,
  saveItem,
  showAgain,
  throwAway,
  throwAwayAsMade,
  unfinished,
} from "../lib/import-draft";
import { type FileSheet, MOST_BYTES, readFile } from "../lib/import-file";
import {
  type Compared,
  type FileItem,
  compare,
  itemKey,
  itemsOf,
  maybeCents,
} from "../lib/import-items";
import { MAX_OPEN } from "../lib/import-limits";
import { sendList } from "../lib/import-send";
import {
  type Choice,
  type Sheet,
  type SheetProblem,
  bestSheet,
  choicesFor,
  guess,
  rememberChoices,
  sheetOf,
} from "../lib/import-sheet";
import { type Said, type Sorted, isJustHigh, sortItems, unreadBrands } from "../lib/import-sort";

export interface FileProblem {
  kind: ReadProblem | SheetProblem | "unread" | "tooManyOpen";
  row?: number | undefined;
}

export type View =
  | { kind: "opening" }
  /** The list, or the store's, could not be read. */
  | { kind: "failed" }
  | {
      kind: "file";
      isReading?: boolean;
      problem?: FileProblem;
      /** What became of the list that was open. */
      note?: "gone" | "thrown";
    }
  | {
      kind: "match";
      isComparing?: boolean;
      /** How much of the file has arrived. */
      sent?: { n: number; total: number };
      /** Why it stopped: comparing, or bringing the items in. */
      code?: string;
      isSending?: boolean;
      /** Why the sheet just chosen cannot be taken: the one before it stays. */
      problem?: FileProblem;
    }
  /** `isChanged`: another device or tab changed the list, so it is shown again before publishing. */
  | { kind: "check"; isChanged?: boolean }
  | { kind: "saving" }
  | { kind: "paused"; why: "unsure" | "refused"; code: string }
  | { kind: "done" };

/** A file on its way to being items: what its columns are, and what is the same for all of them. */
export interface Match {
  /** The file's sheets (a CSV is one without a name), and the place of the one in use. */
  sheets: FileSheet[];
  at: number;
  /** That one as it was read: the store can say its first row is an item. */
  records: FileRow[];
  isFirstItem: boolean;
  sheet: Sheet;
  choices: Choice[];
  tax: string;
  locationId: string;
  /** Whether the prices are in dollars or cents, once that was asked (`usual`: one of them). */
  usual?: number | undefined;
  unit?: "dollars" | "cents" | undefined;
}

/** What the file said that is not among the drafts: known only to the tab that read it. */
export interface Aside extends Omit<Compared, "send"> {
  /** Items with a sign taken off the front of a text. */
  cleaned: FileItem[];
}

/** The two groups an item waits in: one with a word to check is answered by itself, word by word. */
export type Group = "needs" | "words";

export interface Check {
  /** The lists shown as one: a file of more than 500 items is several. None: nothing to save. */
  drafts: Draft[];
  sorted: Sorted[];
  aside: Aside | undefined;
  locationId: string;
  /** Items that needed the store at some point, and where: they stay where it settled them. */
  asked: ReadonlyMap<string, Group>;
  /** Items with an answer on its way, and those whose last one did not arrive. */
  busy: ReadonlySet<string>;
  failed: ReadonlySet<string>;
  /** Many prices being called right, one after the other. */
  prices: { n: number; total: number } | undefined;
}

/** What Publish was pressed on, and what has come of it. */
export interface Outcome {
  /** Each item with what the store saw would happen. */
  approved: ReadonlyMap<string, Sorted>;
  results: Readonly<Record<string, Result>>;
  /** Shown again; and the ones the service would not show. */
  shown: ReadonlySet<string>;
  unshown: ReadonlySet<string>;
}

export interface Open {
  kind: "loading" | "failed" | "read";
  lists: Unfinished[];
}

export interface Import {
  view: View;
  match: Match | undefined;
  check: Check | undefined;
  outcome: Outcome | undefined;
  /** The lists the store has not finished, from any device. */
  open: Open;
  readOpen: () => void;
  pick: (file: File) => void;
  setMatch: (change: Partial<Pick<Match, "choices" | "tax" | "locationId" | "unit">>) => void;
  setSheet: (at: number) => void;
  setFirstItem: (isItem: boolean) => void;
  /** The matched columns as items, held against the store's list, and the new ones to drafts. */
  compare: () => void;
  toMatch: () => void;
  /** To the check of these lists, as they stand. */
  openLists: (ids: readonly string[]) => void;
  /** The same of the ones open now. */
  openAgain: () => void;
  /** Says something of an item; answers whether it was kept. */
  say: (one: Sorted, save: Save) => Promise<boolean>;
  isSame: (one: Sorted) => Promise<boolean>;
  isAnother: (one: Sorted) => Promise<boolean>;
  arePricesRight: (ones: readonly Sorted[]) => void;
  /** Hidden ones to be shown again when they are published. */
  show: (ones: readonly Sorted[]) => void;
  publish: () => void;
  carryOn: () => void;
  /** Answers whether they are gone. */
  throwAway: (ids: readonly string[]) => Promise<boolean>;
  startOver: () => void;
}

/** One sheet of a file, its columns matched as the store matched them last, or by their names. */
async function openSheet(
  sheets: FileSheet[],
  at: number,
): Promise<
  { ok: true; opened: Omit<Match, "tax" | "locationId"> } | { ok: false; problem: SheetProblem }
> {
  const records = sheets[at]?.records ?? [];
  const came = sheetOf(records);
  if (!came.ok) return came;
  const { sheet } = came;
  const choices = await choicesFor(window.localStorage, sheet.columns);
  return { ok: true, opened: { sheets, at, records, isFirstItem: false, sheet, choices } };
}

/**
 * The lists in the page's address, so that a reload, or a copied tab, is where it was. They are only
 * ids: the service shows them to the store's owner and managers alone.
 */
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const idsIn = (hash: string): string[] =>
  hash
    .slice(1)
    .split(".")
    .filter((id) => UUID.test(id))
    .slice(0, MAX_OPEN);
function keepInAddress(ids: readonly string[]): void {
  const { pathname, search } = window.location;
  const hash = ids.length === 0 ? "" : `#${ids.join(".")}`;
  window.history.replaceState(window.history.state, "", `${pathname}${search}${hash}`);
}

/** One thing being done; not live any more once another began, or the page was left. */
interface Run {
  isLive: boolean;
}
const isOver = (run: Run): boolean => !run.isLive;

/** What is known of the lists that are open. */
interface Known {
  drafts: Draft[];
  held: ProductRow[];
  said: Said;
  asked: ReadonlyMap<string, Group>;
  aside: Aside | undefined;
  locationId: string;
}
const NOTHING_SAID: Said = {
  ...{ shown: new Set(), others: new Set(), refused: new Set() },
  brands: new Map(),
};
/** Brands read at the same time. */
const AT_ONCE = 5;
/** How long the file step waits to say what is unfinished: a card that comes later moves the page. */
const OPEN_WAIT_MS = 2_000;
const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const without = (all: ReadonlySet<string>, id: string): ReadonlySet<string> =>
  new Set([...all].filter((one) => one !== id));
const itemsIn = (drafts: readonly Draft[]): DraftItem[] => drafts.flatMap(({ items }) => items);
const keyOf = ({ importId, name, size }: DraftItem): string =>
  `${importId}\n${itemKey(name, size)}`;

/** An item as the store saw it when it pressed Publish: any other is shown again first. */
const lookOf = ({ item, state, change }: Sorted): string => {
  const { name, size, brand, description, cents, tax } = item;
  return JSON.stringify([state, change, name, size, brand, description, cents, tax]);
};
/** Ones that publishing finishes without a change the store would see: hidden, or as they are. */
const isQuiet = ({ state, item }: Sorted): boolean => state === "same" && item.state === "ready";

/**
 * "Add many at once", from the file to the last item published. From the check on, the list is the
 * service's (D-221, D-242): this tab holds a copy, reads it again before it publishes, and can be
 * closed at any moment.
 */
export function useImport({
  startAt,
  category,
  tax,
  ended,
}: {
  /** The location the file starts at. */
  startAt: string;
  /** What new items are filed under. */
  category: string;
  /** The tax type that is right for nearly everything this store sells, if there is one. */
  tax: string;
  ended: () => void;
}): Import {
  const [view, setView] = useState<View>({ kind: "opening" });
  const [match, setMatchState] = useState<Match | undefined>(undefined);
  const [check, setCheck] = useState<Check | undefined>(undefined);
  const [outcome, setOutcome] = useState<Outcome | undefined>(undefined);
  const [open, setOpen] = useState<Open>({ kind: "loading", lists: [] });

  const known = useRef<Known | undefined>(undefined);
  const busy = useRef<Pick<Check, "busy" | "failed" | "prices">>({
    ...{ busy: new Set(), failed: new Set(), prices: undefined },
  });
  /** The store's list at the location last asked about: asked again, it reads only what changed. */
  const list = useRef<{ locationId: string; read: ReturnType<typeof listOf> } | undefined>(
    undefined,
  );
  /**
   * What the lists were made of: going back without a change keeps what was settled. And the lists
   * as they were made, to know the ones nobody has touched.
   */
  const made = useRef<{ sheet: Sheet; how: string; drafts: Draft[] } | undefined>(undefined);
  /** The work under way: one thing at a time, and none once the page is left. */
  const running = useRef<Run | undefined>(undefined);
  /** Answers about items go one after the other, in the order they were given. */
  const answers = useRef<Promise<unknown>>(Promise.resolve());

  const begin = useCallback((): Run => {
    if (running.current !== undefined) running.current.isLive = false;
    running.current = { isLive: true };
    // An answer still on its way was the last one's: what comes of it is read, never waited for.
    busy.current = { ...busy.current, busy: new Set(), prices: undefined };
    return running.current;
  }, []);
  useEffect(
    () => () => {
      if (running.current !== undefined) running.current.isLive = false;
    },
    [],
  );
  const doorOf = (run: Run): Door => ({
    // A page that was left sends nothing more, and a call it had sent has its own key.
    post: (to, body) =>
      run.isLive ? post(to, body) : Promise.resolve({ ok: false, status: 400, code: "LEFT" }),
    newKey: () => crypto.randomUUID(),
    wait: pause,
  });

  /** Draws the check from what is known now. */
  const draw = useCallback((): Sorted[] => {
    const now = known.current;
    if (now === undefined) return [];
    const sorted = sortItems(itemsIn(now.drafts), now.held, now.said);
    const asked = new Map(now.asked);
    for (const { item, state, problems } of sorted)
      if (problems.some(({ kind }) => kind === "word")) asked.set(item.id, "words");
      else if (state === "needs" && !asked.has(item.id)) asked.set(item.id, "needs");
    now.asked = asked;
    const { drafts, aside, locationId } = now;
    setCheck({ drafts, sorted, aside, asked, locationId, ...busy.current });
    return sorted;
  }, []);

  const openNow = (): Draft[] => known.current?.drafts ?? [];

  const readList = useCallback((run: Run, locationId: string) => {
    // Kept from one run to the next, so not through this one's door.
    if (list.current?.locationId !== locationId)
      list.current = { locationId, read: listOf({ ...doorOf(run), post }, locationId) };
    return list.current.read();
  }, []);

  /** What the list does not say of the items beside it: reads it, then sorts and draws. */
  const settle = useCallback(
    async (run: Run): Promise<Stop | undefined> => {
      const now = known.current;
      if (now === undefined) return undefined;
      const items = itemsIn(now.drafts);
      const isMissing = items.some(
        ({ matchedId }) => matchedId !== undefined && !now.held.some(({ id }) => id === matchedId),
      );
      if (isMissing) {
        const came = await readList(run, now.locationId);
        if (came.kind !== "read") return came;
        now.held = came.value;
      }
      const brands = new Map(now.said.brands);
      const ids = unreadBrands(items, now.held, now.said);
      for (let at = 0; at < ids.length; at += AT_ONCE) {
        const some = await Promise.all(
          ids.slice(at, at + AT_ONCE).map(async (id) => ({
            id,
            came: await ask(doorOf(run), "getVendorProduct", { productId: id }, readProduct),
          })),
        );
        for (const { id, came } of some) {
          if (came.kind === "read") brands.set(id, came.value.brand ?? "");
          // Gone from the list since: nothing to ask about.
          else if (came.kind === "stopped" && came.code === "NOT_FOUND") brands.set(id, "");
          else return came;
        }
      }
      now.said = { ...now.said, brands };
      return undefined;
    },
    [readList],
  );

  /** These lists and the store's own, as they are now; the answers given on this page stay. */
  const readAll = useCallback(
    async (run: Run, ids: readonly string[], aside?: Aside): Promise<Stop | undefined> => {
      const came = await openDrafts(doorOf(run), ids);
      if (came.kind !== "read") return came;
      const locationId = came.value[0]?.locationId ?? "";
      // One check is one location's: an address made up by hand can name two.
      const drafts = came.value.filter(
        (draft) => draft.status !== "discarded" && draft.locationId === locationId,
      );
      if (drafts.length === 0) return { kind: "stopped", code: "NOT_FOUND", isUnsure: false };
      const held = await readList(run, locationId);
      if (held.kind !== "read") return held;
      const had = known.current;
      known.current = {
        ...{ drafts, held: held.value, locationId },
        said: had?.said ?? NOTHING_SAID,
        asked: had?.asked ?? new Map(),
        aside: aside ?? had?.aside,
      };
      return settle(run);
    },
    [readList, settle],
  );

  const readOpen = useCallback(async (): Promise<void> => {
    setOpen((had) => ({ ...had, kind: "loading" }));
    const came = await unfinished(doorOf({ isLive: true }));
    if (came.kind === "ended") ended();
    else
      setOpen((had) =>
        came.kind === "read"
          ? { kind: "read", lists: came.value }
          : { kind: "failed", lists: had.lists },
      );
  }, [ended]);

  const forget = useCallback((): void => {
    known.current = undefined;
    busy.current = { busy: new Set(), failed: new Set(), prices: undefined };
    made.current = undefined;
    setMatchState(undefined);
    setCheck(undefined);
    setOutcome(undefined);
    keepInAddress([]);
  }, []);
  const toFile = useCallback(
    async (more: Omit<Extract<View, { kind: "file" }>, "kind"> = {}): Promise<void> => {
      const run = begin();
      forget();
      setView({ kind: "opening" });
      await Promise.race([readOpen(), pause(OPEN_WAIT_MS)]);
      if (run.isLive) setView({ kind: "file", ...more });
    },
    [begin, forget, readOpen],
  );

  /** Goes where a stop leads, but for the ones each step has its own words for. */
  const isElsewhere = useCallback(
    (stop: Stop): boolean => {
      if (stop.kind === "ended") {
        ended();
        return true;
      }
      const isGone = stop.code === "NOT_FOUND" || stop.code === "INVALID_TRANSITION";
      if (isGone) void toFile({ note: "gone" });
      return isGone;
    },
    [ended, toFile],
  );

  const openLists = useCallback(
    async (ids: readonly string[], isAnew = true): Promise<void> => {
      setView({ kind: "opening" });
      const run = begin();
      if (isAnew) {
        known.current = undefined;
        made.current = undefined;
        setMatchState(undefined);
      }
      setOutcome(undefined);
      const stop = await readAll(run, ids);
      if (isOver(run)) return;
      if (stop !== undefined) {
        if (!isElsewhere(stop)) setView({ kind: "failed" });
        return;
      }
      keepInAddress(ids);
      const sorted = draw();
      const isLeft = sorted.some(({ state }) => state !== "saved" && state !== "out");
      setView({ kind: isLeft || sorted.length === 0 ? "check" : "done" });
    },
    [begin, readAll, draw, isElsewhere],
  );

  useEffect(() => {
    const ids = idsIn(window.location.hash);
    void (ids.length > 0 ? openLists(ids) : toFile());
  }, [openLists, toFile]);

  const pick = async (file: File): Promise<void> => {
    const wrong = (kind: FileProblem["kind"], row?: number): void => {
      setView({ kind: "file", problem: { kind, row } });
    };
    // Not even opened: a video, say.
    if (file.size > MOST_BYTES) {
      wrong("heavy");
      return;
    }
    setView({ kind: "file", isReading: true });
    try {
      const read = await readFile(new Uint8Array(await file.arrayBuffer()));
      if (!read.ok) {
        wrong(read.problem, read.line);
        return;
      }
      const { sheets } = read;
      const came = await openSheet(sheets, bestSheet(sheets));
      if (!came.ok) {
        wrong(came.problem);
        return;
      }
      setMatchState({ ...came.opened, tax, locationId: startAt });
      setView({ kind: "match" });
    } catch {
      // Moved, or on a drive that is gone.
      wrong("unread");
    }
  };

  /** Another sheet of the same file; the tax type and the location stay as they were chosen. */
  const setSheet = async (at: number): Promise<void> => {
    if (match === undefined) return;
    const run = begin();
    const came = await openSheet(match.sheets, at);
    // Another one was chosen since, or the check has begun with the one that was shown.
    if (isOver(run)) return;
    if (came.ok) setMatchState({ ...came.opened, tax: match.tax, locationId: match.locationId });
    setView({ kind: "match", ...(came.ok ? {} : { problem: { kind: came.problem } }) });
  };

  const compareFile = async (): Promise<void> => {
    if (match === undefined) return;
    const { sheet, choices, locationId, unit } = match;
    const source = match.sheets[0]?.name === "" ? "csv" : "xlsx";
    const run = begin();
    setView({ kind: "match", isComparing: true });
    await rememberChoices(window.localStorage, sheet.columns, choices);
    const read = await readList(run, locationId);
    if (isOver(run)) return;
    if (read.kind === "ended") {
      ended();
      return;
    }
    if (read.kind === "stopped") {
      setView({ kind: "match", code: read.code });
      return;
    }
    const usual = unit === undefined ? maybeCents(sheet, choices, read.value) : undefined;
    if (usual !== undefined) {
      setMatchState({ ...match, usual });
      setView({ kind: "match" });
      return;
    }
    // The sheet itself, not only its columns: two years' price lists have the same ones.
    const how = JSON.stringify([choices, match.tax, locationId, unit]);
    const had = made.current;
    if (had?.sheet === sheet && had.how === how && had.drafts.length > 0) {
      await openLists(
        had.drafts.map(({ importId }) => importId),
        false,
      );
      return;
    }
    const compared = compare(itemsOf(sheet, choices, { isCents: unit === "cents" }), read.value);
    const { send, ...rest } = compared;
    const aside: Aside = { ...rest, cleaned: send.filter(({ was }) => was !== "") };
    const start = { said: NOTHING_SAID, asked: new Map<string, Group>(), aside };
    if (send.length === 0) {
      known.current = { drafts: [], held: read.value, locationId, ...start };
      made.current = { sheet, how, drafts: [] };
      keepInAddress([]);
      draw();
      setView({ kind: "check" });
      return;
    }
    const total = send.length;
    const door = doorOf(run);
    const sent = await sendList(
      door,
      { locationId, source, category, tax: match.tax, items: send },
      (n) => {
        if (run.isLive) setView({ kind: "match", isComparing: true, sent: { n, total } });
      },
    );
    if (isOver(run)) return;
    known.current = undefined;
    const stop = sent.kind === "read" ? await readAll(run, sent.value, aside) : sent;
    if (isOver(run)) return;
    if (stop?.kind === "ended") {
      ended();
      return;
    }
    if (stop !== undefined) {
      if (stop.code === "TOO_MANY_OPEN") void toFile({ problem: { kind: "tooManyOpen" } });
      else setView({ kind: "match", code: stop.code, isSending: true });
      return;
    }
    const ids = sent.kind === "read" ? sent.value : [];
    // The same file with other columns is another list. The one it was before is not wanted, unless
    // somebody, here or on another device, has worked on it: then it stays among the unfinished.
    for (const was of had?.drafts ?? [])
      if (!ids.includes(was.importId)) void throwAwayAsMade(door, was);
    made.current = { sheet, how, drafts: openNow() };
    keepInAddress(ids);
    const sorted = draw();
    setView({ kind: "check" });
    // The store has just said that these whole numbers are dollars: that is the answer for each new
    // one. A price far from what the store asks now is another question, and stays.
    if (unit === "dollars") {
      const mine = made.current;
      const isNew = ({ item }: Sorted): boolean => item.matchedId === undefined;
      const right = await arePricesRight(sorted.filter(isNew));
      // Said with the columns, so not work on the list.
      mine.drafts = mine.drafts.map((draft) => ({
        ...draft,
        items: draft.items.map((item) => right.get(item.id) ?? item),
      }));
      settledBefore(run, right);
    }
  };

  /** One answer about one item, when its turn comes. */
  const answer = (one: Sorted, save: Save, isLast = true): Promise<boolean> => {
    const { id } = one.item;
    const run = running.current ?? begin();
    const mark = (isBusy: boolean, isFailed: boolean): void => {
      const now = busy.current;
      busy.current = {
        ...now,
        busy: isBusy ? new Set([...now.busy, id]) : without(now.busy, id),
        failed: isFailed ? new Set([...now.failed, id]) : without(now.failed, id),
      };
    };
    mark(true, false);
    draw();
    const turn = answers.current.then(async (): Promise<boolean> => {
      const now = known.current;
      const item = itemsIn(now?.drafts ?? []).find((had) => had.id === id);
      if (isOver(run) || now === undefined || item === undefined) return false;
      const door = doorOf(run);
      let stop: Stop | undefined;
      let isKept = false;
      const came = await saveItem(door, item, save);
      if (isOver(run)) return false;
      if (came.kind === "read") {
        isKept = true;
        const saved = came.value;
        now.drafts = now.drafts.map((draft) => ({
          ...draft,
          items: draft.items.map((had) => (had.id === id ? saved : had)),
        }));
        const isRenamed = keyOf(saved) !== keyOf(item) || saved.brand !== item.brand;
        const others = isRenamed ? without(now.said.others, id) : now.said.others;
        now.said = {
          ...now.said,
          refused: without(now.said.refused, id),
          others: save.kind === "new" ? new Set([...others, id]) : others,
        };
        // How the others of its name and size stand can have changed with it, and no other's.
        const keys = [keyOf(item), keyOf(saved)];
        const likes = itemsIn(now.drafts).filter(
          (had) => had.id !== id && keys.includes(keyOf(had)),
        );
        if (likes.length > 0) {
          const again = await rereadPages(door, now.drafts, likes);
          if (again.kind === "read") now.drafts = again.value;
          else stop = again;
        }
        stop ??= await settle(run);
      } else stop = came;
      if (isOver(run)) return false;
      mark(false, !isKept);
      if (stop?.kind === "ended") {
        ended();
        return false;
      }
      // Published, thrown away, or answered on another device: what is true is shown.
      const isStale =
        stop !== undefined &&
        (stop.code === "NOT_FOUND" ||
          stop.code === "INVALID_TRANSITION" ||
          // That word is not in it any more.
          (stop.code === "VALIDATION_FAILED" && save.kind === "mistake"));
      if (isStale) {
        mark(false, false);
        const gone = await readAll(
          run,
          now.drafts.map(({ importId }) => importId),
        );
        if (isOver(run)) return false;
        if (gone !== undefined && isElsewhere(gone)) return false;
        setView({ kind: "check", isChanged: true });
      }
      if (isLast || !isKept) draw();
      return isKept;
    });
    answers.current = turn.catch(() => undefined);
    return turn;
  };

  /** Items whose question was answered with the columns: nothing here ever asked the store. */
  const settledBefore = (run: Run, ones: ReadonlyMap<string, DraftItem>): void => {
    const now = known.current;
    if (isOver(run) || now === undefined) return;
    now.asked = new Map([...now.asked].filter(([id]) => !ones.has(id)));
    draw();
  };

  /**
   * Called right one by one, as the service takes them; the first that does not arrive ends it.
   * Answers the ones that did, as they are then.
   */
  const arePricesRight = async (
    ones: readonly Sorted[],
  ): Promise<ReadonlyMap<string, DraftItem>> => {
    const mine = ones.filter(isJustHigh);
    const right = new Map<string, DraftItem>();
    if (mine.length === 0) return right;
    const count = (prices: Check["prices"]): void => {
      busy.current = { ...busy.current, prices };
      draw();
    };
    for (const [n, one] of mine.entries()) {
      count({ n, total: mine.length });
      if (!(await answer(one, { kind: "right" }, false))) break;
      const now = itemsIn(openNow()).find(({ id }) => id === one.item.id);
      if (now !== undefined) right.set(now.id, now);
    }
    if (known.current !== undefined) count(undefined);
    return right;
  };

  /** Publishes what was approved and is still open; asked again, it does only what is left. */
  const push = async (start: Outcome): Promise<void> => {
    setView({ kind: "saving" });
    await answers.current;
    const run = begin();
    const door = doorOf(run);
    let now = start;
    const hold = (change: Partial<Outcome>): void => {
      if (isOver(run)) return;
      now = { ...now, ...change };
      setOutcome(now);
    };
    hold({});
    const pause = (stop: Stop): void => {
      if (isOver(run) || isElsewhere(stop) || stop.kind === "ended") return;
      setView({
        kind: "paused",
        why: stop.isUnsure || stop.code === "UNAVAILABLE" ? "unsure" : "refused",
        code: stop.code,
      });
    };
    const ids = (known.current?.drafts ?? []).map(({ importId }) => importId);
    // As they are at this moment: another device may have changed them, or published them.
    const stop = await readAll(run, ids);
    if (isOver(run)) return;
    if (stop !== undefined) {
      pause(stop);
      return;
    }
    const sorted = draw();
    // Saved by a call that nobody heard answered, or by another device at the same moment.
    const landed = sorted.filter(
      ({ item, state }) =>
        state === "saved" && now.approved.has(item.id) && now.results[item.id] === undefined,
    );
    hold({
      results: {
        ...now.results,
        ...Object.fromEntries(landed.map(({ item }) => [item.id, landedAs(item)])),
      },
    });
    const left = sorted.filter(
      ({ item, state }) =>
        now.approved.has(item.id) && state !== "saved" && now.results[item.id] !== "refused",
    );
    const isAsSeen = (one: Sorted): boolean => {
      const seen = now.approved.get(one.item.id);
      return seen !== undefined && lookOf(seen) === lookOf(one);
    };
    // One that would have changed nothing, and now would, only waits: nobody counted on it.
    if (left.some((one) => !isAsSeen(one) && now.approved.get(one.item.id)?.state === "ready")) {
      setView({ kind: "check", isChanged: true });
      return;
    }
    const todo = left.filter(isAsSeen).map(({ item }) => item);
    const came = await publishItems(door, todo, (results, products) => {
      const lists = known.current;
      if (isOver(run) || lists === undefined) return;
      lists.drafts = lists.drafts.map((draft) => ({
        ...draft,
        items: draft.items.map((item) =>
          products[item.id] === undefined
            ? item
            : { ...item, state: "published", publishedId: products[item.id] },
        ),
      }));
      const no = Object.keys(results).filter((id) => results[id] === "refused");
      lists.said = { ...lists.said, refused: new Set([...lists.said.refused, ...no]) };
      hold({ results: { ...now.results, ...results } });
    });
    if (isOver(run)) return;
    if (came !== undefined) {
      draw();
      pause(came);
      return;
    }
    for (const item of itemsIn(known.current?.drafts ?? [])) {
      const change = now.approved.get(item.id)?.change;
      const isWanted = change?.kind === "price" && change.isShown === true;
      if (!isWanted || item.publishedId === undefined || now.shown.has(item.id)) continue;
      const shown = await showAgain(door, item.publishedId);
      if (isOver(run)) return;
      if (shown.kind === "read") hold({ shown: new Set([...now.shown, item.id]) });
      else if (shown.kind === "ended" || shown.isUnsure || shown.code === "RATE_LIMITED") {
        pause(shown);
        return;
      } else hold({ unshown: new Set([...now.unshown, item.id]) });
    }
    // The ones it did not take, with why.
    const refused = itemsIn(known.current?.drafts ?? []).filter(
      ({ id }) => now.results[id] === "refused",
    );
    if (refused.length > 0 && known.current !== undefined) {
      const again = await rereadPages(door, known.current.drafts, refused);
      if (isOver(run)) return;
      if (again.kind === "read") known.current.drafts = again.value;
    }
    draw();
    setView({ kind: "done" });
  };

  const say = (one: Sorted, save: Save): Promise<boolean> => answer(one, save);
  /** An answer a draft has no place for: it is this page's until the item is published. */
  const note = (change: Partial<Said>): Promise<boolean> => {
    const now = known.current;
    if (now === undefined) return Promise.resolve(false);
    now.said = { ...now.said, ...change };
    draw();
    return Promise.resolve(true);
  };

  return {
    ...{ view, match, check, outcome, open },
    readOpen: () => void readOpen(),
    pick: (file) => void pick(file),
    setMatch: (change) => {
      // Its answer is on its way: what it was asked with stays.
      if (view.kind === "match" && view.isComparing === true) return;
      setMatchState((had) => {
        if (had === undefined) return undefined;
        // Another price column is another question.
        const isAsked = change.choices?.indexOf("price") === had.choices.indexOf("price");
        const asked =
          change.choices === undefined || isAsked ? {} : { usual: undefined, unit: undefined };
        return { ...had, ...asked, ...change };
      });
      setView({ kind: "match" });
    },
    setSheet: (at) => void setSheet(at),
    setFirstItem: (isFirstItem) => {
      if (match === undefined) return;
      const came = sheetOf(match.records, { isFirstItem });
      if (!came.ok) {
        setView({ kind: "file", problem: { kind: came.problem } });
        return;
      }
      const { sheet } = came;
      const isAlike = sheet.columns.length === match.choices.length;
      const choices = isAlike ? match.choices : guess(sheet.columns);
      // Another price in the column: whether they are dollars or cents is asked of all of them.
      const asked = { usual: undefined, unit: undefined };
      setMatchState({ ...match, ...asked, isFirstItem, sheet, choices });
      setView({ kind: "match" });
    },
    compare: () => void compareFile(),
    toMatch: () => {
      begin();
      setView({ kind: "match" });
    },
    openLists: (ids) => void openLists(ids),
    openAgain: () => {
      const ids = known.current?.drafts.map(({ importId }) => importId) ?? idsIn(location.hash);
      void openLists(ids, false);
    },
    say,
    isSame: (one) => {
      const brand = one.problems.flatMap((p) => (p.kind === "which" ? [p.brand] : []))[0];
      return say(one, { kind: "same", brand });
    },
    isAnother: (one) =>
      // Held against the list by the service, or only by this page.
      one.item.flags.includes("duplicate")
        ? say(one, { kind: "new" })
        : note({ others: new Set([...(known.current?.said.others ?? []), one.item.id]) }),
    arePricesRight: (ones) => void arePricesRight(ones),
    show: (ones) =>
      void note({
        shown: new Set([...(known.current?.said.shown ?? []), ...ones.map(({ item }) => item.id)]),
      }),
    publish: () => {
      // As it is on the screen: what was still being answered is read again with the rest.
      const ones = (check?.sorted ?? []).filter((one) => one.state === "ready" || isQuiet(one));
      void push({
        approved: new Map(ones.map((one) => [one.item.id, one])),
        ...{ results: {}, shown: new Set(), unshown: new Set() },
      });
    },
    carryOn: () => {
      if (outcome !== undefined) void push(outcome);
    },
    throwAway: async (ids) => {
      const isOpen = known.current?.drafts.some(({ importId }) => ids.includes(importId)) === true;
      const run = isOpen ? begin() : { isLive: true };
      for (const id of ids) {
        const came: Came<true> = await throwAway(doorOf(run), id);
        if (came.kind === "ended") ended();
        if (came.kind !== "read") return false;
      }
      if (isOpen) void toFile({ note: "thrown" });
      else {
        setOpen((had) => ({
          ...had,
          lists: had.lists.filter(({ importId }) => !ids.includes(importId)),
        }));
        setView({ kind: "file", note: "thrown" });
        void readOpen();
      }
      return true;
    },
    startOver: () => void toFile(),
  };
}
