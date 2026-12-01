import "../../start.css";

import type { Metadata } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";

import { StartPage } from "../../../components/start/StartPage";
import { startMetadata, startView } from "../../../lib/start-page";
import type { QueryValue } from "../../../lib/start-links";

export const metadata: Metadata = startMetadata("en");

/** `/start?src=…&ch=…`: the device-aware entry link (apps/website/CLAUDE.md "Routes"). */
export default async function Start({
  searchParams,
}: {
  searchParams: Promise<Record<string, QueryValue>>;
}): Promise<ReactNode> {
  const view = startView("en", await searchParams, await headers());
  return <StartPage lang="en" {...view} />;
}
