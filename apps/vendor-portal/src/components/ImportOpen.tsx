"use client";

import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Heading, Text } from "@astryxdesign/core/Text";
import { type ReactNode, useState } from "react";

import type { Location } from "../lib/catalogue";
import { CATALOGUE_TEXT } from "../lib/catalogue-i18n";
import { sentText } from "../lib/home";
import { type Lang, fill } from "../lib/i18n";
import type { Unfinished } from "../lib/import-draft";
import { IMPORT_TEXT, dayText } from "../lib/import-i18n";
import type { Import } from "./useImport";

/**
 * Throwing a list away: asked first, since it goes on every device. It stands apart from the step's
 * own buttons, wherever it is.
 */
export function ThrowAway({
  lang,
  list,
  ids,
  label,
  name = label,
  ask: words,
}: {
  lang: Lang;
  list: Import;
  ids: readonly string[];
  label: string;
  /** What it says on its own, where several are on one page. */
  name?: string;
  /** The question, when it is not about one list. */
  ask?: Record<"title" | "body" | "yes" | "no" | "failed", string>;
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  const [ask, setAsk] = useState<{ isBusy: boolean; isFailed?: boolean } | undefined>(undefined);
  return (
    <>
      <Button
        className="vp-btn vp-imp__quiet vp-imp__away"
        type="button"
        label={name}
        variant="ghost"
        onClick={() => {
          setAsk({ isBusy: false });
        }}
      >
        {label}
      </Button>
      {/* Mounted with the question, as every dialog of the portal. */}
      {ask === undefined ? null : (
        <AlertDialog
          isOpen
          onOpenChange={(isOpen) => {
            if (!isOpen && !ask.isBusy) setAsk(undefined);
          }}
          title={words?.title ?? t.throwTitle}
          description={
            ask.isFailed === true ? (words?.failed ?? t.throwFailed) : (words?.body ?? t.throwBody)
          }
          actionLabel={words?.yes ?? t.throwYes}
          actionVariant="secondary"
          cancelLabel={words?.no ?? t.throwNo}
          isActionLoading={ask.isBusy}
          onAction={() => {
            setAsk({ isBusy: true });
            void list.throwAway(ids).then((isGone) => {
              setAsk(isGone ? undefined : { isBusy: false, isFailed: true });
            });
          }}
        />
      )}
    </>
  );
}

/** The lists a store has begun and not finished, from any device: the newest is the next step. */
export function OpenLists({
  lang,
  list,
  locations,
}: {
  lang: Lang;
  list: Import;
  locations: readonly Location[];
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  const { kind, lists } = list.open;
  if (kind === "failed" && lists.length === 0)
    return (
      <Card className="vp-card vp-imp__unread">
        <Text as="p" role="status" color="secondary">
          {t.openFailed}
        </Text>
        <Button
          className="vp-btn vp-btn--secondary"
          label={CATALOGUE_TEXT[lang].tryAgain}
          variant="secondary"
          onClick={list.readOpen}
        />
      </Card>
    );
  if (lists.length === 0) return null;
  const count = new Intl.NumberFormat(lang === "fr" ? "fr-CA" : "en-CA");
  const isNothing = ({ needs, ready }: Unfinished): boolean => needs + ready === 0;
  /** The newest there is something to do with. */
  const next = lists.find((one) => !isNothing(one));
  /** Several that nothing came of are one line and one question: ten of them stop a new file. */
  const empties = lists.filter((one) => isNothing(one) && one.saved === 0);
  const some = empties.length > 1 ? { n: count.format(empties.length) } : undefined;
  return (
    <Card className="vp-card" role="region" aria-labelledby="vp-imp-open">
      <Heading level={2} id="vp-imp-open" className="vp-card__title">
        {t.openTitle}
      </Heading>
      <Text as="p" color="secondary" className="vp-card__body">
        {t.openBody}
      </Text>
      <ul className="vp-imp-open">
        {(some === undefined ? lists : lists.filter((one) => !empties.includes(one))).map((one) => {
          const { importId, needs, ready, saved } = one;
          const when = sentText(one.startedAt, lang);
          const place = locations.find(({ id }) => id === one.locationId)?.label;
          const isEmpty = isNothing(one);
          const about = [
            ...(locations.length > 1 && place !== undefined ? [fill(t.openAt, { place })] : []),
            ...(needs > 0 ? [fill(t.openNeeds, { n: count.format(needs) })] : []),
            ...(ready > 0 ? [fill(t.openReady, { n: count.format(ready) })] : []),
            ...(saved > 0 ? [fill(t.openSaved, { n: count.format(saved) })] : []),
            fill(t.openUntil, { date: dayText(one.expiresAt, lang) }),
          ];
          return (
            <li key={importId} className="vp-imp-open__one">
              <Text as="p" weight="semibold" className="vp-imp-need__name">
                {fill(t.openStarted, { when })}
              </Text>
              <Text as="p" color="secondary" className="vp-imp-open__about">
                {isEmpty ? t.openEmpty : about.join(" · ")}
              </Text>
              <div className="vp-imp__do vp-imp__do--card">
                {isEmpty ? null : (
                  <Button
                    className={one === next ? "vp-btn" : "vp-btn vp-btn--secondary"}
                    label={fill(t.openGo, { when })}
                    variant={one === next ? "primary" : "secondary"}
                    onClick={() => {
                      list.openLists([importId]);
                    }}
                  >
                    {t.carryOn}
                  </Button>
                )}
                <ThrowAway
                  {...{ lang, list }}
                  ids={[importId]}
                  label={t.throwAway}
                  name={fill(t.throwName, { when })}
                />
              </div>
            </li>
          );
        })}
        {some === undefined ? null : (
          <li className="vp-imp-open__one">
            <Text as="p" weight="semibold" className="vp-imp-need__name">
              {fill(t.openEmpties, some)}
            </Text>
            <Text as="p" color="secondary" className="vp-imp-open__about">
              {t.openEmptiesBody}
            </Text>
            <div className="vp-imp__do vp-imp__do--card">
              <ThrowAway
                {...{ lang, list }}
                ids={empties.map(({ importId }) => importId)}
                label={fill(t.throwEmpties, some)}
                ask={{
                  title: fill(t.throwEmptiesTitle, some),
                  body: t.throwEmptiesBody,
                  yes: t.throwEmptiesYes,
                  no: t.throwEmptiesNo,
                  failed: t.throwEmptiesFailed,
                }}
              />
            </div>
          </li>
        )}
      </ul>
    </Card>
  );
}
