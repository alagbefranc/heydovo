import type { Metadata } from "next";
import type { ReactNode } from "react";

import { LandingPage } from "../../../components/landing/LandingPage";
import { fr } from "../../../content/fr";
import { landingMetadata } from "../../../lib/seo";

export const metadata: Metadata = landingMetadata(fr);

export default function Accueil(): ReactNode {
  return <LandingPage copy={fr} />;
}
