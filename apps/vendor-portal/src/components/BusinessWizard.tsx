"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { Selector } from "@astryxdesign/core/Selector";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import { HeyDovoTheme, Wordmark } from "@heydovo/ui";
import { type ReactNode, type SyntheticEvent, useEffect, useRef, useState } from "react";

import { post } from "../lib/client";
import { type Lang, MESSAGES, applyErrorText, fill } from "../lib/i18n";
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
  portalOf,
} from "../lib/setup";
import { createTurnstile } from "../lib/turnstile";
import { Segments } from "./Segments";
import { heroPhoto } from "../lib/photos";
import { PhotoSlot, StudioObject } from "./PhotoSlot";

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
 * then shows the success screen and the saved toast. Skip and Back send nothing. One idempotency key per visit, so a retry after a lost
 * answer cannot apply twice; APPLICATION_OPEN (already applied) counts as done.
 */
export function BusinessWizard({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const home = `/${lang}`;
  const [form, setForm] = useState<BusinessForm>(EMPTY);
  const [errors, setErrors] = useState<FormErrors>({});
  const [refusal, setRefusal] = useState<string | undefined>(undefined);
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
      setRefusal(applyErrorText(lang, "CAPTCHA_FAILED"));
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
    setRefusal(applyErrorText(lang, answer.code));
  };

  if (sent) return <Done lang={lang} />;

  const field = (
    name:
      "displayName" | "legalName" | "businessNumber" | "line1" | "line2" | "city" | "postalCode",
    label: string,
    extra: { hint?: string; optional?: boolean; auto?: string } = {},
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
        {...(extra.optional === true ? { isOptional: true } : {})}
        {...(extra.auto === undefined ? {} : { autoComplete: extra.auto })}
        {...(error === undefined
          ? {}
          : { status: { type: "error", message: t[error] }, statusVariant: "detached" })}
      />
    );
  };

  // GlossGenius 9925 steps 10 to 16: the form left, a portrait of the chosen niche right.
  const hero = heroPhoto(form.group);
  // Step 1 is two screens, then Get started's other cards, one screen each.
  const total = portalOf(form.group).cards.length + 1;
  const n = screen === "what" ? 1 : 2;

  return (
    <div className="vp-wiz">
      <form
        className="vp-wiz__card"
        noValidate
        onSubmit={(e: SyntheticEvent) => {
          e.preventDefault();
          void submit();
        }}
      >
        <header className="vp-wiz__bar">
          <a className="vp-home" href={home}>
            <Wordmark />
          </a>
          <Button
            label={t.close}
            variant="ghost"
            isIconOnly
            icon={<Icon icon="close" aria-hidden />}
            href={home}
          />
        </header>
        <main className="vp-wiz__main" id="main">
          <div className="vp-wiz__col">
            <div className="vp-wiz__head">
              <Text as="p" color="secondary" className="vp-wiz__label">
                {t.wizLabel}
              </Text>
              <Heading level={1} id="vp-title" ref={title} tabIndex={-1} className="vp-wiz__title">
                {screen === "what" ? t.wizTitle : t.wizWhereTitle}
              </Heading>
            </div>
            {refusal === undefined ? null : (
              <Banner className="vp-notice" status="error" title={refusal} />
            )}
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
                {field("businessNumber", t.businessNumberLabel, { optional: true })}
              </>
            )}
            <div ref={widget} className="vp-turnstile" />
          </div>
        </main>
        <footer className="vp-wiz__foot">
          <Segments
            done={n}
            total={total}
            label={fill(t.wizProgress, { n: String(n), total: String(total) })}
          />
          <div className="vp-wiz__actions">
            {screen === "what" ? (
              <Button
                className="vp-btn vp-btn--secondary"
                label={t.back}
                variant="secondary"
                size="lg"
                href={home}
              />
            ) : (
              <Button
                className="vp-btn vp-btn--secondary"
                label={t.back}
                variant="secondary"
                size="lg"
                isDisabled={busy}
                onClick={() => {
                  go("what");
                }}
              />
            )}
            <span className="vp-wiz__end">
              <Button className="vp-btn" label={t.skip} variant="ghost" size="lg" href={home} />
              <Button
                className="vp-btn"
                label={t.next}
                variant="primary"
                size="lg"
                type="submit"
                isLoading={busy}
              />
            </span>
          </div>
        </footer>
      </form>
      <PhotoSlot
        src={hero.src}
        alt={t[hero.alt]}
        className="vp-wiz__photo"
        lazy
        width={960}
        height={1280}
      />
    </div>
  );
}

/** One choice as 36 px chips (the reference lock), with its label, hint and error. */
function Chips({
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
        <Text as="p" id={`vp-${name}-error`} className="vp-wiz__error" role="alert">
          {error}
        </Text>
      )}
    </fieldset>
  );
}

/** The success screen (GlossGenius 9970 step 14): the headline, one line, one button. */
function Done({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <div className="vp-wiz vp-done">
      <main className="vp-done__main" id="main">
        <StudioObject name="checklist" />
        <Heading level={1} id="vp-title" ref={heading} tabIndex={-1} className="vp-done__title">
          {t.doneTitle}
        </Heading>
        <Text as="p" className="vp-done__body">
          {t.doneBody}
        </Text>
        <Button
          className="vp-btn"
          label={t.doneButton}
          variant="primary"
          size="lg"
          href={`/${lang}`}
        />
      </main>
      <HeyDovoTheme mode="dark">
        <p className="vp-toast" role="status">
          <Icon icon="check" size="sm" aria-hidden />
          <span>{t.toastSaved}</span>
        </p>
      </HeyDovoTheme>
    </div>
  );
}
