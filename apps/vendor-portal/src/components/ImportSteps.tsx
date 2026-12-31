"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { FileInput } from "@astryxdesign/core/FileInput";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Selector } from "@astryxdesign/core/Selector";
import { Heading, Text } from "@astryxdesign/core/Text";
import { type ReactNode, type Ref, useEffect, useLayoutEffect, useState } from "react";

import { type Location, TAXES } from "../lib/catalogue";
import { CATALOGUE_TEXT, catalogueErrorText } from "../lib/catalogue-i18n";
import { type Lang, fill } from "../lib/i18n";
import { IMPORT_TEXT, columnName, countText, partText } from "../lib/import-i18n";
import { short } from "../lib/import-items";
import { type Choice, FIELDS, examplesOf, listSheets } from "../lib/import-sheet";
import type { Sorted } from "../lib/import-sort";
import { money } from "../lib/orders";
import { OpenLists, ThrowAway } from "./ImportOpen";
import { StudioObject } from "./PhotoSlot";
import type { FileProblem, Import, View } from "./useImport";

/** What every step is given: the heading takes the focus when its step comes up. */
export interface StepProps {
  lang: Lang;
  title: Ref<HTMLHeadingElement>;
  list: Import;
}

export function StepTitle({
  title,
  children,
}: {
  title: Ref<HTMLHeadingElement>;
  children: string;
}): ReactNode {
  return (
    <Heading level={2} ref={title} tabIndex={-1} className="vp-card__title vp-imp__title">
      {children}
    </Heading>
  );
}

/** What is said over the grey page, not in a card: on white, where both kinds can be read. */
export function Notice({
  status,
  ...said
}: {
  role: "alert" | "status";
  status: "info" | "error";
  title: string;
}): ReactNode {
  return (
    <div className={`vp-imp__notice vp-imp__notice--${status}`}>
      <Banner className="vp-notice" status={status} {...said} />
    </div>
  );
}

function fileProblemText(lang: Lang, { kind, row }: FileProblem): string {
  return fill(IMPORT_TEXT[lang][`file_${kind}`], { row: String(row ?? "") });
}

// --- 1. The file ---------------------------------------------------------------------------------

