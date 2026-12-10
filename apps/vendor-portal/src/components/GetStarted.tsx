import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Icon } from "@astryxdesign/core/Icon";
import { Heading, Text } from "@astryxdesign/core/Text";
import type { ReactNode } from "react";

import { type Lang, MESSAGES, SUPPORT_EMAIL, fill } from "../lib/i18n";
import { type Group, type SetupSource, type StepId, portalOf, setupSteps } from "../lib/setup";
import { Progress } from "./Progress";
import { type ObjectName, cardPhoto } from "../lib/photos";
import { PhotoSlot, StudioObject } from "./PhotoSlot";

/**
 * Home before approval (D-180, GlossGenius 9925 step 20): "Welcome", then the grey Get started
 * panel (the sentence, the segmented bar with "N of 4 done", one white card per step with its photo
 * on top (16:10, a soft slot until the photo exists), its title, one line, and "All set" or a quiet "Coming soon"), then the application
 * status card in the slot of their trial card. The first open card is the one next step: "Next
 * step" and a 48 px lime pill naming it (its wizard's link, or "Coming soon" while it is not
 * built). Until the application exists only step 1 has a button; the others say "After your
 * business details" (D-206). Every word on the cards comes from the niche's table (src/lib/setup.ts portalOf).
 */
export function GetStarted({
  lang,
  source,
  group,
  storeName,
  saved,
  stored = new Set(),
}: {
  lang: Lang;
  source: SetupSource;
  group: Group | undefined;
  storeName: string | undefined;
  /** Steps kept on this device until their routes open (D-189). */
  saved: ReadonlySet<StepId>;
  /** Steps the store has (step 2 from getSetup, D-191). */
  stored?: ReadonlySet<StepId>;
}): ReactNode {
  const t = MESSAGES[lang];
  const portal = portalOf(group);
  const steps = setupSteps(source, group, saved, stored);
  const total = steps.length;
  const done = steps.filter((s) => s.done).length;
  const left = total - done;
  const lede =
    left === 0
      ? t.getStartedLedeNone
      : left === 1
        ? t.getStartedLedeOne
        : fill(t.getStartedLede, { n: String(left) });

  return (
    <>
      <Heading level={1} id="vp-title" className="vp-title vp-welcome-title">
        {storeName === undefined ? t.homeWelcome : fill(t.homeWelcomeName, { name: storeName })}
      </Heading>
      {portal.bookingsSoon ? <BookingsSoon lang={lang} /> : null}
      <section className="vp-gs" aria-labelledby="vp-gs-title">
        <div className="vp-gs__head">
          <div className="vp-gs__intro">
            <Heading level={2} id="vp-gs-title" className="vp-gs__title">
              {t.getStartedTitle}
            </Heading>
            <Text as="p" className="vp-gs__lede">
              {lede}
            </Text>
          </div>
          <div className="vp-gs__progress">
            <Progress done={done} total={total} label={t.getStartedTitle} />
            <Text as="p" size="sm" className="vp-gs__count">
              {fill(t.progressDone, { done: String(done), total: String(total) })}
            </Text>
          </div>
        </div>
        <ol className="vp-gs__cards">
          {steps.map((step) => {
            const copy = portal.copy[step.id];
            const photo = cardPhoto(portal.niche, step.id);
            return (
              <li key={step.id}>
                <Card
                  className={
                    step.done ? "vp-step is-done" : step.next ? "vp-step is-next" : "vp-step"
                  }
                >
                  <PhotoSlot
                    src={photo.src}
                    alt={t[photo.alt]}
                    className="vp-step__photo"
                    width={640}
                    height={400}
                  />
                  <div className="vp-step__text">
                    {step.next ? (
                      <Badge className="vp-badge vp-badge--next" label={t.nextStep} />
                    ) : null}
                    <Heading level={3} className="vp-step__title">
                      {t[copy.title]}
                    </Heading>
                    <Text as="p" color="secondary" className="vp-step__body">
                      {t[copy.body]}
                    </Text>
                    <div className="vp-step__action">
                      {step.done ? (
                        <Badge
                          className="vp-badge"
                          variant="success"
                          icon={<Icon icon="check" size="sm" aria-hidden />}
                          label={t.allSet}
                        />
                      ) : step.locked ? (
                        // No application yet (D-206): nothing here can be saved, so no way in.
                        <Text as="p" color="secondary" className="vp-step__locked">
                          {t.lockedCard}
                        </Text>
                      ) : step.saved && step.href !== undefined ? (
                        <>
                          <Badge className="vp-badge" label={t.savedCard} />
                          <Button
                            className="vp-btn vp-btn--secondary"
                            label={t.cta_edit}
                            variant="secondary"
                            size="lg"
                            href={`/${lang}${step.href}`}
                          />
                        </>
                      ) : step.next && step.href !== undefined ? (
                        <Button
                          className="vp-btn"
                          label={t[copy.cta]}
                          variant="primary"
                          size="lg"
                          href={`/${lang}${step.href}`}
                        />
                      ) : step.next ? (
                        <Badge className="vp-badge" label={t.soon} />
                      ) : step.href !== undefined ? (
                        <Button
                          className="vp-btn vp-btn--secondary"
                          label={t[copy.cta]}
                          variant="secondary"
                          size="lg"
                          href={`/${lang}${step.href}`}
                        />
                      ) : (
                        <Badge className="vp-badge" label={t.soon} />
                      )}
                    </div>
                  </div>
                </Card>
              </li>
            );
          })}
        </ol>
      </section>
      <ApplicationCard lang={lang} source={source} />
    </>
  );
}

/** Service and appointment vendors while bookings are off (D-177): the calendar and one quiet line. */
export function BookingsSoon({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  return <SoonNote object="calendar" title={t.bookingsSoonTitle} body={t.bookingsSoonBody} />;
}

/** "Opens soon" (bookings, payouts): an info Banner with its flat object, a note. */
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

function ApplicationCard({ lang, source }: { lang: Lang; source: SetupSource }): ReactNode {
  const t = MESSAGES[lang];
  const status =
    source.kind === "none"
      ? undefined
      : source.kind === "vendor"
        ? source.store.status
        : source.status;
  const [head, body] =
    status === undefined
      ? [t.app_none, t.app_none_body]
      : status === "rejected"
        ? [t.app_rejected, fill(t.rejectedBody, { email: SUPPORT_EMAIL })]
        : [t.app_review, t.reviewBody];
  return (
    <Card className="vp-app" role="status">
      <Text as="p" color="secondary" weight="medium" className="vp-app__label">
        {t.appTitle}
      </Text>
      <Text as="p" className="vp-app__state">
        {head}
      </Text>
      <Text as="p" color="secondary" className="vp-app__body">
        {body}
      </Text>
    </Card>
  );
}
