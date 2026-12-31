"use client";

import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { type ReactNode, useLayoutEffect, useState } from "react";

import { type FormError, type Location, TAXES, centsText } from "../lib/catalogue";
import { CATALOGUE_TEXT } from "../lib/catalogue-i18n";
import { type Lang, fill } from "../lib/i18n";
import { type DraftItem, type Input, corrected } from "../lib/import-draft";
import {
  IMPORT_TEXT,
  blankText,
  countText,
  dayText,
  partText,
  problemText,
} from "../lib/import-i18n";
import { short } from "../lib/import-items";
import { type Problem, type Sorted, isJustHigh } from "../lib/import-sort";
import { money } from "../lib/orders";
import { PriceField } from "./CatalogueSheet";
import { ThrowAway } from "./ImportOpen";
import { MOST, More, Names, Notice, type StepProps, StepTitle, itemName } from "./ImportSteps";
import type { Check, Import, View } from "./useImport";

const ALL: readonly Input[] = ["name", "price", "size", "tax", "description", "brand"];

/** The fields that settle each thing; none for one that is answered with a button. */
const FIXES: Readonly<Record<Problem["kind"], readonly Input[]>> = {
  name: ["name"],
  nameLong: ["name"],
  price: ["price"],
  size: ["size"],
  brand: ["brand"],
  description: ["description"],
  tax: ["tax"],
  unusual: ["price"],
  twice: ["size", "brand"],
  sale: ["price"],
  alike: ["size"],
  which: [],
  word: [],
  refused: ALL,
};
const ERRORS: Readonly<Partial<Record<Problem["kind"], FormError>>> = {
  name: "errName",
  nameLong: "errLong",
  price: "errPrice",
  size: "errLong",
  brand: "errLong",
  description: "errLong",
  tax: "errTax",
};

/** The texts a word stands in, to change it there; all of them when it is written another way. */
function holding({ name, size, brand, description }: DraftItem, word: string): Input[] {
  const plain = (text: string): string =>
    text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const texts = { name, size, brand, description };
  const fields = Object.keys(texts) as (keyof typeof texts)[];
  const found = fields.filter((field) => plain(texts[field]).includes(plain(word)));
  return found.length > 0 ? found : fields;
}

/** It is hidden on the store's list, and stays so. */
const isHidden = ({ state, held, change }: Sorted): boolean =>
  held?.active === false &&
  !(change?.kind === "price" && change.isShown === true) &&
  (state === "same" || state === "ready");

/** Focus where the store goes on: the first of these there is. */
function focusFirst(selectors: readonly string[]): void {
  for (const selector of selectors) {
    const found = document.querySelector<HTMLElement>(selector);
    if (found === null) continue;
    found.focus();
    return;
  }
}
/** The next one that needs the store; after the last, the heading that says all is settled. */
const nextIn = (group: string): string[] => [
  `[aria-labelledby="vp-imp-${group}"] .vp-imp-need :is(input, textarea, button)`,
  `#vp-imp-${group}`,
];
/** The next hidden one; after the last, what is ready. */
const NEXT_HIDDEN = [
  '[aria-labelledby="vp-imp-hidden"] .vp-imp-row__edit',
  ...["#vp-imp-ready", "#vp-imp-needs"],
];
const rowId = ({ id }: DraftItem): string => `vp-imp-${id}`;
/** Whether the store is still where it answered from: an answer comes back a moment later. */
const isStillAt = (item: DraftItem): boolean => {
  const at = document.activeElement;
  const row = document.getElementById(rowId(item));
  return at === null || at === document.body || row === null || row.contains(at);
};

