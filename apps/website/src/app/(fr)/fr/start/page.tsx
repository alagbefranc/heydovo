import "../../../start.css";

import type { Metadata } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";

import { StartPage } from "../../../../components/start/StartPage";
import { startMetadata, startView } from "../../../../lib/start-page";
import type { QueryValue } from "../../../../lib/start-links";

export const metadata: Metadata = startMetadata("fr");

/** `/fr/start?src=…&ch=…`: le lien d’entrée adapté à l’appareil (apps/website/CLAUDE.md "Routes"). */
export default async function Commencer({
  searchParams,
}: {
  searchParams: Promise<Record<string, QueryValue>>;
}): Promise<ReactNode> {
  const view = startView("fr", await searchParams, await headers());
  return <StartPage lang="fr" {...view} />;
}
