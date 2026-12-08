import type { ReactNode } from "react";

import { WhereWizard } from "../../../../components/WhereWizard";
import type { Lang } from "../../../../lib/i18n";

/** Get started, step 2: where and when (D-180, D-189), kept on this device until its route opens. */
export default async function WhereStep({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return <WhereWizard lang={lang} />;
}
