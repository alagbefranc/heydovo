import "../../orders.css";
import "../../catalogue.css";

import type { ReactNode } from "react";

import { CataloguePage } from "../../../components/CataloguePage";
import type { Lang } from "../../../lib/i18n";

/** Products, Menu or Services (D-210): what the store sells, and the sheet that adds and edits. */
export default async function Items({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return <CataloguePage lang={lang} />;
}
