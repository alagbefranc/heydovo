import "../../earnings.css";

import type { ReactNode } from "react";

import { EarningsPage } from "../../../components/EarningsPage";
import type { Lang } from "../../../lib/i18n";

/** Earnings: what the store sold, our fee, what it earned and the payouts sent. */
export default async function Earnings({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return <EarningsPage lang={lang} />;
}
