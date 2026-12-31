"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { FieldStatus } from "@astryxdesign/core/FieldStatus";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Switch } from "@astryxdesign/core/Switch";
import { Text } from "@astryxdesign/core/Text";
import { type ISOTimeString, TimeInput } from "@astryxdesign/core/TimeInput";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { post } from "../lib/client";
import { type Lang, MESSAGES, fill } from "../lib/i18n";
import { groupPhoto } from "../lib/photos";
import { type Group, type Way, portalOf } from "../lib/setup";
import {
  type DayHours,
  PREP_RANGE,
  type StepErrors,
  TRAVEL_RANGE,
  type WhereDraft,
  asClosing,
  defaultWhere,
  dropDraft,
  hoursErrors,
  keptWhere,
  saveDraft,
  setupBody,
  waysErrors,
  whereFromSetup,
  wizardProgress,
} from "../lib/steps";
import { useGroup } from "./useGroup";
import { DoneScreen, LoadFailed, NextButton, SetupBar, WizardFrame } from "./WizardFrame";

/**
 * Get started, step 2 "Where and when" (D-180, D-189; GlossGenius 9970 steps 2 to 7), two screens:
 * **2a** how customers get their order (pickup, delivery; a kitchen's prep time) or where the work
 * happens (at your place, at the customer's; how far you travel), from the niche's row
 * (src/lib/setup.ts); **2b** the opening hours, one row per day (a box, opens, "to", closes). The
 * form opens on what the store has (vendor-service `getSetup`, D-191), else what this device kept;
 * Next on 2b sends it to `saveSetup` (the store comes from the session, never from the page). A
 * save that fails keeps the form on this device and says so; one that works forgets that copy.
 */
export function WhereWizard({ lang }: { lang: Lang }): ReactNode {
  const { ready, failed, group } = useGroup(lang);
  const [start, setStart] = useState<Start | undefined>(undefined);
  useEffect(() => {
    if (!ready) return;
    const portal = portalOf(group);
    void post("/api/vendor-service/getSetup", {}, { background: true }).then((answer) => {
      if (answer.status === 401) {
        window.location.assign(`/${lang}/sign-in?r=ended`);
        return;
      }
      // A device copy exists only after "Save and exit" or a save that did not go through, so it
      // is newer than the store's answer: it wins, and the page says it is not on the store yet.
      const kept = keptWhere(window.localStorage, portal);
      const fromStore = answer.ok ? whereFromSetup(answer.body, portal) : undefined;
      setStart(
        kept !== undefined
          ? { draft: kept, onStore: false, unsaved: true }
          : fromStore !== undefined
            ? { draft: fromStore, onStore: true, unsaved: false }
            : { draft: undefined, onStore: false, unsaved: false },
      );
    });
  }, [ready, group, lang]);
  if (failed) return <LoadFailed lang={lang} />;
  if (start === undefined) return <Loading lang={lang} label={MESSAGES[lang].loading} />;
  return <Where lang={lang} group={group} start={start} />;
}

interface Start {
  draft: WhereDraft | undefined;
  /** The form is the store's own answer (getSetup), not this device's copy. */
  onStore: boolean;
  /** The form is this device's copy, not on the store yet. */
  unsaved: boolean;
}

/** A step still loading, under the bar every setup screen has (D-206: "Sign out" is on it). */
export function Loading({ lang, label }: { lang: Lang; label: string }): ReactNode {
  // Skeletons only once mounted, as Landing does: rendered on the server they carry style
  // attributes, which the portal's CSP (style-src 'self') blocks.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  return (
    <div className="vp-wiz">
      <div className="vp-wiz__card">
        <SetupBar lang={lang} />
        <main className="vp-wiz__main" id="main">
          <div className="vp-wiz__col" role="status">
            <VisuallyHidden>{label}</VisuallyHidden>
            {mounted ? (
              <div aria-hidden="true" className="vp-loading__shape">
                <Skeleton className="vp-sk vp-sk--kicker" />
                <Skeleton className="vp-sk vp-sk--title" index={1} />
                <Skeleton className="vp-sk vp-sk--line" index={2} />
              </div>
            ) : null}
          </div>
        </main>
      </div>
    </div>
  );
}

const newKey = (): string => `setup-${crypto.randomUUID()}`;

