"use client";

import { FieldStatus } from "@astryxdesign/core/FieldStatus";
import { Selector } from "@astryxdesign/core/Selector";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { post } from "../lib/client";
import { type Lang, MESSAGES, applyErrorText, applyFailure, isApplyOutage } from "../lib/i18n";
import {
  type BusinessForm,
  type FormErrors,
  PROVINCES,
  type Province,
  GROUPS,
  rememberGroup,
  type Group,
  applyBody,
  firstScreenErrors,
} from "../lib/setup";
import { wizardProgress } from "../lib/steps";
import { createTurnstile } from "../lib/turnstile";
import { heroPhoto } from "../lib/photos";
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

/**
 * Get started, step 1 "Your business" (D-180, GlossGenius 9970's full-screen wizard, one short
 * screen at a time as in 9925 steps 10 to 16): the white card on grey with the wordmark and a close
 * X, a small step label, one question, its fields, then the footer at the card's bottom edge (the
 * segmented line; Back left, "Skip this step" and Next in lime right). 1a asks what you do and your
 * names; 1b where you are. Next on 1b sends vendor-service `apply` (D-023) with Turnstile; the page
 * then shows the success screen and the saved toast; a failed apply stays on 1b with its words
 * (`applyFailure`: a blip once, then plainly ours with support's address and the reference).
 * Skip and Back send nothing. One idempotency key per visit, so a retry after a lost
 * answer cannot apply twice; APPLICATION_OPEN (already applied) counts as done.
 */
export function BusinessWizard({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const home = `/${lang}`;
  const [form, setForm] = useState<BusinessForm>(EMPTY);
  const [errors, setErrors] = useState<FormErrors>({});
  const [refusal, setRefusal] = useState<
    { title: string; detail?: string; ref?: string } | undefined
  >(undefined);
  // Failures in a row the page cannot name: the second one is said to be ours (D-206).
  const outages = useRef(0);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [screen, setScreen] = useState<"what" | "where">("what");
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

  const go = (next: "what" | "where"): void => {
    setScreen(next);
    // The new screen's question gets the focus, so a screen reader hears where it is.
    window.setTimeout(() => title.current?.focus(), 0);
  };

  const submit = async (): Promise<void> => {
    if (screen === "what") {
      const found = firstScreenErrors(form);
      if (Object.keys(found).length > 0) showErrors(found);
      else go("where");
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
      setSent(true);
      return;
    }
    if (answer.status === 401) {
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
        object="checklist"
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

  return (
    <WizardFrame
      lang={lang}
      title={screen === "what" ? t.wizTitle : t.wizWhereTitle}
      titleRef={title}
      progress={wizardProgress(form.group, "business", screen === "what" ? 0 : 1)}
      hero={heroPhoto(form.group)}
      refusal={refusal?.title}
      refusalDetail={refusal?.detail}
      refusalRef={refusal?.ref}
      back={
        screen === "what"
          ? { href: home }
          : {
              onClick: () => {
                go("what");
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
        <>
          <Chips
            name="group"
            label={t.groupLabel}
            hint={
              form.group === "home" ||
              form.group === "beauty" ||
              form.group === "wellness" ||
              form.group === "vehicle"
                ? t[`hint_${form.group}`]
                : undefined
            }
            options={(Object.keys(GROUPS) as Group[]).map((g) => ({
              value: g,
              label: t[`group_${g}`],
            }))}
            value={form.group}
            error={errors.group === undefined ? undefined : t[errors.group]}
            isDisabled={busy}
            onChange={(value) => {
              set("group", value as Group | undefined);
            }}
          />
          {field("displayName", t.displayNameLabel, {
            hint: t.displayNameHint,
            auto: "organization",
          })}
          {field("legalName", t.legalNameLabel, { hint: t.legalNameHint })}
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
          {field("businessNumber", t.businessNumberLabel, {
            optional: true,
            tip: t.businessNumberTip,
          })}
        </>
      )}
      <div ref={widget} className="vp-turnstile" />
    </WizardFrame>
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
