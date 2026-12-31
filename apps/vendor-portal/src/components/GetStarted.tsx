import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Icon } from "@astryxdesign/core/Icon";
import { Step, Stepper } from "@astryxdesign/core/Stepper";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Heading, Text } from "@astryxdesign/core/Text";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { sentText } from "../lib/home";
import { type Lang, MESSAGES, type Messages, SUPPORT_EMAIL, fill } from "../lib/i18n";
import { type ObjectName, groupPhoto } from "../lib/photos";
import {
  type Group,
  type Portal,
  type SetupSource,
  type SetupStep,
  type StepId,
  currentStep,
  portalOf,
  setupSteps,
} from "../lib/setup";
import { People, StudioObject } from "./PhotoSlot";
import { Progress } from "./Progress";

/**
 * Home before opening (D-208, Understory's checklist and Mercury's review timeline): "Welcome",
 * the steps left as one numbered list beside the trade's people, then where the review stands. The
 * first open step is the one next step: its line and the lime button. Until the application exists
 * only step 1 has a button; the others say "After your business details" (D-206). Every word on a
 * step comes from the niche's table (src/lib/setup.ts portalOf).
 */
export function GetStarted({
  lang,
  source,
  group,
  saved,
  stored = new Set(),
}: {
  lang: Lang;
  source: SetupSource;
  group: Group | undefined;
  /** Steps kept on this device until their routes open (D-189). */
  saved: ReadonlySet<StepId>;
  /** Steps the store has (step 2 from getSetup, D-191; step 4 from getPayoutSetup, D-256). */
  stored?: ReadonlySet<StepId>;
}): ReactNode {
  const t = MESSAGES[lang];
  const portal = portalOf(group);
  const steps = setupSteps(source, group, saved, stored);
  const total = steps.length;
  const done = steps.filter((s) => s.done).length;
  const photo = groupPhoto(group);

  return (
    <>
      <Heading level={1} id="vp-title" className="vp-title vp-page__title">
        {source.kind === "vendor"
          ? fill(t.homeWelcomeName, { name: source.store.name })
          : t.homeWelcome}
      </Heading>
      <Card className="vp-card vp-gs" role="region" aria-labelledby="vp-gs-title">
        <div className="vp-gs__main">
          <Heading level={2} id="vp-gs-title" className="vp-card__title">
            {t[`stepsLeft_${String(total - done)}` as keyof Messages]}
          </Heading>
          <div className="vp-gs__progress">
            <Progress done={done} total={total} label={t.step_progress} />
            <Text as="p" className="vp-gs__count">
              {fill(t.progressDone, { done: String(done), total: String(total) })}
            </Text>
          </div>
          <Stepper
            className="vp-steps"
            orientation="vertical"
            activeStep={currentStep(steps)}
            label={t.step_progress}
          >
            {steps.map((step, i) => (
              <SetupStepRow key={step.id} lang={lang} step={step} index={i} portal={portal} />
            ))}
          </Stepper>
        </div>
        <People
          lang={lang}
          photo={photo}
          className="vp-gs__people"
          {...(done > 0 ? { label: t.tag_almost } : {})}
        />
      </Card>
      <Review lang={lang} source={source} />
      {portal.bookingsSoon ? <BookingsSoon lang={lang} /> : null}
    </>
  );
}

/**
 * One step on Astryx's Stepper: a done one is checked wherever it stands (step 4 can be done before
 * step 2), and Astryx says "completed" and which one is current to a screen reader. A step that turns
 * out done while the page shows (step 4, once Stripe has answered) keeps its line and the room its
 * button had, so that nothing moves.
 */