/** What needs the store first, then what is ready, then what will not change. */
export function CheckStep({
  lang,
  title,
  list,
  view,
  locations,
}: StepProps & {
  view: Extract<View, { kind: "check" }>;
  locations: readonly Location[];
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  /** The one ready item being typed over. */
  const [open, setOpen] = useState<string | undefined>(undefined);
  const [said, setSaid] = useState("");
  /**
   * Where the focus goes as the row it was in is drawn anew: before that it would be lost, and a
   * moment later it would be taken from someone who has gone on to another row.
   */
  const [toFocus, setToFocus] = useState<readonly string[]>([]);
  useLayoutEffect(() => {
    focusFirst(toFocus);
  }, [toFocus]);
  const focusOn = (...selectors: string[]): void => {
    setToFocus(selectors);
  };
  const { check } = list;
  if (check === undefined) return null;
  const { sorted, asked, busy, failed, prices } = check;

  const of = (...states: Sorted["state"][]): Sorted[] =>
    sorted.filter((one) => !asked.has(one.item.id) && states.includes(one.state) && !isHidden(one));
  // What is on the store's list by now is not here to be checked.
  const inGroup = (group: "needs" | "words"): Sorted[] =>
    sorted.filter(({ item, state }) => asked.get(item.id) === group && state !== "saved");
  const mine = inGroup("needs");
  const worded = inGroup("words");
  const needs = mine.filter(({ state }) => state === "needs");
  const words = worded.filter(({ state }) => state === "needs");
  const ready = of("ready").sort(
    (a, b) => Number(b.change?.kind === "price") - Number(a.change?.kind === "price"),
  );
  const same = of("same");
  const out = of("out");
  const count = sorted.filter(({ state }) => state === "ready").length;
  const hidden = sorted.filter((one) => !asked.has(one.item.id) && isHidden(one));
  /** Prices that only look high, which the store can say are right in one go: never a word. */
  const dear = needs.filter(isJustHigh);
  const isBusy = busy.size > 0 || prices !== undefined;
  /** Nothing to publish and nothing to settle, but the list is still open: publishing closes it. */
  const isLeftover =
    count + needs.length + words.length === 0 &&
    sorted.some(({ state, item }) => state === "same" && item.state === "ready");

  /** Says it, and goes on to `next` once it is kept. */
  const settle = async (one: Sorted, answer: Promise<boolean>, ...next: string[]) => {
    setSaid("");
    const isKept = await answer;
    if (isKept && next.length > 0 && isStillAt(one.item)) focusOn(...next);
    return isKept;
  };
  const leave = (one: Sorted, ...next: string[]): void => {
    void settle(one, list.say(one, { kind: "leave" }), ...next).then((isKept) => {
      if (isKept) setSaid(`${itemName(lang, one.item)}: ${t.outBadge}`);
    });
  };
  const showAgain = (ones: readonly Sorted[]): void => {
    list.show(ones);
    setSaid(t.shownBadge);
    focusOn(...NEXT_HIDDEN);
  };

  const line = (one: Sorted, badge?: string): ReactNode => (
    <Row
      key={one.item.id}
      {...{ lang, one, badge }}
      isBusy={busy.has(one.item.id)}
      isFailed={failed.has(one.item.id)}
      isOpen={open === one.item.id}
      onOpen={() => {
        setOpen(one.item.id);
        focusOn(`#${rowId(one.item)} input`);
      }}
      onClose={() => {
        setOpen(undefined);
        focusOn(`#${rowId(one.item)} .vp-imp-row__edit`);
      }}
      onSave={(fields) => settle(one, list.say(one, { kind: "fields", fields }))}
      onLeave={() => {
        leave(one);
      }}
      onBack={() => {
        void settle(one, list.say(one, { kind: "back" }));
      }}
      {...(isHidden(one)
        ? {
            onShow: () => {
              showAgain([one]);
            },
          }
        : {})}
    />
  );
  const settled = (one: Sorted): ReactNode =>
    line(
      one,
      isHidden(one)
        ? CATALOGUE_TEXT[lang].hidden
        : one.state === "out"
          ? t.outBadge
          : one.state === "same"
            ? t.sameTitle
            : t.readyBadge,
    );
  const need = (one: Sorted, group: "needs" | "words"): ReactNode =>
    one.state === "needs" ? (
      <Need
        key={one.item.id}
        {...{ lang, one, list }}
        isBusy={busy.has(one.item.id)}
        isFailed={failed.has(one.item.id)}
        onSettle={(answer) => settle(one, answer, ...nextIn(group))}
        onLeave={() => {
          leave(one, ...nextIn(group));
        }}
      />
    ) : (
      settled(one)
    );

  return (
    <>
      {view.isChanged === true ? <Notice role="alert" status="info" title={t.changed} /> : null}
      <Summary {...{ lang, title, list, locations, check }}>
        {count + needs.length + words.length === 0 &&
        same.length + hidden.length + (check.aside?.same.length ?? 0) > 0
          ? t.allSame
          : t.checkBody}
      </Summary>

      {mine.length === 0 ? null : (
        <Part id="needs" title={t.needsTitle} count={needs.length}>
          <Text as="p" role="status" color="secondary" className="vp-card__body">
            {prices !== undefined
              ? partText(lang, "pricesKept", prices.n, prices.total)
              : needs.length === 0
                ? t.needsDone
                : t.needsBody}
          </Text>
          <Rows lang={lang} label={t.needsTitle} rows={mine}>
            {(one) => need(one, "needs")}
          </Rows>
          {dear.length < 2 && prices === undefined ? null : (
            <Button
              className="vp-btn vp-btn--secondary vp-imp__more"
              label={fill(t.pricesRight, { n: String(prices?.total ?? dear.length) })}
              variant="secondary"
              isLoading={prices !== undefined}
              onClick={() => {
                list.arePricesRight(dear);
              }}
            />
          )}
        </Part>
      )}

      {worded.length === 0 ? null : (
        <Part id="words" title={t.wordsTitle} count={words.length}>
          <Text as="p" role="status" color="secondary" className="vp-card__body">
            {words.length === 0 ? t.needsDone : `${t.wordsBody} ${t.wordsKept}`}
          </Text>
          <Rows lang={lang} label={t.wordsTitle} rows={worded}>
            {(one) => need(one, "words")}
          </Rows>
        </Part>
      )}

      {hidden.length === 0 ? null : (
        <Part id="hidden" title={t.hiddenTitle} count={hidden.length}>
          <Text as="p" color="secondary" className="vp-card__body">
            {t.hiddenBody}
          </Text>
          <Rows lang={lang} label={t.hiddenTitle} rows={hidden}>
            {(one) => line(one)}
          </Rows>
          {hidden.length < 2 ? null : (
            <Button
              className="vp-btn vp-btn--secondary vp-imp__more"
              label={t.showAll}
              variant="secondary"
              onClick={() => {
                showAgain(hidden);
              }}
            />
          )}
        </Part>
      )}

      {ready.length === 0 && (count > 0 || needs.length + words.length === 0) ? null : (
        <Part id="ready" title={t.readyTitle} count={ready.length}>
          {ready.length === 0 ? (
            <Text as="p" color="secondary" className="vp-card__body">
              {t.readyNone}
            </Text>
          ) : (
            <Rows lang={lang} label={t.readyTitle} rows={ready}>
              {(one) => line(one)}
            </Rows>
          )}
        </Part>
      )}

      <Same lang={lang} rows={same} aside={check.aside} />
      {out.length === 0 ? null : (
        <Fold title={t.outTitle} count={out.length}>
          <Rows lang={lang} label={t.outTitle} rows={out}>
            {(one) => line(one)}
          </Rows>
        </Fold>
      )}

      <VisuallyHidden role="status">{said}</VisuallyHidden>
      {count === 0 && !isLeftover ? null : (
        <div className="vp-imp__do vp-imp__do--bar">
          <Button
            className="vp-btn"
            label={count === 0 ? t.finish : countText(lang, "publish", count)}
            variant="primary"
            size="lg"
            isDisabled={isBusy}
            onClick={list.publish}
          />
        </div>
      )}
    </>
  );
}

/** What this list is, how long it is kept, what of the file is not here, and the ways out of it. */
function Summary({
  lang,
  title,
  list,
  locations,
  check: { drafts, aside, locationId },
  children,
}: StepProps & {
  locations: readonly Location[];
  check: Check;
  children: string;
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  const place = locations.find(({ id }) => id === locationId)?.label;
  const until = drafts.map(({ expiresAt }) => expiresAt).sort()[0];
  const about = [
    children,
    ...(locations.length > 1 && place !== undefined ? [fill(t.checkFor, { place })] : []),
    ...(until === undefined ? [] : [fill(t.checkKept, { date: dayText(until, lang) })]),
  ];
  const cleaned = aside?.cleaned ?? [];
  const blank = aside?.blank ?? [];
  return (
    <Card className="vp-card">
      <StepTitle title={title}>{t.checkTitle}</StepTitle>
      <Text as="p" color="secondary" className="vp-card__body">
        {about.join(" ")}
      </Text>
      {blank.length === 0 ? null : (
        <Text as="p" color="secondary" className="vp-card__body">
          {blankText(lang, blank)}
        </Text>
      )}
      {cleaned.length === 0 ? null : (
        <>
          <Text as="p" color="secondary" className="vp-card__body">
            {countText(lang, "cleaned", cleaned.length)}
          </Text>
          <Names
            lang={lang}
            title={t.cleanedTitle}
            items={cleaned.map(({ row, name, was }) => ({
              ...{ key: row, name },
              under: fill(t.cleanedWas, { was }),
            }))}
          />
        </>
      )}
      <div className="vp-imp__do vp-imp__do--card">
        <Button
          className="vp-btn vp-btn--secondary"
          label={list.match === undefined ? t.otherFile : t.toColumns}
          variant="secondary"
          onClick={list.match === undefined ? list.startOver : list.toMatch}
        />
        {drafts.length === 0 ? null : (
          <ThrowAway
            {...{ lang, list }}
            ids={drafts.map(({ importId }) => importId)}
            label={t.throwThis}
          />
        )}
      </div>
    </Card>
  );
}

/** What changes nothing: found so in the file, or among the drafts since. */
function Same({
  lang,
  rows,
  aside,
}: {
  lang: Lang;
  rows: readonly Sorted[];
  aside: Check["aside"];
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  const under = (size: string, cents: number | undefined, more = ""): string =>
    [short(size), cents === undefined ? "" : money(cents, lang), more]
      .filter((text) => text !== "")
      .join(" · ");
  const items = [
    ...rows.map(({ item: { id, name, size, cents } }) => ({
      ...{ key: id, name, under: under(size, cents) },
    })),
    ...(aside?.same ?? []).map(({ row, name, size, cents }) => ({
      ...{ key: row, name, under: under(size, cents) },
    })),
    ...(aside?.twice ?? []).map(({ row, name, size, cents }) => ({
      ...{ key: row, name, under: under(size, cents, t.twiceNote) },
    })),
  ];
  if (items.length === 0) return null;
  return (
    <Fold title={t.sameTitle} count={items.length} body={t.sameBody}>
      <Rows lang={lang} label={t.sameTitle} rows={items}>
        {({ key, name, under }) => (
          <ListItem
            key={key}
            className="vp-draft"
            label={itemName(lang, { name })}
            description={under}
          />
        )}
      </Rows>
    </Fold>
  );
}

function Part({
  id,
  title,
  count,
  children,
}: {
  id: string;
  title: string;
  count: number;
  children: ReactNode;
}): ReactNode {
  return (
    <Card className="vp-card" role="region" aria-labelledby={`vp-imp-${id}`}>
      <div className="vp-imp__head">
        <Heading
          level={2}
          id={`vp-imp-${id}`}
          tabIndex={-1}
          className="vp-card__title vp-imp__title"
        >
          {title}
        </Heading>
        <Badge className="vp-badge" label={String(count)} />
      </div>
      {children}
    </Card>
  );
}

function Fold({
  title,
  count,
  body,
  children,
}: {
  title: string;
  count: number;
  body?: string;
  children: ReactNode;
}): ReactNode {
  return (
    <Card className="vp-card vp-imp__closed">
      <Collapsible
        className="vp-imp__fold"
        trigger={`${title} (${String(count)})`}
        defaultIsOpen={false}
      >
        {body === undefined ? null : (
          <Text as="p" color="secondary" className="vp-card__body">
            {body}
          </Text>
        )}
        {children}
      </Collapsible>
    </Card>
  );
}

function Rows<T>({
  lang,
  label,
  rows,
  children,
}: {
  lang: Lang;
  label: string;
  rows: readonly T[];
  children: (one: T) => ReactNode;
}): ReactNode {
  const [most, setMost] = useState(MOST);
  return (
    <>
      <List className="vp-rows vp-imp__rows" edge="flush" aria-label={label}>
        {rows.slice(0, most).map(children)}
      </List>
      <More
        lang={lang}
        isShown={rows.length > most}
        onMore={() => {
          setMost(most + MOST);
        }}
      />
    </>
  );
}

/** An item that is settled: what will be saved, or that it is left out. */
function Row({
  lang,
  one,
  badge,
  isBusy,
  isFailed,
  isOpen,
  onOpen,
  onClose,
  onSave,
  onLeave,
  onBack,
  onShow,
}: {
  lang: Lang;
  one: Sorted;
  badge: string | undefined;
  isBusy: boolean;
  isFailed: boolean;
  isOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
  onSave: (fields: Record<string, unknown>) => Promise<boolean>;
  onLeave: () => void;
  onBack: () => void;
  /** For one that is hidden on the store's list: customers see it again. */
  onShow?: () => void;
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  const c = CATALOGUE_TEXT[lang];
  const { item, state, change } = one;
  const name = itemName(lang, item);
  const id = rowId(item);
  if (isOpen)
    return (
      <li id={id} className="vp-imp-need vp-imp-need--ready">
        <ItemForm
          {...{ lang, item, isBusy, isFailed, onSave }}
          // One the store has already: only its price is taken from the file.
          fields={change?.kind === "price" ? ["price"] : ALL}
          problems={[]}
          onDone={onClose}
        >
          <Button
            className="vp-btn vp-imp__quiet"
            type="button"
            label={c.cancel}
            variant="ghost"
            isDisabled={isBusy}
            onClick={onClose}
          />
        </ItemForm>
      </li>
    );
  const { cents } = item;
  const isNewPrice = change?.kind === "price" && change.was !== change.cents;
  const isShown = change?.kind === "price" && change.isShown === true;
  /** Nothing but its price is under its name; on a computer that has its own place. */
  const isBare = item.size === "" && badge === undefined && !isNewPrice && !isShown && !isFailed;
  const price =
    cents === undefined ? null : isNewPrice ? (
      <span className="vp-item__sale">
        <VisuallyHidden>{t.newPrice}</VisuallyHidden>
        <span className="vp-money">{money(cents, lang)}</span>
        <VisuallyHidden>{c.price}</VisuallyHidden>
        <s>{money(change.was, lang)}</s>
      </span>
    ) : (
      <span className="vp-money">{money(cents, lang)}</span>
    );
  return (
    <ListItem
      id={id}
      className="vp-draft vp-imp-row"
      label={name}
      description={
        <span className={isBare ? "vp-imp-row__meta vp-imp-row__phone" : "vp-imp-row__meta"}>
          {item.size === "" ? null : <span>{short(item.size)}</span>}
          <span className="vp-imp-row__phone">{price}</span>
          {badge === undefined ? null : <Badge className="vp-badge" label={badge} />}
          {isNewPrice ? <Badge className="vp-badge" label={t.newPrice} /> : null}
          {isShown ? <Badge className="vp-badge" label={t.shownBadge} /> : null}
          {isFailed ? <span role="alert">{t.itemFailed}</span> : null}
        </span>
      }
      endContent={
        <span className="vp-draft__end">
          <span className="vp-imp-row__price">{price}</span>
          {onShow !== undefined ? (
            <Button
              className="vp-btn vp-btn--secondary vp-imp-row__edit"
              label={fill(t.showAgainName, { name })}
              variant="secondary"
              isDisabled={isBusy}
              onClick={onShow}
            >
              {t.showAgain}
            </Button>
          ) : state === "out" ? (
            <Button
              className="vp-btn vp-btn--secondary vp-imp-row__edit"
              label={fill(t.putBackName, { name })}
              variant="secondary"
              isDisabled={isBusy}
              onClick={onBack}
            >
              {t.putBack}
            </Button>
          ) : (
            <>
              <Button
                className="vp-btn vp-btn--secondary vp-imp-row__edit"
                label={fill(t.editName, { name })}
                variant="secondary"
                isDisabled={isBusy}
                onClick={onOpen}
              >
                {c.edit}
              </Button>
              <IconButton
                label={fill(t.leaveOutName, { name })}
                variant="ghost"
                icon={<Icon icon="close" aria-hidden />}
                isDisabled={isBusy}
                onClick={onLeave}
              />
            </>
          )}
        </span>
      }
    />
  );
}

/** An item that needs the store: why, and only the fields that settle it. */
function Need({
  lang,
  one,
  list,
  isBusy,
  isFailed,
  onSettle,
  onLeave,
}: {
  lang: Lang;
  one: Sorted;
  list: Import;
  isBusy: boolean;
  isFailed: boolean;
  /** Given an answer on its way; says whether it was kept. */
  onSettle: (answer: Promise<boolean>) => Promise<boolean>;
  onLeave: () => void;
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  const { item, problems } = one;
  const id = rowId(item);
  const name = itemName(lang, item);
  const kinds = problems.map(({ kind }) => kind);
  const words = problems.flatMap((problem) => (problem.kind === "word" ? problem.words : []));
  const wanted = new Set([
    ...kinds.flatMap((kind) => FIXES[kind]),
    ...words.flatMap((word) => holding(item, word)),
  ]);
  const fields = ALL.filter((field) => wanted.has(field));
  const isWhich = kinds.includes("which");
  /** Told apart by its brand and its price, where that is the question. */
  const about = [
    short(item.size),
    ...(isWhich ? [short(item.brand), money(item.cents ?? 0, lang)] : []),
  ].filter((text) => text !== "");
  const answer = (label: string, say: () => Promise<boolean>, full = label): ReactNode => (
    <Button
      className="vp-btn vp-btn--secondary"
      type="button"
      label={full}
      variant="secondary"
      isDisabled={isBusy}
      onClick={() => {
        void onSettle(say());
      }}
    >
      {label}
    </Button>
  );
  const buttons = (
    <>
      {/* A word is answered on its own line, never with anything else. */}
      {kinds.includes("unusual")
        ? answer(
            t.priceRight,
            () => list.say(one, { kind: "right" }),
            fill(t.priceRightName, { name }),
          )
        : null}
      {isWhich ? answer(t.itsSame, () => list.isSame(one)) : null}
      {isWhich || kinds.includes("alike") ? answer(t.itsNew, () => list.isAnother(one)) : null}
      <Button
        className="vp-btn vp-imp__quiet"
        type="button"
        label={fill(t.leaveOutName, { name })}
        variant="ghost"
        isDisabled={isBusy}
        onClick={onLeave}
      >
        {t.leaveOut}
      </Button>
    </>
  );
  return (
    <li id={id} className="vp-imp-need" aria-labelledby={`${id}-title`} aria-busy={isBusy}>
      <Text as="p" weight="semibold" id={`${id}-title`} className="vp-imp-need__name">
        {name}
        {about.length === 0 ? null : (
          <span className="vp-item__meta vp-imp-need__size">{about.join(" · ")}</span>
        )}
      </Text>
      {problems.map((problem) =>
        problem.kind === "word" ? null : (
          <Text as="p" key={problem.kind} className="vp-imp-need__why">
            {problemText(lang, problem, { ...item, name })}
          </Text>
        ),
      )}
      {words.map((word) => (
        <div key={word} className="vp-imp-word">
          <Text as="p" className="vp-imp-need__why">
            {fill(t.p_word, { word: short(word) })}
          </Text>
          {answer(
            t.mistake,
            () => list.say(one, { kind: "mistake", word }),
            fill(t.mistakeName, { word: short(word), name }),
          )}
        </div>
      ))}
      {fields.length === 0 ? (
        <>
          {isFailed ? <NotSaved lang={lang} /> : null}
          <div className="vp-imp__do vp-imp__do--card">{buttons}</div>
        </>
      ) : (
        <ItemForm
          {...{ lang, item, fields, isBusy, isFailed }}
          problems={kinds}
          onSave={(all) => onSettle(list.say(one, { kind: "fields", fields: all }))}
        >
          {buttons}
        </ItemForm>
      )}
    </li>
  );
}

const NotSaved = ({ lang }: { lang: Lang }): ReactNode => (
  <Text as="p" role="alert" className="vp-imp-need__why">
    {IMPORT_TEXT[lang].itemFailed}
  </Text>
);

/** An item's fields where it stands in the list. What is typed counts once Done is pressed. */
function ItemForm({
  lang,
  item,
  fields,
  problems,
  isBusy,
  isFailed,
  onSave,
  onDone,
  children,
}: {
  lang: Lang;
  item: DraftItem;
  fields: readonly Input[];
  problems: readonly Problem["kind"][];
  isBusy: boolean;
  isFailed: boolean;
  /** The whole item, as it is now; answers whether it was kept. */
  onSave: (fields: Record<string, unknown>) => Promise<boolean>;
  /** Once it was kept, or when nothing was changed. */
  onDone?: () => void;
  /** The other ways out, beside Done. */
  children: ReactNode;
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  const c = CATALOGUE_TEXT[lang];
  const [values, setValues] = useState<Partial<Record<Input, string>>>({});
  /** Why is already said above the fields; a field says it once Done was pressed on it. */
  const [isTried, setTried] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<Input, FormError>>>({});
  const id = (field: Input): string => `${rowId(item)}-${field}`;
  const valueOf = (field: Input): string =>
    values[field] ?? (field === "price" ? centsText(item.cents, lang) : item[field]);
  const set = (field: Input) => (value: string) => {
    setValues((had) => ({ ...had, [field]: value }));
    setErrors((had) => ({ ...had, [field]: undefined }));
  };
  const errorOf = (field: Input): FormError | undefined => {
    if (errors[field] !== undefined) return errors[field];
    const kind = problems.find((one) => ERRORS[one] !== undefined && FIXES[one].includes(field));
    return isTried && kind !== undefined && values[field] === undefined ? ERRORS[kind] : undefined;
  };
  const status = (field: Input) => {
    const error = errorOf(field);
    return error === undefined
      ? {}
      : {
          status: { type: "error" as const, message: c[error] },
          statusVariant: "detached" as const,
        };
  };
  const text = (field: "name" | "size" | "brand", label: string): ReactNode => (
    <TextInput
      key={field}
      id={id(field)}
      label={label}
      isOptional={field !== "name"}
      value={valueOf(field)}
      onChange={set(field)}
      size="lg"
      {...status(field)}
    />
  );
  const inputs: Readonly<Record<Input, () => ReactNode>> = {
    name: () => text("name", t.field_name),
    size: () => text("size", c.size),
    brand: () => text("brand", c.brand),
    price: () => (
      <PriceField
        key="price"
        lang={lang}
        id={id("price")}
        label={c.price}
        value={valueOf("price")}
        error={errorOf("price")}
        onChange={set("price")}
      />
    ),
    tax: () => (
      <Selector
        key="tax"
        id={id("tax")}
        label={c.tax}
        options={TAXES.map((value) => ({ value, label: c[`tax_${value}`] }))}
        value={valueOf("tax")}
        onChange={set("tax")}
        size="lg"
        {...status("tax")}
      />
    ),
    description: () => (
      <TextArea
        key="description"
        id={id("description")}
        label={c.description}
        isOptional
        rows={3}
        value={valueOf("description")}
        onChange={set("description")}
        size="lg"
        {...status("description")}
      />
    ),
  };
  const submit = (): void => {
    setTried(true);
    const made = corrected(item, values);
    if ("errors" in made) {
      setErrors(made.errors);
      if (Object.keys(made.errors).length === 0) onDone?.();
      return;
    }
    void onSave(made.fields).then((isKept) => {
      if (!isKept) return;
      setValues({});
      setTried(false);
      onDone?.();
    });
  };
  return (
    <form
      className="vp-sheet__body vp-imp-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!isBusy) submit();
      }}
    >
      <div className={fields.length > 1 ? "vp-imp-form__grid" : "vp-imp-form__one"}>
        {fields.map((field) => inputs[field]())}
      </div>
      {isFailed ? <NotSaved lang={lang} /> : null}
      <div className="vp-imp__do vp-imp__do--card">
        <Button
          className="vp-btn vp-btn--secondary"
          type="submit"
          label={t.done}
          variant="secondary"
          isLoading={isBusy}
        />
        {children}
      </div>
    </form>
  );
}
