"use client";

import { FieldStatus } from "@astryxdesign/core/FieldStatus";
import { Selector } from "@astryxdesign/core/Selector";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { post } from "../lib/client";
import { type Lang, MESSAGES, applyErrorText, applyFailure, isApplyOutage } from "../lib/i18n";
import { markApplied } from "../lib/just-applied";
import {
  type BusinessForm,
  type BusinessScreen,
  type FormErrors,
  PROVINCES,
  type Province,
  GROUPS,
  rememberGroup,
  type Group,
  applyBody,
  screenErrors,
} from "../lib/setup";
import { renewSession } from "../lib/step-up";
import { dropDraft, loadDraft, saveBusiness, wizardProgress } from "../lib/steps";
import { createTurnstile } from "../lib/turnstile";
import { GROUP_OBJECT, groupPhoto, objectSrc } from "../lib/photos";
import { DoneScreen, NextButton, WizardFrame } from "./WizardFrame";

const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? "";

const EMPTY: BusinessForm = {
  group: undefined,
  displayName: "",
  legalName: "",
  businessNumber: "",
  line1: "",
  line2: "",
  city: "",
  province: undefined,
  postalCode: "",
};

const SCREENS: readonly BusinessScreen[] = ["what", "names", "where"];

/**
 * Get started, step 1 "Your business" (D-207): one question per screen. What you do, as eight photo
 * tiles; what the business is called; where it is. Next on the last sends vendor-service `apply`
 * (D-023) with Turnstile; the page then shows the success screen and the saved toast; a failed
 * apply stays there with its words (`applyFailure`: a blip once, then plainly ours with support's
 * address and the reference). Nothing is on the server before that, so "Save and exit" keeps the
 * answers in this browser (never the business number) until they are sent or the person signs out.
 * One idempotency key per visit, so a retry after a lost answer cannot apply twice;
 * APPLICATION_OPEN (already applied) counts as done.
 */
