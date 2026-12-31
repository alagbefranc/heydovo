"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Toast } from "@astryxdesign/core/Toast";
import { Wordmark } from "@heydovo/ui";
import {
  type ReactNode,
  type SyntheticEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { type Lang, MESSAGES, fill } from "../lib/i18n";
import { type PeoplePhoto, groupPhoto } from "../lib/photos";
import type { Group } from "../lib/setup";
import { PART_COUNT } from "../lib/steps";
import { People, StudioObject } from "./PhotoSlot";
import { Progress } from "./Progress";
import { SignOutButton } from "./SignOut";

/**
 * The bar over every setup screen (D-207): the wordmark, "Sign out" (D-206: no signed-in screen is
 * without it) and the way out. "Save and exit" where the step keeps what was typed (`save`), plain
 * "Exit" where there is nothing typed to keep.
 */
export function SetupBar({
  lang,
  save,
}: {
  lang: Lang;
  save?: (() => void) | undefined;
}): ReactNode {
  const t = MESSAGES[lang];
  const home = `/${lang}`;
  return (
    <header className="vp-wiz__bar">
      <a className="vp-home" href={home}>
        <Wordmark />
      </a>
      <span className="vp-wiz__exit">
        <SignOutButton lang={lang} />
        {save === undefined ? (
          <Button className="vp-exit" label={t.close} variant="secondary" href={home} />
        ) : (
          <Button
            className="vp-exit"
            label={t.saveExit}
            variant="secondary"
            type="button"
            onClick={() => {
              try {
                save();
              } catch {
                // Storage refused (private mode, full): leaving still has to work.
              }
              window.location.assign(home);
            }}
          >
            {/* French is twice as long: the phone shows its short form, the name stays whole. */}
            <span className="vp-exit__long">{t.saveExit}</span>
            <span className="vp-exit__short">{t.saveExitShort}</span>
          </Button>
        )}
      </span>
    </header>
  );
}

/**
 * One question of the setup, full screen on white (D-207, the structure of Airbnb's "become a
 * host"): the bar, the question and its fields, then the foot as the last block, never sticky (the
 * three-part line; Back as text left, the primary right). With a `photo` the question sits left and
 * the people of the chosen answer right on a wide screen; the phone never fetches them. Without
 * one ("What do you do?") the question has the whole width.
 */
export function WizardFrame({
  lang,
  title,
  progress,
  photo,
  save,
  refusal,
  refusalDetail,
  refusalRef,
  back,
  primary,
  below,
  onSubmit,
  children,
}: {
  lang: Lang;
  /** The question. Another one is another screen of the step. */
  title: string;
  progress: { n: number; total: number; filled: number };
  photo?: PeoplePhoto | undefined;
  /** Keeps what was typed on this device; the bar then says "Save and exit". */
  save?: (() => void) | undefined;
  refusal?: string | undefined;
  /** A second line under the refusal (step 1's outage: support's address and the reference). */
  refusalDetail?: string | undefined;
  /** The reference support finds that try by, kept whole on its own line. */
  refusalRef?: string | undefined;
  /** Back: a link (a step's first screen) or the previous screen. */
  back: { href: string } | { onClick: () => void; isDisabled?: boolean };
  /** The foot's primary action (Next in lime, a submit button). */
  primary: ReactNode;
  /** What may open under the foot, so that nothing above it moves (step 1's box to tick). */
  below?: ReactNode;
  onSubmit: () => void;
  children: ReactNode;
}): ReactNode {
  const t = MESSAGES[lang];
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef(title);
  // Each new screen's question gets the focus, so a screen reader hears where it is (not the first:
  // the page opens calm). As it is drawn: a moment later it would take the focus from someone
  // already in a field, and what they type would go nowhere.
  useLayoutEffect(() => {
    if (shown.current === title) return;
    shown.current = title;
    heading.current?.focus();
  }, [title]);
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
        <SetupBar lang={lang} save={save} />
        <main
          className={photo === undefined ? "vp-wiz__main" : "vp-wiz__main vp-wiz__main--photo"}
          id="main"
        >
          <div className="vp-wiz__col">
            <Heading level={1} id="vp-title" ref={heading} tabIndex={-1} className="vp-wiz__title">
              {title}
            </Heading>
            {refusal === undefined ? null : (
              <Banner
                className="vp-notice"
                role="alert"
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
          {photo === undefined ? null : (
            <People lang={lang} photo={photo} className="vp-wiz__people" lazy />
          )}
        </main>
        <footer className="vp-wiz__foot">
          <Progress
            done={progress.filled}
            total={PART_COUNT}
            label={fill(t.wizProgress, { n: String(progress.n), total: String(progress.total) })}
            valueText={fill(t.wizProgress, {
              n: String(progress.n),
              total: String(progress.total),
            })}
          />
          <div className="vp-wiz__actions">
            {"href" in back ? (
              <Button
                className="vp-btn vp-back"
                label={t.back}
                variant="ghost"
                size="lg"
                href={back.href}
              />
            ) : (
              <Button
                className="vp-btn vp-back"
                label={t.back}
                variant="ghost"
                size="lg"
                isDisabled={back.isDisabled ?? false}
                onClick={back.onClick}
              />
            )}
            {primary}
          </div>
        </footer>
      </form>
      {below}
    </div>
  );
}

/** Next in lime: the one next step. */
export function NextButton({
  lang,
  busy = false,
  isDisabled = false,
}: {
  lang: Lang;
  busy?: boolean;
  isDisabled?: boolean;
}): ReactNode {
  return (
    <Button
      className="vp-btn"
      label={MESSAGES[lang].next}
      variant="primary"
      size="lg"
      type="submit"
      isLoading={busy}
      isDisabled={isDisabled}
    />
  );
}

/**
 * The success screen: the people of the vendor's own trade, the headline, one line, then the next
 * step in lime (when there is one) and the way back home, with the past-tense toast.
 */
export function DoneScreen({
  lang,
  group,
  title,
  body,
  toast,
  next,
}: {
  lang: Lang;
  group: Group | undefined;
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
        <People
          lang={lang}
          photo={groupPhoto(group)}
          label={t.tag_done}
          className="vp-done__people"
        />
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
