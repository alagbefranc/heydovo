import type { ReactNode } from "react";

import { LicenceWizard } from "../../../../components/LicenceWizard";
import type { Lang } from "../../../../lib/i18n";

/** Get started, Your licence (D-182 item 3, D-194, D-195): the documents, sent to vendor-service. */
export default async function LicenceStep({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return <LicenceWizard lang={lang} />;
}
