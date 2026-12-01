import "../../../legal.css";

import type { Metadata } from "next";
import type { ReactNode } from "react";

import { LegalPage } from "../../../../components/legal/LegalPage";
import { legalDocument } from "../../../../content/legal";
import { legalMetadata } from "../../../../lib/seo";

const doc = legalDocument("privacy");

export const metadata: Metadata = legalMetadata(doc, "fr");

export default function PrivacyFr(): ReactNode {
  return <LegalPage doc={doc} lang="fr" />;
}