export function FileStep({
  lang,
  title,
  list,
  view,
  locations,
}: StepProps & {
  view: Extract<View, { kind: "file" }>;
  locations: readonly Location[];
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  return (
    <>
      {view.note === undefined ? null : <Notice role="status" status="info" title={t[view.note]} />}
      <OpenLists {...{ lang, list, locations }} />
      <Card className="vp-card">
        <StepTitle title={title}>{t.fileTitle}</StepTitle>
        <div className="vp-imp__file">
          <FileInput
            mode="dropzone"
            label={t.fileLabel}
            description={t.fileHint}
            placeholder={view.isReading === true ? t.fileReading : t.filePick}
            // No `accept`: phones and tills name a list's type in many ways, and the reader looks at
            // what is in the file and says what to do with any other.
            value={null}
            isLoading={view.isReading === true}
            containerClassName="vp-drop"
            onChange={(file) => {
              if (file instanceof File) list.pick(file);
            }}
            {...(view.problem === undefined
              ? {}
              : {
                  status: { type: "error" as const, message: fileProblemText(lang, view.problem) },
                })}
          />
          <Text as="p" color="secondary" className="vp-imp__other">
            {t.fileOther}
          </Text>
        </div>
      </Card>
    </>
  );
}

// --- 2. The columns ------------------------------------------------------------------------------

/** The columns nothing was found for, folded away when the two it needs were. */
function unusedOf(choices: readonly Choice[]): ReadonlySet<number> {
  const none = choices.flatMap((choice, i) => (choice === "none" ? [i] : []));
  const hasBoth = choices.includes("name") && choices.includes("price");
  return new Set(hasBoth && none.length > 1 ? none : []);
}

export function MatchStep({
  lang,
  title,
  list,
  view,
  locations,
}: StepProps & {
  view: Extract<View, { kind: "match" }>;
  locations: readonly Location[];
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  const c = CATALOGUE_TEXT[lang];
  const { match } = list;
  const [sheetAt, setSheetAt] = useState(match?.at);
  const [folded, setFolded] = useState(() => unusedOf(match?.choices ?? []));
  const [isAsked, setAsked] = useState(false);
  const [isUnitTried, setUnitTried] = useState(false);
  const [moved, setMoved] = useState<string | undefined>(undefined);
  // Another sheet has other columns, and nothing was asked about them yet.
  if (match !== undefined && match.at !== sheetAt) {
    setSheetAt(match.at);
    setFolded(unusedOf(match.choices));
    setAsked(false);
    setUnitTried(false);
    setMoved(undefined);
  }
  /**
   * Dollars or cents is asked once the list is compared: it comes up where the store is looking.
   * As it is drawn, as ImportPage does for the step's heading: any later, it would take the focus
   * from that heading when the store comes back to its columns.
   */
  const usual = match?.usual;
  useLayoutEffect(() => {
    if (usual !== undefined) document.querySelector<HTMLElement>("#vp-imp-unit input")?.focus();
  }, [usual]);
  if (match === undefined) return null;
  const { sheet, choices } = match;
  const choosable = listSheets(match.sheets);
  const isUnitMissing = usual !== undefined && match.unit === undefined;
  const busy = view.isComparing === true;

  const examples = examplesOf(sheet);
  const missing = [
    ...(choices.includes("name") ? [] : [t.needName]),
    ...(choices.includes("price") ? [] : [t.needPrice]),
  ];
  const problem =
    isAsked && missing.length > 0
      ? missing.join(" ")
      : view.code === undefined
        ? undefined
        : view.code === "NOT_FOUND"
          ? c.err_location
          : view.isSending === true
            ? t.sendFailed
            : t.compareFailed;

  const choose = (at: number, choice: Choice): void => {
    // Each thing comes from one column: chosen again elsewhere, it moves.
    const had = choice === "none" ? -1 : choices.indexOf(choice);
    setMoved(
      had < 0 || had === at
        ? undefined
        : fill(t.moved, { column: columnName(lang, sheet.columns[had] ?? "", had) }),
    );
    list.setMatch({
      choices: choices.map((was, i) => (i === at ? choice : i === had ? "none" : was)),
    });
  };

  const row = (at: number): ReactNode => {
    const name = columnName(lang, sheet.columns[at] ?? "", at);
    return (
      <li key={at} className="vp-imp-col">
        <span className="vp-imp-col__name">{name}</span>
        <ul className="vp-imp-col__seen">
          {examples.map(({ line, cells }) => {
            const cell = (cells[at] ?? "").trim();
            return (
              <li key={line} {...(cell === "" ? { className: "is-blank" } : {})}>
                {cell === "" ? t.blank : short(cell)}
              </li>
            );
          })}
        </ul>
        <Selector
          label={fill(t.columnIs, { column: name })}
          isLabelHidden
          options={(["none", ...FIELDS] as const).map((value) => ({
            value,
            label: t[`field_${value}`],
          }))}
          value={choices[at] ?? "none"}
          isDisabled={busy}
          onChange={(choice) => {
            choose(at, choice as Choice);
          }}
          size="lg"
        />
      </li>
    );
  };
  const all = choices.map((_, i) => i);

  return (
    <form
      className="vp-imp__form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setAsked(true);
        setUnitTried(isUnitMissing);
        if (missing.length > 0 || isUnitMissing || match.tax === "") {
          // These sit under the columns, out of sight on a phone.
          if (missing.length === 0)
            document
              .querySelector<HTMLElement>(`#vp-imp-${isUnitMissing ? "unit" : "tax"} input`)
              ?.focus();
          return;
        }
        if (!busy) list.compare();
      }}
    >
      <Card className="vp-card">
        <StepTitle title={title}>{t.matchTitle}</StepTitle>
        <Text as="p" role="status" color="secondary" className="vp-card__body">
          {countText(lang, "match", sheet.rows.length)}
        </Text>
        {choosable.length < 2 ? null : (
          <div className="vp-sheet__body vp-imp__sheet">
            <Selector
              label={t.sheetLabel}
              options={choosable.map((i) => ({
                value: String(i),
                label: short(match.sheets[i]?.name ?? ""),
              }))}
              value={String(match.at)}
              isDisabled={busy}
              onChange={(value) => {
                list.setSheet(Number(value));
              }}
              size="lg"
            />
            {view.problem === undefined ? null : (
              <Banner
                className="vp-notice"
                role="alert"
                status="error"
                title={fileProblemText(lang, view.problem)}
              />
            )}
          </div>
        )}
        {sheet.isSupposed === true || match.isFirstItem ? (
          <div className="vp-imp__first">
            <CheckboxInput
              label={fill(t.firstItem, { n: String(match.records[0]?.line ?? 1) })}
              value={match.isFirstItem}
              isDisabled={busy}
              onChange={list.setFirstItem}
            />
          </div>
        ) : null}
        <List className="vp-rows vp-imp-cols vp-sheet__body" aria-label={t.matchLabel}>
          {all.filter((i) => !folded.has(i)).map(row)}
        </List>
        {folded.size === 0 ? null : (
          <Collapsible
            className="vp-imp__fold"
            trigger={countText(lang, "unused", folded.size)}
            defaultIsOpen={false}
          >
            <List className="vp-rows vp-imp-cols vp-sheet__body" aria-label={t.matchLabel}>
              {all.filter((i) => folded.has(i)).map(row)}
            </List>
          </Collapsible>
        )}
        <Text as="p" role="status" color="secondary" className="vp-imp__note">
          {moved ?? ""}
        </Text>
      </Card>

      {usual === undefined ? null : (
        <Card className="vp-card">
          <Heading level={2} className="vp-card__title">
            {t.centsTitle}
          </Heading>
          <div id="vp-imp-unit" className="vp-sheet__body vp-imp__same">
            <RadioList
              label={t.centsTitle}
              isLabelHidden
              description={t.centsHint}
              value={match.unit ?? ""}
              isDisabled={busy}
              onChange={(unit) => {
                list.setMatch({ unit: unit === "cents" ? "cents" : "dollars" });
              }}
              {...(isUnitTried && isUnitMissing
                ? { status: { type: "error" as const, message: t.needCents } }
                : {})}
            >
              {(["dollars", "cents"] as const).map((unit) => (
                <RadioListItem
                  key={unit}
                  value={unit}
                  label={t[unit]}
                  description={fill(t.centsSample, {
                    said: String(usual),
                    price: money(unit === "cents" ? usual : usual * 100, lang),
                  })}
                />
              ))}
            </RadioList>
          </div>
        </Card>
      )}

      <Card className="vp-card">
        <Heading level={2} className="vp-card__title">
          {t.allTitle}
        </Heading>
        <div className="vp-sheet__body vp-imp__same">
          <div id="vp-imp-tax">
            <RadioList
              label={t.taxLabel}
              description={t.taxHint}
              value={match.tax}
              isDisabled={busy}
              onChange={(tax) => {
                list.setMatch({ tax });
              }}
              {...(isAsked && match.tax === ""
                ? { status: { type: "error" as const, message: c.errTax } }
                : {})}
            >
              {TAXES.map((value) => (
                <RadioListItem
                  key={value}
                  value={value}
                  label={c[`tax_${value}`]}
                  description={c[`tax_${value}_hint`]}
                />
              ))}
            </RadioList>
          </div>
          {locations.length < 2 ? null : (
            <Selector
              label={c.location}
              options={locations.map(({ id, label }) => ({ value: id, label }))}
              value={match.locationId}
              isDisabled={busy}
              onChange={(locationId) => {
                list.setMatch({ locationId });
              }}
              size="lg"
            />
          )}
        </div>
      </Card>

      {problem === undefined ? null : <Notice role="alert" status="error" title={problem} />}
      <div className="vp-imp__do">
        <Button
          className="vp-btn"
          type="submit"
          label={busy ? t.comparing : t.toCheck}
          variant="primary"
          size="lg"
          isLoading={busy}
        />
        <Button
          className="vp-btn vp-btn--secondary"
          type="button"
          label={t.otherFile}
          variant="secondary"
          size="lg"
          isDisabled={busy}
          onClick={list.startOver}
        />
      </div>
      <Text as="p" role="status" className="vp-imp__count">
        {view.sent === undefined ? "" : partText(lang, "sending", view.sent.n, view.sent.total)}
      </Text>
    </form>
  );
}

