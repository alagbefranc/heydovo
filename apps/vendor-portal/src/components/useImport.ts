"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { Location, ProductRow } from "../lib/catalogue";
import { post } from "../lib/client";
import type { Lang } from "../lib/i18n";
import { type FileRow, MAX_BYTES, type ReadProblem, readCsv } from "../lib/import-csv";
import {
  type Draft,
  approve,
  dropImport,
  edit,
  finish,
  isUnderWay,
  keepImport,
  newDraft,
  readImport,
} from "../lib/import-draft";
import { type Item, type Sorted, itemsOf, maybeCents, sortItems } from "../lib/import-items";
import {
  type Door,
  type Progress,
  cutBatches,
  listOf,
  publish,
  saveAlone,
} from "../lib/import-publish";
import {
  type Choice,
  type Sheet,
  type SheetProblem,
  choicesFor,
  guess,
  rememberChoices,
  sheetOf,
} from "../lib/import-sheet";

export interface FileProblem {
  kind: ReadProblem | SheetProblem | "unread";
  row?: number | undefined;
}

export type View =
  | { kind: "opening" }
  /** The store's list could not be read. */
  | { kind: "failed" }
  | { kind: "file"; isReading?: boolean; problem?: FileProblem }
  | { kind: "match"; isComparing?: boolean; code?: string }
  | { kind: "check" }
  | { kind: "saving" }
  /**
   * Part of it is saved: "away" was left before the rest was, "busy" waits for another tab, "full"
   * has no room to keep the list.
   */
  | { kind: "paused"; why: "away" | "unsure" | "refused" | "busy" | "full"; code: string }
  | { kind: "done" };

