import type { ReactNode } from "react";

import { BusinessWizard } from "../../../../components/BusinessWizard";
import type { Lang } from "../../../../lib/i18n";

/** Get started, step 1: your business (D-180), sent as vendor-service `apply` (D-023). */
export default async function BusinessStep({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return <BusinessWizard lang={lang} />;
}
