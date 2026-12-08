import type { ReactNode } from "react";

import { CatalogueWizard } from "../../../../components/CatalogueWizard";
import type { Lang } from "../../../../lib/i18n";

/** Get started, step 3: products, a menu or services (D-180, D-189), kept on this device for now. */
export default async function CatalogueStep({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return <CatalogueWizard lang={lang} />;
}