/** A file on its way to being items: what its columns are, and what is the same for all of them. */
export interface Match {
  /** The file as it was read: the store can say its first row is an item. */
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

export interface Check {
  draft: Draft;
  sorted: Sorted[];
  /** Items that needed the store at some point: they stay where it settled them. */
  asked: ReadonlySet<number>;
}

export interface Import {
  view: View;
  match: Match | undefined;
  check: Check | undefined;
  pick: (file: File) => void;
  setMatch: (change: Partial<Match>) => void;
  setFirstItem: (isItem: boolean) => void;
  /** The matched columns as items, held against the store's list. */
  compare: () => void;
  toMatch: () => void;
  /** Back to the check, with the store's list as it is now. */
  open: () => void;
  change: (ids: readonly number[], change: Partial<Item>) => void;
  publish: () => void;
  carryOn: () => void;
  startOver: () => void;
}

/**
 * "Add many at once", from the file to the last batch. The list lives in this tab from the check
 * on (src/lib/import-draft.ts), so a reload lands where the store was.
 */
export function useImport({
  lang,
  locations,
  startAt,
  category,
  tax,
  ended,
}: {
  lang: Lang;
  locations: readonly Location[];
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
  /** The store's list, as last read. */
  const held = useRef<ProductRow[]>([]);
  /** The match the items were made of: going back without a change keeps what was typed. */
  const made = useRef("");
  /** The save under way: one page saves at a time, and none once it is left. */
  const running = useRef<{ isLive: boolean } | undefined>(undefined);

  const show = useCallback((draft: Draft, asked: ReadonlySet<number>): void => {
    const sorted = sortItems(draft.items, held.current, draft.progress);
    const needs = sorted.filter(({ state }) => state === "needs").map(({ item }) => item.id);
    keepImport(window.sessionStorage, draft);
    setCheck({ draft, sorted, asked: new Set([...asked, ...needs]) });
  }, []);

  const doorOf = (run: { isLive: boolean }): Door => ({
    // A page that was left sends nothing more: what it had sent has its key in the kept list.
    post: (path, body) =>
      run.isLive ? post(path, body) : Promise.resolve({ ok: false, status: 400, code: "LEFT" }),
    newKey: () => crypto.randomUUID(),
    wait: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
  });
  const begin = useCallback((): { isLive: boolean } => {
    if (running.current !== undefined) running.current.isLive = false;
    running.current = { isLive: true };
    return running.current;
  }, []);
  useEffect(
    () => () => {
      if (running.current !== undefined) running.current.isLive = false;
    },
    [],
  );

  const openDraft = useCallback(
    async (draft: Draft): Promise<void> => {
      setView({ kind: "opening" });
      const run = begin();
      const read = await listOf(doorOf(run), draft.locationId)();
      if (!run.isLive) return;
      if (read.kind === "ended") {
        ended();
        return;
      }
      if (read.kind === "stopped") {
        setCheck({ draft, sorted: [], asked: new Set() });
        setView({ kind: "failed" });
        return;
      }
      held.current = read.rows;
      show(draft, new Set());
      setView({ kind: "check" });
    },
    [begin, ended, show],
  );

  useEffect(() => {
    const draft = readImport(
      window.sessionStorage,
      locations.map(({ id }) => id),
    );
    if (draft === undefined) setView({ kind: "file" });
    else if (isUnderWay(draft)) {
      setCheck({ draft, sorted: [], asked: new Set() });
      setView({ kind: "paused", why: "away", code: "" });
    } else void openDraft(draft);
  }, [locations, openDraft]);

  const pick = async (file: File): Promise<void> => {
    const wrong = (kind: FileProblem["kind"], row?: number): void => {
      setView({ kind: "file", problem: { kind, row } });
    };
    if (file.size > MAX_BYTES) {
      wrong("tooBig");
      return;
    }
    setView({ kind: "file", isReading: true });
    try {
      const read = readCsv(new Uint8Array(await file.arrayBuffer()));
      if (!read.ok) {
        wrong(read.problem, read.line);
        return;
      }
      const came = sheetOf(read.records);
      if (!came.ok) {
        wrong(came.problem);
        return;
      }
      const choices = await choicesFor(window.localStorage, came.sheet.columns);
      setMatchState({
        ...{ records: read.records, isFirstItem: false, sheet: came.sheet, choices },
        ...{ tax, locationId: startAt },
      });
      setView({ kind: "match" });
    } catch {
      // Moved, or on a drive that is gone.
      wrong("unread");
    }
  };

  const compare = async (): Promise<void> => {
    if (match === undefined) return;
    const { sheet, choices, locationId, unit } = match;
    setView({ kind: "match", isComparing: true });
    await rememberChoices(window.localStorage, sheet.columns, choices);
    const run = begin();
    const read = await listOf(doorOf(run), locationId)();
    if (!run.isLive) return;
    if (read.kind === "ended") {
      ended();
      return;
    }
    if (read.kind === "stopped") {
      setView({ kind: "match", code: read.code });
      return;
    }
    held.current = read.rows;
    const usual = unit === undefined ? maybeCents(sheet, choices, read.rows) : undefined;
    if (usual !== undefined) {
      setMatchState({ ...match, usual });
      setView({ kind: "match" });
      return;
    }
    const from = JSON.stringify([choices, match.tax, locationId, unit, match.isFirstItem]);
    const isSame = check !== undefined && made.current === from;
    made.current = from;
    show(
      isSame
        ? check.draft
        : newDraft(
            locationId,
            category,
            itemsOf(sheet, choices, { tax: match.tax, lang, isCents: unit === "cents" }),
          ),
      isSame ? check.asked : new Set(),
    );
    setView({ kind: "check" });
  };

  const save = async (start: Draft): Promise<void> => {
    const run = begin();
    setView({ kind: "saving" });
    let draft = start;
    /** Answers whether it is kept: a page that was left keeps nothing over the one open now. */
    const hold = (next: Draft): boolean => {
      if (!run.isLive) return false;
      draft = next;
      setCheck((had) => ({
        ...{ sorted: had?.sorted ?? [], asked: had?.asked ?? new Set() },
        draft: next,
      }));
      return keepImport(window.sessionStorage, next);
    };
    hold(start);
    const came = await saveAlone(
      // Not in every browser this page opens in.
      "locks" in navigator ? navigator.locks : undefined,
      start.locationId,
      () =>
        publish(doorOf(run), {
          ...{ locationId: start.locationId, category: start.category, items: start.items },
          ...{ approved: start.approved, progress: start.progress },
          keep: (progress: Progress) => hold({ ...draft, progress }),
        }),
    );
    if (!run.isLive) return;
    if (came === "busy") {
      setView({ kind: "paused", why: "busy", code: "" });
    } else if (came.kind === "ended") {
      ended();
    } else if (came.kind === "stopped") {
      const why = came.code === "NOT_KEPT" ? "full" : came.isUnsure ? "unsure" : "refused";
      setView({ kind: "paused", why, code: came.code });
    } else {
      hold(finish(draft));
      if (draft.left.length === 0) dropImport(window.sessionStorage);
      setView({ kind: "done" });
    }
  };

  return {
    view,
    match,
    check,
    pick: (file) => void pick(file),
    setMatch: (change) => {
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
      setMatchState({ ...match, isFirstItem, sheet, choices });
      setView({ kind: "match" });
    },
    compare: () => void compare(),
    toMatch: () => {
      setView({ kind: "match" });
    },
    open: () => {
      if (check !== undefined) void openDraft(check.draft);
    },
    change: (ids, change) => {
      if (check !== undefined) show(edit(check.draft, ids, change), check.asked);
    },
    publish: () => {
      if (check === undefined) return;
      const cut = (items: Item[], filed: string) =>
        cutBatches(items, filed, () => crypto.randomUUID());
      void save(approve(check.draft, check.sorted, cut));
    },
    carryOn: () => {
      if (check !== undefined) void save(check.draft);
    },
    startOver: () => {
      dropImport(window.sessionStorage);
      made.current = "";
      setMatchState(undefined);
      setCheck(undefined);
      setView({ kind: "file" });
    },
  };
}