function Where({
  lang,
  group,
  start,
}: {
  lang: Lang;
  group: Group | undefined;
  start: Start;
}): ReactNode {
  const t = MESSAGES[lang];
  const portal = portalOf(group);
  const [draft, setDraft] = useState<WhereDraft>(() => start.draft ?? defaultWhere(portal));
  const [screen, setScreen] = useState<0 | 1>(0);
  const [errors, setErrors] = useState<StepErrors>({});
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | undefined>(undefined);
  // "Save and exit" keeps a copy only of a changed form: the store's own answer needs none.
  const touched = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  // One key per answer: a retry of the same form repeats it, a changed form gets a new one.
  const key = useRef(newKey());

  const change = (next: Partial<WhereDraft>): void => {
    setDraft((d) => ({ ...d, ...next }));
    setErrors({});
    touched.current = true;
    key.current = newKey();
  };
  const setDay = (weekday: number, next: Partial<DayHours>): void => {
    setDraft((d) => ({
      ...d,
      hours: d.hours.map((h) => (h.weekday === weekday ? { ...h, ...next } : h)),
    }));
    setErrors({});
    touched.current = true;
    key.current = newKey();
  };
  const go = (next: 0 | 1): void => {
    setScreen(next);
    window.setTimeout(() => title.current?.focus(), 0);
  };

  const submit = async (): Promise<void> => {
    if (busy) return;
    const found = screen === 0 ? waysErrors(draft, portal) : hoursErrors(draft);
    setErrors(found);
    const first = Object.keys(found)[0];
    if (first !== undefined) {
      // The first control that needs something gets the cursor.
      const id =
        first === "ways"
          ? `vp-f-${portal.ways[0]}`
          : first === "prep" || first === "travel"
            ? `vp-f-${first}`
            : first === "days"
              ? "vp-f-day1"
              : `vp-f-close${first.slice(3)}`;
      document.getElementById(id)?.focus();
      return;
    }
    if (screen === 0) {
      go(1);
      return;
    }
    setBusy(true);
    setRefusal(undefined);
    const send = () => post("/api/vendor-service/saveSetup", setupBody(draft, portal, key.current));
    let answer = await send();
    if (!answer.ok && answer.code === "IDEMPOTENCY_KEY_REUSED") {
      // An earlier try under this key landed with another session context (its answer was
      // lost); the save replaces the step whole, so one try under a new key is safe.
      key.current = newKey();
      answer = await send();
    }
    if (answer.status === 401) {
      // Kept first, so a session that ended while filling the form loses nothing.
      saveDraft(window.localStorage, "where", { ...draft, partial: false });
      window.location.assign(`/${lang}/sign-in?r=ended`);
      return;
    }
    if (answer.ok) {
      dropDraft(window.localStorage, "where");
      setSaved(true);
      return;
    }
    // Kept on this device so nothing typed is lost; Next tries again with the same key.
    saveDraft(window.localStorage, "where", { ...draft, partial: false });
    setBusy(false);
    setRefusal(t.where_not_saved);
  };

  if (saved)
    return (
      <DoneScreen
        lang={lang}
        group={group}
        title={t.doneTitle}
        body={t.where_done_body}
        toast={t.where_toast}
        next={{ label: t[portal.copy.catalogue.cta], href: `/${lang}/setup/catalogue` }}
      />
    );

  const error = (key: keyof StepErrors): ReactNode => {
    const message = errors[key];
    return message === undefined ? null : (
      <FieldStatus id={`vp-${key}-error`} type="error" variant="detached" message={t[message]} />
    );
  };
  const status = (key: keyof StepErrors) => {
    const message = errors[key];
    return message === undefined
      ? {}
      : {
          status: { type: "error" as const, message: t[message] },
          statusVariant: "detached" as const,
        };
  };

  return (
    <WizardFrame
      lang={lang}
      title={screen === 0 ? t[portal.waysTitle] : t[portal.hoursTitle]}
      titleRef={title}
      progress={wizardProgress(group, "where", screen)}
      photo={groupPhoto(group)}
      save={() => {
        if (!touched.current) return;
        const base = defaultWhere(portal);
        saveDraft(window.localStorage, "where", {
          ...draft,
          prepMinutes: draft.prepMinutes ?? base.prepMinutes,
          travelKm: draft.travelKm ?? base.travelKm,
          partial: true,
        });
      }}
      refusal={refusal}
      back={
        screen === 0
          ? { href: `/${lang}` }
          : {
              onClick: () => {
                go(0);
              },
              isDisabled: busy,
            }
      }
      primary={<NextButton lang={lang} busy={busy} />}
      onSubmit={() => {
        void submit();
      }}
    >
      {screen === 0 ? (
        <>
          {(start.onStore || start.unsaved) && refusal === undefined ? (
            <Banner
              className="vp-notice"
              status="info"
              title={start.onStore ? t.where_on_store : t.where_kept}
            />
          ) : null}
          <div
            className="vp-ways"
            role="group"
            aria-labelledby="vp-title"
            aria-describedby={errors.ways === undefined ? undefined : "vp-ways-error"}
          >
            {portal.ways.map((way: Way) => (
              <Switch
                key={way}
                id={`vp-f-${way}`}
                className="vp-way"
                label={t[`way_${way}`]}
                description={t[`way_${way}_body`]}
                value={draft.ways.includes(way)}
                onChange={(on) => {
                  change({
                    ways: on
                      ? portal.ways.filter((w) => w === way || draft.ways.includes(w))
                      : draft.ways.filter((w) => w !== way),
                  });
                }}
              />
            ))}
            {error("ways")}
          </div>
          {portal.prep ? (
            <NumberInput
              id="vp-f-prep"
              controlClassName="vp-number"
              label={t.prepLabel}
              value={draft.prepMinutes}
              onChange={(prepMinutes) => {
                change({ prepMinutes });
              }}
              min={PREP_RANGE.min}
              max={PREP_RANGE.max}
              step={5}
              isIntegerOnly
              units="min"
              size="lg"
              {...status("prep")}
            />
          ) : null}
          {draft.ways.includes("theirs") ? (
            <NumberInput
              id="vp-f-travel"
              controlClassName="vp-number"
              label={t.travelLabel}
              value={draft.travelKm}
              onChange={(travelKm) => {
                change({ travelKm });
              }}
              min={TRAVEL_RANGE.min}
              max={TRAVEL_RANGE.max}
              isIntegerOnly
              units="km"
              size="lg"
              {...status("travel")}
            />
          ) : null}
        </>
      ) : (
        <div
          className="vp-hours"
          role="group"
          aria-labelledby="vp-title"
          aria-describedby={errors.days === undefined ? undefined : "vp-days-error"}
        >
          {draft.hours.map((h) => {
            const day = t[`day_${String(h.weekday)}` as `day_${0 | 1 | 2 | 3 | 4 | 5 | 6}`];
            const wrong = errors[`day${String(h.weekday)}` as `day${number}`];
            return (
              <div key={h.weekday} className="vp-hours__row">
                <span className="vp-hours__day">
                  <CheckboxInput
                    id={`vp-f-day${String(h.weekday)}`}
                    label={day}
                    isLabelHidden
                    value={h.open}
                    onChange={(open) => {
                      setDay(h.weekday, { open });
                    }}
                  />
                  {/* The name shown: in full, or short on the phone; the box keeps the full one. */}
                  <label
                    htmlFor={`vp-f-day${String(h.weekday)}`}
                    className="vp-hours__name"
                    aria-hidden="true"
                  >
                    <span className="vp-hours__long">{day}</span>
                    <span className="vp-hours__short">
                      {
                        t[
                          `dayShort_${String(h.weekday)}` as `dayShort_${0 | 1 | 2 | 3 | 4 | 5 | 6}`
                        ]
                      }
                    </span>
                  </label>
                </span>
                {h.open ? (
                  <>
                    <TimeInput
                      containerClassName="vp-time"
                      presentation="text-input"
                      label={fill(t.opensLabel, { day })}
                      isLabelHidden
                      value={h.opens as ISOTimeString}
                      onChange={(opens) => {
                        if (opens !== undefined) setDay(h.weekday, { opens });
                      }}
                    />
                    <Text as="span" color="secondary" className="vp-hours__to">
                      {t.to}
                    </Text>
                    <TimeInput
                      id={`vp-f-close${String(h.weekday)}`}
                      containerClassName="vp-time"
                      presentation="text-input"
                      label={fill(t.closesLabel, { day })}
                      isLabelHidden
                      value={h.closes as ISOTimeString}
                      onChange={(closes) => {
                        if (closes !== undefined) setDay(h.weekday, { closes: asClosing(closes) });
                      }}
                      {...(wrong === undefined
                        ? {}
                        : {
                            status: { type: "error", message: t[wrong] },
                            statusVariant: "detached",
                          })}
                    />
                  </>
                ) : (
                  <Text as="span" color="secondary" className="vp-hours__closed">
                    {t.closed}
                  </Text>
                )}
              </div>
            );
          })}
          {error("days")}
        </div>
      )}
    </WizardFrame>
  );
}
