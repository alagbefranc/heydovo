import type { ReactNode } from "react";

import { SetupStart } from "../../../components/SetupStart";
import type { Lang } from "../../../lib/i18n";

/** Get started's opening page (D-207): the three parts, then step 1. */
export default async function SetupPage({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return <SetupStart lang={lang} />;
}
