"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Link } from "@astryxdesign/core/Link";
import { Heading, Text } from "@astryxdesign/core/Text";
import { type ReactNode, type SyntheticEvent, useEffect, useRef, useState } from "react";

import { post } from "../lib/client";
import { type Lang, MESSAGES, SUPPORT_EMAIL, errorText } from "../lib/i18n";
import { markWelcome } from "../lib/welcome";
import { CodeBoxes } from "./CodeBoxes";

/** What `/auth/enrol/start` gives the page: the key, its `otpauth://` address, the QR picture. */
export interface Setup {
  secret: string;
  uri: string;
  qr: string | undefined;
}

export function setupOf(body: unknown): Setup | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { secret, uri, qr } = body as Record<string, unknown>;
  if (typeof secret !== "string" || typeof uri !== "string") return undefined;
  // Only ever an authenticator address: the link below must not open anything else.
  if (!uri.startsWith("otpauth://totp/")) return undefined;
  return { secret, uri, qr: typeof qr === "string" ? qr : undefined };
}

/** The key in groups of four, as authenticator apps show it. */
export const grouped = (secret: string): string => secret.replace(/(.{4})(?=.)/g, "$1 ");

/**
 * Supabase's QR picture as an image address. It is drawn as an `<img>` (the CSP's `img-src data:`
 * is there for this, D-167), never put into the page as markup, so nothing in it can run.
 */
export const qrSrc = (svg: string): string => `data:image/svg+xml,${encodeURIComponent(svg)}`;

/** Codes that end the set-up: the person signs in again and starts it afresh. */
const RESTART = new Set(["SESSION_INVALID", "TWO_FACTOR_REQUIRED"]);

/**
 * Sign-up's last question (D-023, D-203): the authenticator app. The page asks the Worker for a
 * new factor once (`/auth/enrol/start`), shows Supabase's QR code and the same key as text (and,
 * on a phone, a link that opens the authenticator app with it), then checks the first 6-digit
 * code (`/auth/enrol/verify`). Only that code makes the session (AAL2); until then the portal is
 * closed. The key lives in this page's memory only. No recovery codes: a lost authenticator is
 * reset by support after an identity check (docs/AUTH.md §3).
 */
export function EnrolForm({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const [setup, setSetup] = useState<Setup | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const code = useRef("");
  const sending = useRef(false);
  const started = useRef(false);

  const toSignIn = (reason: "ended" | "codes"): void => {
    window.location.assign(`/${lang}/sign-in?r=${reason}`);
  };

  const start = async (): Promise<void> => {
    setFailed(false);
    const answer = await post("/auth/enrol/start");
    if (answer.ok) {
      const got = setupOf(answer.body);
      if (got === undefined) setFailed(true);
      else setSetup(got);
      return;
    }
    if (RESTART.has(answer.code)) toSignIn("ended");
    else setFailed(true);
  };

  useEffect(() => {
    // Once: a second factor made by a repeated effect would replace the one on screen.
    if (started.current) return;
    started.current = true;
    void start();
  }, []);

  const submit = async (): Promise<void> => {
    if (sending.current) return;
    if (!/^\d{6}$/.test(code.current)) {
      setError(t.errCodeFormat);
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(undefined);
    const answer = await post("/auth/enrol/verify", { code: code.current });
    if (answer.ok) {
      markWelcome(window.sessionStorage);
      window.location.assign(`/${lang}`);
      return;
    }
    if (RESTART.has(answer.code) || answer.code === "TOO_MANY_CODES") {
      toSignIn(answer.code === "TOO_MANY_CODES" ? "codes" : "ended");
      return;
    }
    sending.current = false;
    setBusy(false);
    setError(answer.code === "CODE_INVALID" ? t.errEnrolCode : errorText(lang, answer.code));
    code.current = "";
    setResetKey((k) => k + 1);
  };

  const copy = async (): Promise<void> => {
    if (setup === undefined) return;
    try {
      await navigator.clipboard.writeText(setup.secret);
      setCopied(true);
    } catch {
      // No clipboard here: the key is on screen to type.
    }
  };

  const otherAccount = async (): Promise<void> => {
    await post("/auth/sign-out");
    window.location.assign(`/${lang}/sign-in`);
  };

  return (
    <form
      className="vp-form"
      noValidate
      onSubmit={(e: SyntheticEvent) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Heading level={1} id="vp-title" className="vp-title">
        {t.enrolTitle}
      </Heading>
      <Text as="p" className="vp-lede vp-lede--tight">
        {t.enrolLede}
      </Text>
      {failed ? (
        <>
          <Banner className="vp-notice" status="info" title={t.enrolFailed} />
          <Button
            className="vp-main-action"
            label={t.tryAgain}
            variant="primary"
            size="lg"
            type="button"
            onClick={() => {
              void start();
            }}
          />
        </>
      ) : setup === undefined ? (
        <Text as="p" color="secondary" className="vp-hint" role="status">
          {t.enrolLoading}
        </Text>
      ) : (
        <>
          <section className="vp-enrol" aria-labelledby="vp-enrol-scan">
            <Text as="h2" id="vp-enrol-scan" className="vp-enrol__step">
              {t.enrolScan}
            </Text>
            {setup.qr === undefined ? null : (
              <img
                className="vp-enrol__qr"
                src={qrSrc(setup.qr)}
                alt={t.enrolQrAlt}
                width={200}
                height={200}
              />
            )}
            <Text as="p" color="secondary" className="vp-enrol__lead">
              {t.enrolKeyLead}
            </Text>
            <div className="vp-enrol__key">
              <Text as="span" className="vp-enrol__secret" data-testid="vp-secret">
                {grouped(setup.secret)}
              </Text>
              <Button
                label={copied ? t.enrolCopied : t.enrolCopy}
                className="vp-btn--secondary vp-enrol__copy"
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => {
                  void copy();
                }}
              />
            </div>
            <Text as="p" className="vp-enrol__open">
              <Link href={setup.uri} label={t.enrolOpenApp}>
                {t.enrolOpenApp}
              </Link>
            </Text>
          </section>
          <CodeBoxes
            label={t.enrolCodeLabel}
            hint={t.codeHint}
            error={error}
            busy={busy}
            resetKey={resetKey}
            autoFocus={false}
            onChange={(next) => {
              code.current = next;
              if (next.length > 0 && error !== undefined) setError(undefined);
            }}
            onComplete={() => {
              void submit();
            }}
          />
          <Button
            className="vp-main-action"
            label={t.enrolButton}
            variant="primary"
            size="lg"
            type="submit"
            isLoading={busy}
          />
        </>
      )}
      <Button
        label={t.otherAccount}
        variant="ghost"
        size="lg"
        className="vp-full"
        type="button"
        isDisabled={busy}
        onClick={() => {
          void otherAccount();
        }}
      />
      <Text as="p" color="secondary" className="vp-help">
        {t.enrolKeep}{" "}
        <Link href={`mailto:${SUPPORT_EMAIL}`} label={SUPPORT_EMAIL}>
          {SUPPORT_EMAIL}
        </Link>
      </Text>
    </form>
  );
}