// --- Saving, and what it came to -----------------------------------------------------------------

export function SavingStep({ lang, title, list }: StepProps): ReactNode {
  const t = IMPORT_TEXT[lang];
  /** ProgressBar writes its fill as an inline style, which server HTML may not carry. */
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  const { saved, total } = part(list);
  const count = partText(lang, "savingCount", saved, total);
  return (
    <Card className="vp-card">
      <StepTitle title={title}>{t.savingTitle}</StepTitle>
      <Text as="p" color="secondary" className="vp-card__body">
        {t.savingBody}
      </Text>
      <div className="vp-imp__saving">
        {mounted ? (
          <ProgressBar
            className="vp-imp__bar"
            value={saved}
            max={Math.max(total, 1)}
            label={t.savingTitle}
            isLabelHidden
            formatValueLabel={() => count}
          />
        ) : null}
        <Text as="p" role="status" className="vp-imp__count">
          {count}
        </Text>
      </div>
    </Card>
  );
}

/** Of what Publish was pressed on, how much is saved; the ones it would not take do not wait. */
function part({ outcome }: Import): { saved: number; total: number } {
  const { approved, results = {} } = outcome ?? {};
  const all = [...(approved?.values() ?? [])].filter(({ state }) => state === "ready");
  const of = ({ item }: Sorted) => results[item.id];
  return {
    saved: all.filter((one) => of(one) !== undefined && of(one) !== "refused").length,
    total: all.filter((one) => of(one) !== "refused").length,
  };
}

