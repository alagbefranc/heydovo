import { Heading } from "@astryxdesign/core/Text";
import type { ReactNode } from "react";

import { Notice } from "../components/Notice";
import { StaffPortal } from "../components/StaffPortal";
import { WORDS } from "../lib/words";

/** Home: it lists what waits for the person once there is a page to do it on. Now there is none. */
export default function HomePage(): ReactNode {
  return (
    <StaffPortal>
      <Heading level={1} className="ap-title ap-page__title">
        {WORDS.home}
      </Heading>
      <section className="ap-card">
        <Notice object="checklist" title={WORDS.emptyTitle} body={WORDS.emptyBody} level={2} />
      </section>
    </StaffPortal>
  );
}
