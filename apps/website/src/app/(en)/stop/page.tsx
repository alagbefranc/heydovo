import "../../legal.css";

import type { Metadata } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";

import { StopPage } from "../../../components/StopPage";
import { STOP } from "../../../content/pages";
import { twinsOf } from "../../../lib/paths";
import { pageMetadata } from "../../../lib/seo";
import { deviceOf } from "../../../lib/start-page";

export const metadata: Metadata = pageMetadata({
  lang: "en",
  ...STOP.en.meta,
  twins: twinsOf("stop"),
});

export default async function Stop(): Promise<ReactNode> {
  return <StopPage lang="en" device={deviceOf(await headers())} />;
}