/** An item by its name, cut short. */
export const itemName = (lang: Lang, { name }: { name: string }): string =>
  name === "" ? IMPORT_TEXT[lang].noName : short(name);

/** A list this short is open from the start: more would push what comes after it off the screen. */
const FEW = 10;

export function Names({
  lang,
  title,
  items,
  isOpen = items.length <= FEW,
}: {
  lang: Lang;
  title: string;
  /** `under`: what is said under each name. */
  items: readonly { key: string | number; name: string; under: string }[];
  isOpen?: boolean;
}): ReactNode {
  const [most, setMost] = useState(MOST);
  if (items.length === 0) return null;
  return (
    <Collapsible
      className="vp-imp__fold"
      trigger={`${title} (${String(items.length)})`}
      defaultIsOpen={isOpen}
    >
      <List className="vp-rows" edge="flush" aria-label={title}>
        {items.slice(0, most).map(({ key, name, under }) => (
          <ListItem
            key={key}
            className="vp-draft"
            label={itemName(lang, { name })}
            {...(under === "" ? {} : { description: under })}
          />
        ))}
      </List>
      <More
        lang={lang}
        isShown={items.length > most}
        onMore={() => {
          setMost(most + MOST);
        }}
      />
    </Collapsible>
  );
}

/** Rows shown at first, and by each "Show more": a page of 2,000 forms is slow on a phone. */
export const MOST = 25;

export function More({
  lang,
  isShown,
  onMore,
}: {
  lang: Lang;
  isShown: boolean;
  onMore: () => void;
}): ReactNode {
  return isShown ? (
    <Button
      className="vp-btn vp-btn--secondary vp-imp__more"
      type="button"
      label={CATALOGUE_TEXT[lang].more}
      variant="secondary"
      onClick={onMore}
    />
  ) : null;
}

export function PausedStep({
  lang,
  title,
  list,
  view,
}: StepProps & { view: Extract<View, { kind: "paused" }> }): ReactNode {
  const t = IMPORT_TEXT[lang];
  const { saved, total } = part(list);
  if (list.outcome === undefined) return null;
  const { approved, results } = list.outcome;
  const ready = [...approved.values()].filter(({ state }) => state === "ready");
  const named = (isSaved: boolean) =>
    ready
      .filter(({ item }) => results[item.id] !== "refused")
      .filter(({ item }) => (results[item.id] !== undefined) === isSaved)
      .map(({ item: { id, name, size } }) => ({ key: id, name, under: short(size) }));
  return (
    <Card className="vp-card">
      <StepTitle title={title}>{partText(lang, "pausedTitle", saved, total)}</StepTitle>
      <Text as="p" role="alert" className="vp-card__body">
        {view.why === "unsure" ? t.pausedUnsure : catalogueErrorText(lang, view.code)}
      </Text>
      <div className="vp-imp__do vp-imp__do--card">
        <Button
          className="vp-btn"
          label={t.carryOn}
          variant="primary"
          size="lg"
          onClick={list.carryOn}
        />
        <Button
          className="vp-btn vp-btn--secondary"
          label={t.toCheckAgain}
          variant="secondary"
          size="lg"
          onClick={list.openAgain}
        />
      </div>
      <Names
        lang={lang}
        title={view.why === "unsure" ? t.unsureTitle : t.unsavedTitle}
        items={named(false)}
      />
      <Names lang={lang} title={t.savedTitle} items={named(true)} isOpen={false} />
    </Card>
  );
}

