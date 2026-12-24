"use client";

import { Button } from "@astryxdesign/core/Button";
import { Heading, Text } from "@astryxdesign/core/Text";
import type { ReactNode } from "react";

import { type Lang, MESSAGES } from "../lib/i18n";
import { type ObjectName, PEOPLE, objectSrc } from "../lib/photos";
import { PART_COUNT } from "../lib/steps";
import { People } from "./PhotoSlot";
import { SetupBar } from "./WizardFrame";

const PARTS: readonly { n: 1 | 2 | 3; object: ObjectName }[] = [
  { n: 1, object: "keys" },
  { n: 2, object: "crate" },
  { n: 3, object: "jar" },
];

/**
 * The setup's opening page (D-207, the structure of Airbnb's "become a host" overview): the whole
 * job in three numbered parts before the first question, then one lime button into it.
 */
export function SetupStart({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  return (
    <div className="vp-wiz">
      <div className="vp-wiz__card">
        <SetupBar lang={lang} />
        <main className="vp-wiz__main vp-start" id="main">
          <div className="vp-start__lead">
            <People lang={lang} photo={PEOPLE.grocer} className="vp-start__art" />
            <Heading level={1} id="vp-title" className="vp-start__title">
              {t.startTitle}
            </Heading>
          </div>
          <ol className="vp-start__parts">
            {PARTS.map(({ n, object }) => (
              <li key={n} className="vp-start__part">
                <span className="vp-start__n" aria-hidden="true">
                  {n}
                </span>
                <div>
                  <Heading level={2} className="vp-start__name">
                    {t[`part_${n}`]}
                  </Heading>
                  <Text as="p" color="secondary" className="vp-start__body">
                    {t[`part_${n}_body`]}
                  </Text>
                </div>
                <img
                  className="vp-start__object"
                  src={objectSrc(object)}
                  alt=""
                  width={112}
                  height={112}
                  decoding="async"
                  draggable={false}
                />
              </li>
            ))}
          </ol>
        </main>
        <footer className="vp-wiz__foot">
          <div
            className={`vp-progress vp-progress--of-${String(PART_COUNT)} vp-progress--waiting`}
            aria-hidden="true"
          />
          <div className="vp-wiz__actions vp-wiz__actions--end">
            <Button
              className="vp-btn"
              label={t.startButton}
              variant="primary"
              size="lg"
              href={`/${lang}/setup/business`}
            />
          </div>
        </footer>
      </div>
    </div>
  );
}
