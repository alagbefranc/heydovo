"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Link } from "@astryxdesign/core/Link";
import { Heading, Text } from "@astryxdesign/core/Text";
import { type ReactNode, type SyntheticEvent, useEffect, useRef, useState } from "react";

import { post } from "../lib/client";
import { type Setup, grouped, qrSrc, setupOf } from "../lib/enrol";
import { signInError } from "../lib/refusals";
import { WORDS } from "../lib/words";
import { CodeBoxes } from "./CodeBoxes";
import { OtherAccount } from "./OtherAccount";
import { isOver, toSignIn, useCodeStep } from "./useCodeStep";

/**
 * A new account's first sign-in: its authenticator app (the vendor portal's, D-203). The page asks
 * the Worker for a new factor once, shows Supabase's QR code and the same key as text (and, on a
 * phone, a link that opens the app with it), then checks the first code. Only that code makes the
 * session; until then the portal is closed. The key lives in this page's memory only.
 */
export function EnrolForm(): ReactNode {
  const [setup, setSetup] = useState<Setup | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [isCopied, setIsCopied] = useState(false);
  const { boxes, submit } = useCodeStep("/auth/enrol/verify", WORDS.enrolBadCode);
  const isStarted = useRef(false);

  const start = async (): Promise<void> => {
    setProblem(undefined);
    const answer = await post("/auth/enrol/start");
    if (answer === undefined) return;
    if (answer.ok) {
      const got = setupOf(answer.body);
      if (got === undefined) setProblem(WORDS.enrolFailed);
      else setSetup(got);
    } else if (isOver(answer.code)) toSignIn();
    else setProblem(signInError(answer.code));
  };

  useEffect(() => {
    // Once: a second factor made by a repeated effect would replace the one on screen.
    if (isStarted.current) return;
    isStarted.current = true;
    void start();
  }, []);

  const copy = async (): Promise<void> => {
    if (setup === undefined) return;
    try {
      await navigator.clipboard.writeText(setup.secret);
      setIsCopied(true);
    } catch {
      // No clipboard here: the key is on screen to type.
    }
  };

  return (
    <form
      className="ap-form"
      noValidate
      onSubmit={(e: SyntheticEvent) => {
        e.preventDefault();
        if (setup !== undefined) submit();
      }}
    >
      <Heading level={1} id="ap-title" className="ap-title">
        {WORDS.enrolTitle}
      </Heading>
      <Text as="p" className="ap-lede ap-lede--tight">
        {WORDS.enrolLede}
      </Text>
      {problem !== undefined ? (
        <>
          <Banner className="ap-notice" role="alert" status="error" title={problem} />
          <Button
            className="ap-main-action"
            label={WORDS.tryAgain}
            variant="primary"
            size="lg"
            type="button"
            onClick={() => {
              void start();
            }}
          />
        </>
      ) : setup === undefined ? (
        <Text as="p" color="secondary" className="ap-hint" role="status">
          {WORDS.enrolLoading}
        </Text>
      ) : (
        <>
          <section className="ap-enrol" aria-labelledby="ap-enrol-scan">
            <Text as="h2" id="ap-enrol-scan" className="ap-enrol__step">
              {WORDS.enrolScan}
            </Text>
            {setup.qr === undefined ? null : (
              <img
                className="ap-enrol__qr"
                src={qrSrc(setup.qr)}
                alt={WORDS.enrolQrAlt}
                width={200}
                height={200}
              />
            )}
            <Text as="p" color="secondary" className="ap-enrol__lead">
              {WORDS.enrolKey}
            </Text>
            <div className="ap-enrol__key">
              <Text as="span" className="ap-enrol__secret" data-testid="ap-secret">
                {grouped(setup.secret)}
              </Text>
              <Button
                label={isCopied ? WORDS.copied : WORDS.copy}
                className="ap-btn ap-btn--secondary ap-enrol__copy"
                variant="secondary"
                size="lg"
                type="button"
                onClick={() => {
                  void copy();
                }}
              />
            </div>
            <Text as="p" className="ap-enrol__open">
              <Link href={setup.uri} label={WORDS.enrolOpen}>
                {WORDS.enrolOpen}
              </Link>
            </Text>
          </section>
          <CodeBoxes label={WORDS.enrolCode} hint={WORDS.codeHint} autoFocus={false} {...boxes} />
          <Button
            className="ap-main-action"
            label={WORDS.enrolButton}
            variant="primary"
            size="lg"
            type="submit"
            isLoading={boxes.busy}
          />
        </>
      )}
      <OtherAccount isDisabled={boxes.busy} />
    </form>
  );
}
