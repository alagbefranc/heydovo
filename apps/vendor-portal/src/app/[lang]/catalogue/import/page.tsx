import "../../../orders.css";
import "../../../catalogue.css";
import "../../../import.css";

import type { ReactNode } from "react";

import { ImportPage } from "../../../../components/ImportPage";
import type { Lang } from "../../../../lib/i18n";

/** "Add many at once": the store's own list, from its till or spreadsheet, onto Products or Menu. */
export default async function Import({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return <ImportPage lang={lang} />;
}