/** What it came to: of this press on Publish, or of the whole list when it is opened again later. */
function totals({ outcome, check }: Import) {
  const sorted = check?.sorted ?? [];
  const of = (...states: Sorted["state"][]): number =>
    sorted.filter(({ state }) => states.includes(state)).length;
  const { results = {}, approved, shown = new Set(), unshown = new Set() } = outcome ?? {};
  const taken = Object.keys(results).filter((id) => results[id] !== "refused");
  const added = taken.filter((id) => results[id] === "added");
  // What the store saw as a new price, whichever tab or device was first to save it.
  const updated = taken.filter((id) => {
    const { state, change } = approved?.get(id) ?? {};
    if (state !== "ready" || results[id] === "added") return false;
    return results[id] === "updated" || (change?.kind === "price" && change.was !== change.cents);
  });
  const saved = new Set([...added, ...updated, ...shown]);
  const { aside } = check ?? {};
  return {
    saved: outcome === undefined ? of("saved") : saved.size,
    ...{ added: added.length, updated: updated.length, shown: shown.size, unshown: unshown.size },
    same:
      taken.filter((id) => !saved.has(id) && !unshown.has(id)).length +
      (aside === undefined ? 0 : aside.same.length + aside.twice.length),
    out: of("out"),
    left: of("needs", "ready", "same"),
  };
}

export function DoneStep({ lang, title, list, listAt }: StepProps & { listAt: string }): ReactNode {
  const t = IMPORT_TEXT[lang];
  if (list.check === undefined) return null;
  const { saved, left, ...of } = totals(list);
  const counts = [
    [t.doneAdded, of.added],
    [t.doneUpdated, of.updated],
    [t.doneShown, of.shown],
    [t.doneSame, of.same],
    [t.doneOut, of.out],
  ] as const;
  const seeList = {
    label: t.seeList,
    size: "lg" as const,
    href: listAt,
  };
  return (
    <Card className="vp-card vp-imp__done">
      <StudioObject name="checklist" />
      <StepTitle title={title}>
        {saved === 0 ? t.doneNone : countText(lang, "done", saved)}
      </StepTitle>
      {saved === 0 ? null : (
        <Text as="p" color="secondary" className="vp-card__body">
          {t.doneBody}
        </Text>
      )}
      <MetadataList className="vp-imp__counts">
        {counts
          .filter(([, n]) => n > 0)
          .map(([label, n]) => (
            <MetadataListItem key={label} label={label}>
              {new Intl.NumberFormat(lang === "fr" ? "fr-CA" : "en-CA").format(n)}
            </MetadataListItem>
          ))}
      </MetadataList>
      {of.unshown === 0 ? null : (
        <Banner
          className="vp-notice vp-imp__left"
          role="status"
          status="info"
          title={countText(lang, "hidden", of.unshown)}
        />
      )}
      {left === 0 ? null : (
        <Banner
          className="vp-notice vp-imp__left"
          role="status"
          status="info"
          title={countText(lang, "left", left)}
        />
      )}
      <div className="vp-imp__do vp-imp__do--card">
        {left === 0 ? (
          <>
            <Button className="vp-btn" variant="primary" {...seeList} />
            <Button
              className="vp-btn vp-btn--secondary"
              label={t.another}
              variant="secondary"
              size="lg"
              onClick={list.startOver}
            />
          </>
        ) : (
          <>
            <Button
              className="vp-btn"
              label={t.leftGo}
              variant="primary"
              size="lg"
              onClick={list.openAgain}
            />
            <Button className="vp-btn vp-btn--secondary" variant="secondary" {...seeList} />
            <ThrowAway
              {...{ lang, list }}
              ids={list.check.drafts.map(({ importId }) => importId)}
              label={t.throwRest}
            />
          </>
        )}
      </div>
    </Card>
  );
}
