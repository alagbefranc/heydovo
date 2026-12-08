"use client";

import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Selector } from "@astryxdesign/core/Selector";
import { Switch } from "@astryxdesign/core/Switch";
import { Text } from "@astryxdesign/core/Text";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { type Lang, MESSAGES, fill } from "../lib/i18n";
import { heroPhoto } from "../lib/photos";
import { type Group, type Way, portalOf } from "../lib/setup";
import {
  CLOSES,
  type DayHours,
  OPENS,
  PREP_MINUTES,
  type StepErrors,
  TRAVEL_KM,
  type WhereDraft,
  defaultWhere,
  hoursErrors,
  keptWhere,
  minutesLabel,
  saveDraft,
  timeLabel,
  waysErrors,
  wizardProgress,
} from "../lib/steps";
import { useGroup } from "./useGroup";
import { DoneScreen, NextButton, WizardFrame } from "./WizardFrame";

/**
 * Get started, step 2 "Where and when" (D-180, D-189; GlossGenius 9970 steps 2 to 7), two screens:
 * **2a** how customers get their order (pickup, delivery; a kitchen's prep time) or where the work
 * happens (at your place, at the customer's; how far you travel), from the niche's row
 * (src/lib/setup.ts); **2b** the opening hours, one row per day (a box, opens, "to", closes). No
 * route takes these from an applicant yet (docs/PENDING.md), so Next checks them and keeps them on
 * this device; the success screen says so.
 */
export function WhereWizard({ lang }: { lang: Lang }): ReactNode {
  const { ready, group } = useGroup(lang);
  if (!ready) return <div className="vp-wiz" />;
  return <Where lang={lang} group={group} />;
}

function Where({ lang, group }: { lang: Lang; group: Group | undefined }): ReactNode {
  const t = MESSAGES[lang];
  const portal = portalOf(group);
  const [draft, setDraft] = useState<WhereDraft>(() => defaultWhere(portal));
  const [screen, setScreen] = useState<0 | 1>(0);
  const [errors, setErrors] = useState<StepErrors>({});
  const [saved, setSaved] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const kept = keptWhere(window.localStorage, portal);
    if (kept !== undefined) setDraft(kept);
    // Once: the niche is fixed for this page's life (WhereWizard waits for it).
  }, []);

  const change = (next: Partial<WhereDraft>): void => {
    setDraft((d) => ({ ...d, ...next }));
    setErrors({});
  };
  const setDay = (weekday: number, next: Partial<DayHours>): void => {
    setDraft((d) => ({
      ...d,
      hours: d.hours.map((h) => (h.weekday === weekday ? { ...h, ...next } : h)),
    }));
    setErrors({});
  };
  const go = (next: 0 | 1): void => {
    setScreen(next);
    window.setTimeout(() => title.current?.focus(), 0);
  };

  const submit = (): void => {
    const found = screen === 0 ? waysErrors(draft) : hoursErrors(draft);
    setErrors(found);
    const first = Object.keys(found)[0];
    if (first !== undefined) {
      // The first control that needs something gets the cursor.
      const id =
        first === "ways"
          ? `vp-f-${portal.ways[0]}`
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
    saveDraft(window.localStorage, "where", draft);
    setSaved(true);
  };

  if (saved)
    return (
      <DoneScreen
        lang={lang}
        object="clock"
        title={t.savedTitle}
        body={t.saved_where_body}
        toast={t.savedToast}
        next={{ label: t[portal.copy.catalogue.cta], href: `/${lang}/setup/catalogue` }}
      />
    );

  const error = (key: keyof StepErrors): ReactNode => {
    const message = errors[key];
    return message === undefined ? null : (
      <Text as="p" id={`vp-${key}-error`} className="vp-wiz__error" role="alert">
        {t[message]}
      </Text>
    );
  };

  return (
    <WizardFrame
      lang={lang}
      title={screen === 0 ? t[portal.waysTitle] : t[portal.hoursTitle]}
      titleRef={title}
      progress={wizardProgress(group, "where", screen)}
      hero={heroPhoto(group)}
      back={
        screen === 0
          ? { href: `/${lang}` }
          : {
              onClick: () => {
                go(0);
              },
            }
      }
      primary={<NextButton lang={lang} />}
      onSubmit={submit}
    >
      {screen === 0 ? (
        <>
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
            <Selector
              id="vp-f-prep"
              label={t.prepLabel}
              options={PREP_MINUTES.map((m) => ({
                value: String(m),
                label: minutesLabel(lang, m),
              }))}
              value={String(draft.prepMinutes)}
              onChange={(value) => {
                change({ prepMinutes: Number(value) });
              }}
              size="lg"
            />
          ) : null}
          {draft.ways.includes("theirs") ? (
            <Selector
              id="vp-f-travel"
              label={t.travelLabel}
              options={TRAVEL_KM.map((km) => ({
                value: String(km),
                label: fill(t.upToKm, { n: String(km) }),
              }))}
              value={String(draft.travelKm)}
              onChange={(value) => {
                change({ travelKm: Number(value) });
              }}
              size="lg"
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
                    <Selector
                      label={fill(t.opensLabel, { day })}
                      isLabelHidden
                      options={OPENS.map((v) => ({ value: v, label: timeLabel(lang, v) }))}
                      value={h.opens}
                      onChange={(opens) => {
                        setDay(h.weekday, { opens });
                      }}
                    />
                    <Text as="span" color="secondary" className="vp-hours__to">
                      {t.to}
                    </Text>
                    <Selector
                      id={`vp-f-close${String(h.weekday)}`}
                      label={fill(t.closesLabel, { day })}
                      isLabelHidden
                      options={CLOSES.map((v) => ({ value: v, label: timeLabel(lang, v) }))}
                      value={h.closes}
                      onChange={(closes) => {
                        setDay(h.weekday, { closes });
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
