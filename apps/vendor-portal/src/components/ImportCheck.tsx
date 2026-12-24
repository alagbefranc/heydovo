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
import { type ReactNode, useState } from "react";

import { type FormError, TAXES } from "../lib/catalogue";
import { CATALOGUE_TEXT } from "../lib/catalogue-i18n";
import { type Lang, fill } from "../lib/i18n";
import { IMPORT_TEXT, countText, problemText } from "../lib/import-i18n";
import { type Item, type Problem, type Sorted, cellCents, short, typed } from "../lib/import-items";
import type { Field } from "../lib/import-sheet";
import { money } from "../lib/orders";
import { PriceField } from "./CatalogueSheet";
import { MOST, More, Names, type StepProps, StepTitle, itemName } from "./ImportSteps";

type Input = Field | "tax";
const ALL: readonly Input[] = ["name", "price", "size", "tax", "description", "brand"];

/** The fields that settle each thing; none for one that is only changed on the list itself. */
const FIXES: Readonly<Record<Problem["kind"], readonly Input[]>> = {
  name: ["name"],
  nameLong: ["name"],
  price: ["price"],
  size: ["size"],
  brand: ["brand"],
  description: ["description"],
  tax: ["tax"],
  many: [],
  twice: ["size", "brand"],
  sale: ["price"],
  alike: ["size"],
  which: [],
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

/** It is hidden on the store's list, and stays so. */
const isHidden = ({ item, state, held }: Sorted): boolean =>
  held?.active === false && !item.isShown && (state === "same" || state === "ready");

/** Focus where the store goes on, once the row it was in has changed: the first of these there is. */
const focusOn = (...selectors: string[]): void => {
  requestAnimationFrame(() => {
    for (const selector of selectors) {
      const found = document.querySelector<HTMLElement>(selector);
      if (found === null) continue;
      found.focus();
      return;
    }
  });
};
/** The next one that needs the store; after the last, the heading that says all is settled. */
const NEXT = [".vp-imp-need :is(input, textarea, button)", "#vp-imp-needs"];
/** The next hidden one; after the last, what is ready. */
const NEXT_HIDDEN = [
  '[aria-labelledby="vp-imp-hidden"] .vp-imp-row__edit',
  "#vp-imp-ready",
  "#vp-imp-needs",
];
const EDIT = (id: number): string => `#vp-imp-${String(id)} .vp-imp-row__edit`;

/** What needs the store first, then what is ready, then what will not change. */
export function CheckStep({ lang, title, list }: StepProps): ReactNode {
  const t = IMPORT_TEXT[lang];
  /** The one ready item being typed over. */
  const [open, setOpen] = useState<number | undefined>(undefined);
  const [said, setSaid] = useState("");
  const { check } = list;
  if (check === undefined) return null;
  const { sorted, asked } = check;

  const of = (...states: Sorted["state"][]): Sorted[] =>
    sorted.filter((one) => !asked.has(one.item.id) && states.includes(one.state) && !isHidden(one));
  const mine = sorted.filter(({ item }) => asked.has(item.id));
  const needs = mine.filter(({ state }) => state === "needs");
  const ready = of("ready").sort(
    (a, b) => Number(b.change?.kind === "price") - Number(a.change?.kind === "price"),
  );
  const same = of("same");
  const out = of("out");
  const count = sorted.filter(({ state }) => state === "ready").length;
  const hidden = sorted.filter((one) => !asked.has(one.item.id) && isHidden(one));
  const cleaned = sorted
    .filter(({ item, state }) => item.was !== "" && (state === "ready" || state === "needs"))
    .map(({ item }) => item);

  const leave = (item: Item): void => {
    list.change([item.id], { isOut: true });
    setSaid(`${itemName(lang, item)}: ${t.outBadge}`);
  };
  const putBack = (item: Item): void => {
    list.change([item.id], { isOut: false });
    setSaid("");
  };
  const showAgain = (ones: readonly Sorted[]): void => {
    list.change(
      ones.map(({ item }) => item.id),
      { isShown: true },
    );
    setSaid(t.shownBadge);
    focusOn(...NEXT_HIDDEN);
  };
  /** What was typed is kept; if that settles it, on to the next one. */
  const settle = (item: Item, change: Partial<Item>): void => {
    list.change([item.id], change);
    setSaid("");
    focusOn(...NEXT);
  };

  const line = (one: Sorted, badge?: string): ReactNode => (
    <Row
      key={one.item.id}
      {...{ lang, one, badge }}
      isOpen={open === one.item.id}
      onOpen={() => {
        setOpen(one.item.id);
        focusOn(`#vp-imp-${String(one.item.id)} input`);
      }}
      onClose={(change) => {
        setOpen(undefined);
        if (change !== undefined) list.change([one.item.id], change);
        focusOn(EDIT(one.item.id));
      }}
      onLeave={() => {
        leave(one.item);
      }}
      onBack={() => {
        putBack(one.item);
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

  return (
    <>
      <Card className="vp-card">
        <StepTitle title={title}>{t.checkTitle}</StepTitle>
        <Text as="p" color="secondary" className="vp-card__body">
          {count + needs.length === 0 && same.length + hidden.length > 0 ? t.allSame : t.checkBody}
        </Text>
        {cleaned.length === 0 ? null : (
          <>
            <Text as="p" color="secondary" className="vp-card__body">
              {countText(lang, "cleaned", cleaned.length)}
            </Text>
            <Names
              lang={lang}
              title={t.cleanedTitle}
              items={cleaned}
              describe={({ was }) => fill(t.cleanedWas, { was })}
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
        </div>
      </Card>

      {mine.length === 0 ? null : (
        <Part id="needs" title={t.needsTitle} count={needs.length}>
          <Text as="p" role="status" color="secondary" className="vp-card__body">
            {needs.length === 0 ? t.needsDone : t.needsBody}
          </Text>
          <Rows lang={lang} label={t.needsTitle} rows={mine}>
            {(one) =>
              one.state === "needs" ? (
                <Need
                  key={one.item.id}
                  {...{ lang, one }}
                  onSettle={(change) => {
                    settle(one.item, change);
                  }}
                  onLeave={() => {
                    leave(one.item);
                    focusOn(...NEXT);
                  }}
                />
              ) : (
                line(
                  one,
                  isHidden(one)
                    ? CATALOGUE_TEXT[lang].hidden
                    : one.state === "out"
                      ? t.outBadge
                      : one.state === "same"
                        ? t.sameTitle
                        : t.readyBadge,
                )
              )
            }
          </Rows>
          {needs.length < 2 ? null : (
            <Button
              className="vp-btn vp-btn--secondary vp-imp__more"
              label={t.leaveAll}
              variant="secondary"
              onClick={() => {
                list.change(
                  needs.map(({ item }) => item.id),
                  { isOut: true },
                );
                focusOn(...NEXT);
              }}
            />
          )}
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

      {ready.length === 0 && mine.length + same.length + hidden.length > 0 ? null : (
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

      {same.length === 0 ? null : (
        <Fold title={t.sameTitle} count={same.length} body={t.sameBody}>
          <Rows lang={lang} label={t.sameTitle} rows={same}>
            {(one) => (
              <ListItem
                key={one.item.id}
                className="vp-draft"
                label={itemName(lang, one.item)}
                description={
                  <Meta
                    lang={lang}
                    item={one.item}
                    more={one.isTwice === true ? t.twiceNote : undefined}
                  />
                }
              />
            )}
          </Rows>
        </Fold>
      )}
      {out.length === 0 ? null : (
        <Fold title={t.outTitle} count={out.length}>
          <Rows lang={lang} label={t.outTitle} rows={out}>
            {(one) => line(one)}
          </Rows>
        </Fold>
      )}

      <VisuallyHidden role="status">{said}</VisuallyHidden>
      {count === 0 ? null : (
        <div className="vp-imp__do vp-imp__do--bar">
          <Button
            className="vp-btn"
            label={countText(lang, "publish", count)}
            variant="primary"
            size="lg"
            onClick={list.publish}
          />
        </div>
      )}
    </>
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

function Rows({
  lang,
  label,
  rows,
  children,
}: {
  lang: Lang;
  label: string;
  rows: readonly Sorted[];
  children: (one: Sorted) => ReactNode;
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

/** Under the name of one that will not change: its size, its price, and why it is here. */
function Meta({
  lang,
  item,
  more,
}: {
  lang: Lang;
  item: Item;
  more?: string | undefined;
}): ReactNode {
  const cents = cellCents(item.price);
  const parts = [short(item.size), cents === undefined ? "" : money(cents, lang), more ?? ""];
  return parts.filter((text) => text !== "").join(" · ");
}

/** An item that is settled: what will be saved, or that it is left out. */
function Row({
  lang,
  one,
  badge,
  isOpen,
  onOpen,
  onClose,
  onLeave,
  onBack,
  onShow,
}: {
  lang: Lang;
  one: Sorted;
  badge: string | undefined;
  isOpen: boolean;
  onOpen: () => void;
  /** With what was typed, or nothing. */
  onClose: (change?: Partial<Item>) => void;
  onLeave: () => void;
  onBack: () => void;
  /** For one that is hidden on the store's list: customers see it again. */
  onShow?: () => void;
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  const c = CATALOGUE_TEXT[lang];
  const { item, state, change } = one;
  const name = itemName(lang, item);
  const id = `vp-imp-${String(item.id)}`;
  if (isOpen)
    return (
      <li id={id} className="vp-imp-need vp-imp-need--ready">
        <ItemForm
          lang={lang}
          item={item}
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
            onClick={() => {
              onClose();
            }}
          />
        </ItemForm>
      </li>
    );
  const cents = cellCents(item.price);
  const isNewPrice = change?.kind === "price" && change.was !== change.cents;
  const isShown = change?.kind === "price" && change.isShown === true;
  /** Nothing but its price is under its name; on a computer that has its own place. */
  const isBare = item.size === "" && badge === undefined && !isNewPrice && !isShown;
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
              onClick={onShow}
            >
              {t.showAgain}
            </Button>
          ) : state === "out" ? (
            <Button
              className="vp-btn vp-btn--secondary vp-imp-row__edit"
              label={fill(t.putBackName, { name })}
              variant="secondary"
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
                onClick={onOpen}
              >
                {c.edit}
              </Button>
              <IconButton
                label={fill(t.leaveOutName, { name })}
                variant="ghost"
                icon={<Icon icon="close" aria-hidden />}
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
  one: { item, problems },
  onSettle,
  onLeave,
}: {
  lang: Lang;
  one: Sorted;
  onSettle: (change: Partial<Item>) => void;
  onLeave: () => void;
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  const id = `vp-imp-${String(item.id)}`;
  const kinds = problems.map(({ kind }) => kind);
  const fields = ALL.filter((field) => kinds.some((kind) => FIXES[kind].includes(field)));
  const which = problems.find((problem) => problem.kind === "which");
  /** Ones on the store's list that this one may be. */
  const maybe = problems.flatMap((problem) =>
    problem.kind === "alike" ? problem.ids : problem.kind === "which" ? [problem.id] : [],
  );
  const cents = cellCents(item.price);
  /** Told apart by its brand and its price, where that is the question. */
  const about = [
    short(item.size),
    ...(which === undefined ? [] : [short(item.brand), money(cents ?? 0, lang)]),
  ].filter((text) => text !== "");
  const buttons = (
    <>
      {which === undefined ? null : (
        <Button
          className="vp-btn vp-btn--secondary"
          type="button"
          label={t.itsSame}
          variant="secondary"
          onClick={() => {
            onSettle({ is: which.id });
          }}
        />
      )}
      {maybe.length > 0 ? (
        <Button
          className="vp-btn vp-btn--secondary"
          type="button"
          label={t.itsNew}
          variant="secondary"
          onClick={() => {
            onSettle({ isNot: [...item.isNot, ...maybe] });
          }}
        />
      ) : null}
      <Button
        className="vp-btn vp-imp__quiet"
        type="button"
        label={fill(t.leaveOutName, { name: itemName(lang, item) })}
        variant="ghost"
        onClick={onLeave}
      >
        {t.leaveOut}
      </Button>
    </>
  );
  return (
    <li id={id} className="vp-imp-need" aria-labelledby={`${id}-title`}>
      <Text as="p" weight="semibold" id={`${id}-title`} className="vp-imp-need__name">
        {itemName(lang, item)}
        {about.length === 0 ? null : (
          <span className="vp-item__meta vp-imp-need__size">{about.join(" · ")}</span>
        )}
      </Text>
      {problems.map((problem) => (
        <Text as="p" key={problem.kind} className="vp-imp-need__why">
          {problemText(lang, problem, { name: itemName(lang, item), said: item.said })}
        </Text>
      ))}
      {fields.length === 0 ? (
        <div className="vp-imp__do vp-imp__do--card">{buttons}</div>
      ) : (
        <ItemForm lang={lang} item={item} fields={fields} problems={kinds} onDone={onSettle}>
          {buttons}
        </ItemForm>
      )}
    </li>
  );
}

/** An item's fields where it stands in the list. What is typed counts once Done is pressed. */
function ItemForm({
  lang,
  item,
  fields,
  problems,
  onDone,
  children,
}: {
  lang: Lang;
  item: Item;
  fields: readonly Input[];
  problems: readonly Problem["kind"][];
  onDone: (change: Partial<Item>) => void;
  /** The other ways out, beside Done. */
  children: ReactNode;
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  const c = CATALOGUE_TEXT[lang];
  const [values, setValues] = useState<Partial<Record<Input, string>>>({});
  /** Why is already said above the fields; a field says it once Done was pressed on it. */
  const [isTried, setTried] = useState(false);
  const id = (field: Input): string => `vp-imp-${String(item.id)}-${field}`;
  const valueOf = (field: Input): string => values[field] ?? item[field];
  const set = (field: Input) => (value: string) => {
    setValues((had) => ({ ...had, [field]: value }));
  };
  const errorOf = (field: Input): FormError | undefined => {
    const kind = problems.find((one) => ERRORS[one] !== undefined && FIXES[one].includes(field));
    return isTried && kind !== undefined && valueOf(field) === item[field]
      ? ERRORS[kind]
      : undefined;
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
  return (
    <form
      className="vp-sheet__body vp-imp-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setTried(true);
        setValues({});
        onDone(typed(values, lang));
      }}
    >
      <div className={fields.length > 1 ? "vp-imp-form__grid" : "vp-imp-form__one"}>
        {fields.map((field) => inputs[field]())}
      </div>
      <div className="vp-imp__do vp-imp__do--card">
        <Button
          className="vp-btn vp-btn--secondary"
          type="submit"
          label={t.done}
          variant="secondary"
        />
        {children}
      </div>
    </form>
  );
}
