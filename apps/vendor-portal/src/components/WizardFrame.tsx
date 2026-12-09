"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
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

/**
 * GlossGenius 9970's full-screen wizard around 9925's portrait (D-180), shared by every Get started
 * step: the white card on grey with the wordmark and a close X, a small step label, one question,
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
          <IconButton
            label={t.close}
            variant="ghost"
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
              <Banner className="vp-notice" status="error" title={refusal} />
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