export function BusinessWizard({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const [form, setForm] = useState<BusinessForm>(EMPTY);
  const [errors, setErrors] = useState<FormErrors>({});
  const [refusal, setRefusal] = useState<
    { title: string; detail?: string; ref?: string } | undefined
  >(undefined);
  // Failures in a row the page cannot name: the second one is said to be ours (D-206).
  const outages = useRef(0);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [screen, setScreen] = useState<BusinessScreen>("what");
  const title = useRef<HTMLHeadingElement>(null);
  const key = useRef(`apply-${crypto.randomUUID()}`);
  const widget = useRef<HTMLDivElement>(null);
  const solve = useRef<(() => Promise<string>) | undefined>(undefined);

  useEffect(() => {
    if (widget.current !== null && solve.current === undefined) {
      solve.current = createTurnstile({
        siteKey: SITE_KEY,
        container: widget.current,
        locale: lang,
      });
    }
  }, [lang]);

  // What "Save and exit" kept, once mounted (the server has no storage to read).
  useEffect(() => {
    const kept = loadDraft(window.localStorage, "business");
    if (kept !== undefined) setForm(kept);
  }, []);

  const set = <K extends keyof BusinessForm>(name: K, value: BusinessForm[K]): void => {
    setForm((f) => ({ ...f, [name]: value }));
    if (errors[name] !== undefined) setErrors((e) => ({ ...e, [name]: undefined }));
  };

  /** The first field that needs something gets the cursor. */
  const showErrors = (found: FormErrors): void => {
    setErrors(found);
    const first = Object.keys(found)[0];
    if (first !== undefined) document.getElementById(`vp-f-${first}`)?.focus();
  };

  const go = (next: BusinessScreen): void => {
    setScreen(next);
    // The new screen's question gets the focus, so a screen reader hears where it is.
    window.setTimeout(() => title.current?.focus(), 0);
  };

  const submit = async (): Promise<void> => {
    const at = SCREENS.indexOf(screen);
    const next = SCREENS[at + 1];
    if (next !== undefined) {
      const found = screenErrors(form, screen);
      if (Object.keys(found).length > 0) showErrors(found);
      else go(next);
      return;
    }
    const checked = applyBody(form, key.current);
    if (!checked.ok) {
      showErrors(checked.errors);
      return;
    }
    setBusy(true);
    setRefusal(undefined);
    let token: string;
    try {
      token = await (solve.current ?? (() => Promise.reject(new Error("no widget"))))();
    } catch {
      setBusy(false);
      setRefusal({ title: applyErrorText(lang, "CAPTCHA_FAILED") });
      return;
    }
    const answer = await post("/api/vendor-service/apply", checked.body, {
      headers: { "x-turnstile-token": token },
    });
    if (answer.ok || answer.code === "APPLICATION_OPEN") {
      // The portal's onboarding state until the token carries the store (src/lib/setup.ts).
      if (form.group !== undefined) rememberGroup(window.localStorage, form.group);
      dropDraft(window.localStorage, "business");
      setSent(true);
      // The next token names the store and its owner (D-249): asked for now rather than when this
      // one runs out, within the hour. Once; whatever comes of it, the page goes on as it is.
      markApplied(window.sessionStorage);
      void renewSession();
      return;
    }
    if (answer.status === 401) {
      // Kept first, so a session that ended while filling the form loses nothing.
      saveBusiness(window.localStorage, form);
      window.location.assign(`/${lang}/sign-in?r=ended`);
      return;
    }
    setBusy(false);
    outages.current = isApplyOutage(answer) ? outages.current + 1 : 0;
    setRefusal(applyFailure(lang, answer.code, outages.current, answer.requestId));
  };

  if (sent)
    return (
      <DoneScreen
        lang={lang}
        group={form.group}
        title={t.doneTitle}
        body={t.doneBody}
        toast={t.toastSaved}
      />
    );

  const field = (
    name:
      "displayName" | "legalName" | "businessNumber" | "line1" | "line2" | "city" | "postalCode",
    label: string,
    extra: { hint?: string; tip?: string; optional?: boolean; auto?: string } = {},
  ): ReactNode => {
    const error = errors[name];
    return (
      <TextInput
        id={`vp-f-${name}`}
        label={label}
        value={form[name]}
        onChange={(value) => {
          set(name, value);
        }}
        size="lg"
        isDisabled={busy}
        {...(extra.hint === undefined ? {} : { description: extra.hint })}
        {...(extra.tip === undefined ? {} : { labelTooltip: extra.tip })}
        {...(extra.optional === true ? { isOptional: true } : {})}
        {...(extra.auto === undefined ? {} : { autoComplete: extra.auto })}
        {...(error === undefined
          ? {}
          : { status: { type: "error", message: t[error] }, statusVariant: "detached" })}
      />
    );
  };

  const at = SCREENS.indexOf(screen);
  const previous = SCREENS[at - 1];
  return (
    <WizardFrame
      lang={lang}
      title={screen === "what" ? t.groupLabel : screen === "names" ? t.wizTitle : t.wizWhereTitle}
      titleRef={title}
      progress={wizardProgress(form.group, "business", at)}
      photo={screen === "what" ? undefined : groupPhoto(form.group)}
      save={() => {
        saveBusiness(window.localStorage, form);
      }}
      refusal={refusal?.title}
      refusalDetail={refusal?.detail}
      refusalRef={refusal?.ref}
      back={
        previous === undefined
          ? { href: `/${lang}/setup` }
          : {
              onClick: () => {
                go(previous);
              },
              isDisabled: busy,
            }
      }
      primary={<NextButton lang={lang} busy={busy} />}
      onSubmit={() => {
        void submit();
      }}
    >
      {screen === "what" ? (
        <GroupTiles
          lang={lang}
          value={form.group}
          error={errors.group === undefined ? undefined : t[errors.group]}
          onChange={(value) => {
            set("group", value);
          }}
        />
      ) : screen === "names" ? (
        <>
          {field("displayName", t.displayNameLabel, {
            hint: t.displayNameHint,
            auto: "organization",
          })}
          {field("legalName", t.legalNameLabel, { hint: t.legalNameHint })}
          {field("businessNumber", t.businessNumberLabel, {
            optional: true,
            tip: t.businessNumberTip,
          })}
        </>
      ) : (
        <>
          {field("line1", t.line1Label, { auto: "address-line1" })}
          {field("line2", t.line2Label, { optional: true, auto: "address-line2" })}
          <div className="vp-wiz__row">
            {field("city", t.cityLabel, { auto: "address-level2" })}
            {field("postalCode", t.postalCodeLabel, { auto: "postal-code" })}
          </div>
          <Selector
            id="vp-f-province"
            label={t.provinceLabel}
            options={PROVINCES.map((p) => ({ value: p, label: t[`prov_${p}`] }))}
            value={form.province ?? ""}
            onChange={(value) => {
              set("province", value as Province);
            }}
            size="lg"
            isDisabled={busy}
            {...(errors.province === undefined
              ? {}
              : {
                  status: { type: "error", message: t[errors.province] },
                  statusVariant: "detached",
                })}
          />
        </>
      )}
      <div ref={widget} className="vp-turnstile" />
    </WizardFrame>
  );
}

/**
 * "What do you do?" as eight photo tiles (D-207). The one line above them says to pick the closest,
 * then what the chosen answer covers, or that an answer is needed: one line, so nothing moves.
 */
function GroupTiles({
  lang,
  value,
  error,
  onChange,
}: {
  lang: Lang;
  value: Group | undefined;
  error: string | undefined;
  onChange: (value: Group | undefined) => void;
}): ReactNode {
  const t = MESSAGES[lang];
  const hint =
    value === "home" || value === "beauty" || value === "wellness" || value === "vehicle"
      ? t[`hint_${value}`]
      : t.groupLede;
  return (
    <div className="vp-tiles">
      <div id="vp-group-line" className="vp-tiles__line">
        {/* FieldStatus announces itself, so only the hint is a live region. */}
        {error === undefined ? (
          <Text as="p" color="secondary" aria-live="polite">
            {hint}
          </Text>
        ) : (
          <FieldStatus type="error" variant="detached" message={error} />
        )}
      </div>
      <ToggleButtonGroup
        className="vp-tiles__grid"
        label={t.groupLabel}
        aria-describedby="vp-group-line"
        value={value ?? null}
        onChange={(next) => {
          onChange((next ?? undefined) as Group | undefined);
        }}
      >
        {(Object.keys(GROUPS) as Group[]).map((g, i) => (
          <ToggleButton
            key={g}
            id={i === 0 ? "vp-f-group" : undefined}
            className="vp-tile"
            value={g}
            label={t[`group_${g}`]}
          >
            <img
              className="vp-tile__object"
              src={objectSrc(GROUP_OBJECT[g])}
              alt=""
              width={98}
              height={98}
              decoding="async"
              draggable={false}
            />
            <span className="vp-tile__name">{t[`group_${g}`]}</span>
          </ToggleButton>
        ))}
      </ToggleButtonGroup>
    </div>
  );
}

/** One choice as 36 px chips (the reference lock), with its label, hint and error. */
export function Chips({
  name,
  label,
  hint,
  options,
  value,
  error,
  isDisabled,
  onChange,
}: {
  name: string;
  label: string;
  hint: string | undefined;
  options: { value: string; label: string }[];
  value: string | undefined;
  error: string | undefined;
  isDisabled: boolean;
  onChange: (value: string | undefined) => void;
}): ReactNode {
  const described = [
    hint === undefined ? "" : `vp-${name}-hint`,
    error === undefined ? "" : `vp-${name}-error`,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <fieldset className="vp-wiz__chips" aria-describedby={described === "" ? undefined : described}>
      <legend className="vp-wiz__legend">{label}</legend>
      <ToggleButtonGroup
        label={label}
        value={value ?? null}
        onChange={(next) => {
          onChange(next ?? undefined);
        }}
        isDisabled={isDisabled}
      >
        {options.map((o, i) => (
          <ToggleButton
            key={o.value}
            id={i === 0 ? `vp-f-${name}` : undefined}
            value={o.value}
            label={o.label}
          />
        ))}
      </ToggleButtonGroup>
      {hint === undefined ? null : (
        <Text as="p" color="secondary" id={`vp-${name}-hint`} className="vp-wiz__hint">
          {hint}
        </Text>
      )}
      {error === undefined ? null : (
        <FieldStatus id={`vp-${name}-error`} type="error" variant="detached" message={error} />
      )}
    </fieldset>
  );
}
