"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Field } from "@astryxdesign/core/Field";
import { Link } from "@astryxdesign/core/Link";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { type ReactNode, type SyntheticEvent, useEffect, useId, useRef, useState } from "react";

import { post } from "../lib/client";
import { type Lang, MESSAGES, SUPPORT_EMAIL, errorText } from "../lib/i18n";
import { createTurnstile } from "../lib/turnstile";

/**
 * Inlined at build time (docs/ENV.md: a public value). Empty means no sign-in can be made, so a
 * staging or production build without it is refused (next.config.ts, src/config/site-key.ts).
 */
const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? "";

/**
 * Step 1: email, password and an invisible Turnstile check (Supabase Auth verifies its token).
 * The email is Astryx's TextInput; the password is a native input inside Astryx's Field, because
 * a controlled input's value is mirrored into the DOM's `value` attribute (the secure pages' PIN
 * precedent). One message for a wrong email or a wrong password (docs/AUTH.md §3).
 */
export function SignInForm({
  lang,
  notice,
}: {
  lang: Lang;
  notice: string | undefined;
}): ReactNode {
  const t = MESSAGES[lang];
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const password = useRef<HTMLInputElement>(null);
  const widget = useRef<HTMLDivElement>(null);
  const solve = useRef<(() => Promise<string>) | undefined>(undefined);
  const passwordId = useId();
  const errorId = useId();

  useEffect(() => {
    if (widget.current !== null && solve.current === undefined) {
      solve.current = createTurnstile({
        siteKey: SITE_KEY,
        container: widget.current,
        locale: lang,
      });
    }
  }, [lang]);

  const submit = async (): Promise<void> => {
    const pass = password.current?.value ?? "";
    if (email.trim() === "" || pass === "") {
      setError(t.errFields);
      return;
    }
    setBusy(true);
    setError(undefined);
    let turnstileToken: string;
    try {
      turnstileToken = await (solve.current ?? (() => Promise.reject(new Error("no widget"))))();
    } catch {
      setBusy(false);
      setError(t.errCaptcha);
      return;
    }
    const answer = await post("/auth/sign-in", {
      email: email.trim(),
      password: pass,
      turnstileToken,
    });
    if (answer.ok) {
      window.location.assign(`/${lang}/sign-in/2fa`);
      return;
    }
    setBusy(false);
    setError(errorText(lang, answer.code));
    if (answer.code === "INVALID_CREDENTIALS" && password.current !== null) {
      password.current.value = "";
      password.current.focus();
    }
  };

  return (
    <form
      className="vp-form"
      noValidate
      aria-labelledby="vp-title"
      onSubmit={(e: SyntheticEvent) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="vp-form__head">
        <Heading level={1} id="vp-title" className="vp-title">
          {t.signInTitle}
        </Heading>
        <Text as="p" color="secondary" className="vp-lede">
          {t.signInLede}
        </Text>
      </div>
      {notice === undefined ? null : <Banner status="info" title={notice} />}
      <div className="vp-field-lg">
        <TextInput
          label={t.emailLabel}
          type="email"
          value={email}
          onChange={setEmail}
          autoComplete="username"
          inputMode="email"
          autoCapitalize="none"
          hasAutoCorrect={false}
          hasSpellCheck={false}
          isDisabled={busy}
          size="lg"
        />
      </div>
      <Field
        label={t.passwordLabel}
        inputID={passwordId}
        isDisabled={busy}
        {...(error === undefined
          ? {}
          : { status: { type: "error", message: error, messageID: errorId } })}
      >
        <input
          id={passwordId}
          ref={password}
          className="vp-input"
          type="password"
          autoComplete="current-password"
          disabled={busy}
          aria-invalid={error === undefined ? undefined : true}
          aria-describedby={error === undefined ? undefined : errorId}
        />
      </Field>
      <div ref={widget} className="vp-turnstile" />
      <Button
        className="vp-main-action"
        label={t.signInButton}
        variant="primary"
        size="lg"
        type="submit"
        isLoading={busy}
      />
      <Text as="p" color="secondary" className="vp-help">
        {t.trouble}{" "}
        <Link href={`mailto:${SUPPORT_EMAIL}`} label={SUPPORT_EMAIL}>
          {SUPPORT_EMAIL}
        </Link>
      </Text>
    </form>
  );
}
