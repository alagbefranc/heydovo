import "../../orders.css";

import type { ReactNode } from "react";

import { OrdersPage } from "../../../components/OrdersPage";
import type { Lang } from "../../../lib/i18n";

/** The Orders page (D-197): the store's live inbox, its detail and the vendor actions. */
export default async function Orders({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return <OrdersPage lang={lang} />;
}
