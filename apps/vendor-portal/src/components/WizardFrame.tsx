"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Toast } from "@astryxdesign/core/Toast";
import { Wordmark } from "@heydovo/ui";
import { type ReactNode, type Ref, type SyntheticEvent, useEffect, useRef, useState } from "react";

import { type Lang, MESSAGES, fill } from "../lib/i18n";
import type { ObjectName, Photo } from "../lib/photos";
import { PhotoSlot, StudioObject } from "./PhotoSlot";
import { Progress } from "./Progress";
import { SignOutButton } from "./SignOut";

/**
 * GlossGenius 9970's full-screen wizard around 9925's portrait (D-180), shared by every Get started
 * step: the white card on grey with the wordmark, "Sign out" and a close X (D-206: 9970's bar holds
 * only the wordmark and X, and their "Log out" is a quiet row in the account menu, 9983; ours sits
 * beside the X so no signed-in screen is without it), a small step label, one question,
 * its fields, then the footer as the card's last block, never sticky (the segmented line; Back
 * left, "Skip this step" and the primary right). The portrait of the chosen answer sits right on
 * wide screens and is never fetched on the phone.
 */
export function WizardFrame({
  lang,
  title,
  titleRef,
  progress,
  hero,
  refusal,
  refusalDetail,
  refusalRef,
  back,
  skip = true,
  primary,
  onSubmit,
  children,
}: {
  lang: Lang;
  title: string;
  titleRef: Ref<HTMLHeadingElement>;
  progress: { n: number; total: number };
  hero: Photo;
  refusal?: string | undefined;
  /** A second line under the refusal (step 1's outage: support's address and the reference). */
  refusalDetail?: string | undefined;
  /** The reference support finds that try by, kept whole on its own line. */
  refusalRef?: string | undefined;
  /** Back: a link (the first screen goes home) or the previous screen. */
  back: { href: string } | { onClick: () => void; isDisabled?: boolean };
  skip?: boolean;
  /** The footer's primary action (Next in lime, a submit button). */
  primary: ReactNode;
  onSubmit: () => void;
  children: ReactNode;
}): ReactNode {
  const t = MESSAGES[lang];
  const home = `/${lang}`;
  return (
    <div className="vp-wiz">
      <form
        className="vp-wiz__card"
        noValidate
        onSubmit={(e: SyntheticEvent) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <header className="vp-wiz__bar">
          <a className="vp-home" href={home}>
            <Wordmark />
          </a>
          <span className="vp-wiz__exit">
            <SignOutButton lang={lang} />
            <IconButton
              label={t.close}
              variant="ghost"
              icon={<Icon icon="close" aria-hidden />}
              href={home}
            />
          </span>
        </header>
        <main className="vp-wiz__main" id="main">
          <div className="vp-wiz__col">
            <div className="vp-wiz__head">
              <Text as="p" color="secondary" className="vp-wiz__label">
                {t.wizLabel}
              </Text>
              <Heading
                level={1}
                id="vp-title"
                ref={titleRef}
                tabIndex={-1}
                className="vp-wiz__title"
              >
                {title}
              </Heading>
            </div>
            {refusal === undefined ? null : (
              <Banner
                className="vp-notice"
                status="error"
                title={refusal}
                {...(refusalDetail === undefined
                  ? {}
                  : {
                      description:
                        refusalRef === undefined ? (
                          refusalDetail
                        ) : (
                          <>
                            {refusalDetail} <span className="vp-ref">{refusalRef}</span>
                          </>
                        ),
                    })}
              />
            )}
            {children}
          </div>
        </main>
        <footer className="vp-wiz__foot">
          <Progress
            done={progress.n}
            total={progress.total}
            label={fill(t.wizProgress, { n: String(progress.n), total: String(progress.total) })}
          />
          <div className="vp-wiz__actions">
            {"href" in back ? (
              <Button
                className="vp-btn vp-btn--secondary"
                label={t.back}
                variant="secondary"
                size="lg"
                href={back.href}
              />
            ) : (
              <Button
                className="vp-btn vp-btn--secondary"
                label={t.back}
                variant="secondary"
                size="lg"
                isDisabled={back.isDisabled ?? false}
                onClick={back.onClick}
              />
            )}
            <span className="vp-wiz__end">
              {skip ? (
                <Button className="vp-btn" label={t.skip} variant="ghost" size="lg" href={home} />
              ) : null}
              {primary}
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

/** Next in lime: the one next step. */
export function NextButton({ lang, busy = false }: { lang: Lang; busy?: boolean }): ReactNode {
  return (
    <Button
      className="vp-btn"
      label={MESSAGES[lang].next}
      variant="primary"
      size="lg"
      type="submit"
      isLoading={busy}
    />
  );
}

/**
 * The success screen (GlossGenius 9970 step 14): the object, the headline, one line, then the next
 * step in lime (when there is one) and the way back home, with the past-tense toast.
 */
export function DoneScreen({
  lang,
  object,
  title,
  body,
  toast,
  next,
}: {
  lang: Lang;
  object: ObjectName;
  title: string;
  body: string;
  toast: string;
  next?: { label: string; href: string } | undefined;
}): ReactNode {
  const t = MESSAGES[lang];
  const heading = useRef<HTMLHeadingElement>(null);
  const [shown, setShown] = useState(true);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <div className="vp-wiz vp-done">
      <SignOutButton lang={lang} className="vp-done__out" />
      <main className="vp-done__main" id="main">
        <StudioObject name={object} />
        <Heading level={1} id="vp-title" ref={heading} tabIndex={-1} className="vp-done__title">
          {title}
        </Heading>
        <Text as="p" className="vp-done__body">
          {body}
        </Text>
        <div className="vp-done__actions">
          {next === undefined ? null : (
            <Button
              className="vp-btn"
              label={next.label}
              variant="primary"
              size="lg"
              href={next.href}
            />
          )}
          <Button
            className={next === undefined ? "vp-btn" : "vp-btn vp-btn--secondary"}
            label={t.doneButton}
            variant={next === undefined ? "primary" : "secondary"}
            size="lg"
            href={`/${lang}`}
          />
        </div>
      </main>
      {shown ? (
        <div className="vp-toast">
          <Toast
            type="info"
            body={toast}
            isAutoHide
            autoHideDuration={6000}
            onDismiss={() => {
              setShown(false);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * A set-up step that could not find out where this sign-in stands (D-206): never the step's form
 * on a guess. What home says when it cannot reach the store, with the way to try again and out.
 */
export function LoadFailed({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  return (
    <main className="vp-wiz vp-done" id="main">
      <EmptyState
        className="vp-state"
        headingLevel={1}
        icon={<StudioObject name="clock" />}
        title={t.loadFailedTitle}
        description={t.loadFailedBody}
        actions={
          <>
            <Button
              className="vp-btn vp-btn--secondary"
              label={t.tryAgain}
              variant="secondary"
              size="lg"
              onClick={() => {
                window.location.reload();
              }}
            />
            <SignOutButton lang={lang} />
          </>
        }
      />
    </main>
  );
}
