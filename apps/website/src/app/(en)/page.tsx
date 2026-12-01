import type { Metadata } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";

import { JsonLd } from "../../components/JsonLd";
import { LandingPage } from "../../components/landing/LandingPage";
import { en } from "../../content/en";
import { nonceFromCsp } from "../../lib/nonce";
import { landingMetadata } from "../../lib/seo";

export const metadata: Metadata = landingMetadata(en);

export default async function Home(): Promise<ReactNode> {
  const nonce = nonceFromCsp((await headers()).get("content-security-policy"));
  return (
    <>
      <LandingPage copy={en} />
      <JsonLd lang="en" nonce={nonce} />
    </>
  );
}
