import type { ReactNode } from "react";

import { PayoutsPage } from "../../../../components/PayoutsPage";
import type { Lang } from "../../../../lib/i18n";

/** The bank page (D-255): to Stripe and back. With its flag off the Worker sends it to Home. */
export default async function Payouts({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return <PayoutsPage lang={lang} />;
}
