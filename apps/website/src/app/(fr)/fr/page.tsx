import type { Metadata } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";

import { JsonLd } from "../../../components/JsonLd";
import { LandingPage } from "../../../components/landing/LandingPage";
import { fr } from "../../../content/fr";
import { nonceFromCsp } from "../../../lib/nonce";
import { landingMetadata } from "../../../lib/seo";

export const metadata: Metadata = landingMetadata(fr);

export default async function Accueil(): Promise<ReactNode> {
  const nonce = nonceFromCsp((await headers()).get("content-security-policy"));
  return (
    <>
      <LandingPage copy={fr} />
      <JsonLd lang="fr" nonce={nonce} />
    </>
  );
}