function SetupStepRow({
  lang,
  step,
  index,
  portal,
}: {
  lang: Lang;
  step: SetupStep;
  index: number;
  portal: Portal;
}): ReactNode {
  const t = MESSAGES[lang];
  const copy = portal.copy[step.id];
  const [toDo, setToDo] = useState<SetupStep | undefined>(undefined);
  if (!step.done && toDo !== step) setToDo(step);
  const row = useRef<HTMLLIElement>(null);
  // The button goes out of sight: someone who stood on it goes on from the step itself.
  useLayoutEffect(() => {
    if (step.done && row.current?.contains(document.activeElement)) row.current.focus();
  }, [step.done]);
  /** The row's shape: the step as it was still to do; undefined when it came done. */
  const shape = step.done ? toDo : step;
  const main = shape?.next === true && shape.href !== undefined;
  // The next step says what it is; the rest say only what keeps them waiting.
  const note = shape?.next
    ? t[copy.body]
    : shape?.locked
      ? t.lockedCard
      : shape?.saved
        ? t.savedCard
        : undefined;
  const go =
    shape?.href === undefined ? null : (
      <Button
        className={main ? "vp-btn vp-step__go" : "vp-btn vp-btn--secondary vp-btn--small"}
        label={shape.saved ? t.cta_edit : t[copy.cta]}
        variant={main ? "primary" : "secondary"}
        size="lg"
        href={`/${lang}${shape.href}`}
      />
    );
  return (
    <Step
      ref={row}
      tabIndex={-1}
      className={`vp-step${step.done ? " is-done" : ""}${shape?.next ? " is-next" : ""}`}
      step={index}
      label={t[copy.title]}
      {...(step.done ? { status: "success" as const } : {})}
      {...(note === undefined ? {} : { description: note })}
      indicator={
        <span className="vp-step__num">
          {step.done ? <Icon icon="check" size="sm" aria-hidden /> : index + 1}
        </span>
      }
      endContent={main ? null : go}
    >
      {main ? go : null}
    </Step>
  );
}

/** Where the review stands: Sent, In review, Approved; or that the business was not approved. */
function Review({ lang, source }: { lang: Lang; source: SetupSource }): ReactNode {
  const t = MESSAGES[lang];
  const wide = useMediaQuery("(min-width: 768px)");
  const status =
    source.kind === "none"
      ? undefined
      : source.kind === "vendor"
        ? source.store.status
        : source.status;
  const sentAt =
    source.kind === "none"
      ? undefined
      : source.kind === "vendor"
        ? source.store.since
        : source.submittedAt;
  if (status === "rejected") {
    return (
      <Card className="vp-card" role="region" aria-labelledby="vp-review-title">
        <Heading level={2} id="vp-review-title" className="vp-card__title">
          {t.reviewTitle_rejected}
        </Heading>
        <Text as="p" color="secondary" className="vp-card__body">
          {fill(t.rejectedBody, { email: SUPPORT_EMAIL })}
        </Text>
      </Card>
    );
  }
  const sent = status !== undefined;
  const stages = [
    {
      name: t.time_sent,
      note: sent ? (sentAt === undefined ? undefined : sentText(sentAt, lang)) : t.time_sent_none,
    },
    { name: t.time_review, note: t.time_review_body },
    { name: t.time_approved, note: t.time_approved_body },
  ];
  return (
    <Card className="vp-card" role="region" aria-labelledby="vp-review-title">
      <Heading level={2} id="vp-review-title" className="vp-card__title">
        {sent ? t.reviewTitle : t.reviewTitle_none}
      </Heading>
      <Stepper
        className="vp-stages"
        orientation={wide ? "horizontal" : "vertical"}
        indicatorPosition="on-track"
        // Before anything is sent, no stage is the current one.
        activeStep={sent ? 1 : -1}
        aria-labelledby="vp-review-title"
      >
        {stages.map(({ name, note }, i) => (
          <Step
            key={name}
            className="vp-stage"
            step={i}
            label={name}
            {...(note === undefined ? {} : { description: note })}
            indicator={<span className="vp-stage__dot" />}
          />
        ))}
      </Stepper>
    </Card>
  );
}

/** Service and appointment vendors while bookings are off (D-177): the calendar and one quiet line. */
export function BookingsSoon({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  return <SoonNote object="calendar" title={t.bookingsSoonTitle} body={t.bookingsSoonBody} />;
}

/** "Opens soon" (bookings, payouts): an info Banner with its object, a note. */
export function SoonNote({
  object,
  title,
  body,
}: {
  object: ObjectName;
  title: string;
  body: string;
}): ReactNode {
  return (
    <Banner
      className="vp-soon"
      role="note"
      status="info"
      icon={<StudioObject name={object} />}
      title={title}
      description={body}
    />
  );
}
