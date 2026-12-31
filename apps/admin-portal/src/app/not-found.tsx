import { Button } from "@astryxdesign/core/Button";
import type { ReactNode } from "react";

import { AuthLayout } from "../components/AuthLayout";
import { Notice } from "../components/Notice";
import { WORDS } from "../lib/words";

/** Ours, since Next.js's own page carries inline styles, which the CSP blocks. */
export default function NotFound(): ReactNode {
  return (
    <AuthLayout>
      <Notice
        object="sign"
        title={WORDS.missingTitle}
        body={WORDS.missingBody}
        actions={
          <Button
            className="ap-btn ap-btn--secondary"
            variant="secondary"
            size="lg"
            label={WORDS.toHome}
            href="/"
          />
        }
      />
    </AuthLayout>
  );
}
