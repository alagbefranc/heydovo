import type { ReactNode } from "react";

import { PayoutsWizard } from "../../../../components/PayoutsWizard";
import type { Lang } from "../../../../lib/i18n";

/** Get started, step 4: getting paid (D-180, D-189); the Stripe hand-off opens later. */
export default async function PayoutsStep({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return <PayoutsWizard lang={lang} />;
}
