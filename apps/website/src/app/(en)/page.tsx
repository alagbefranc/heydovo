import type { Metadata } from "next";
import type { ReactNode } from "react";

import { LandingPage } from "../../components/landing/LandingPage";
import { en } from "../../content/en";
import { landingMetadata } from "../../lib/seo";

export const metadata: Metadata = landingMetadata(en);

export default function Home(): ReactNode {
  return <LandingPage copy={en} />;
}
