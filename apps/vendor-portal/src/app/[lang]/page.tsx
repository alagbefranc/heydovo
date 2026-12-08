import type { ReactNode } from "react";

import { Landing } from "../../components/Landing";
import type { Lang } from "../../lib/i18n";

/** The landing page: the store's name and status (slice 1); the orders queue comes in slice 2. */
export default async function Home({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return <Landing lang={lang} />;
}
