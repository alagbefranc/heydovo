import "../../../legal.css";

import type { Metadata } from "next";
import type { ReactNode } from "react";

import { SecurityPolicyPage } from "../../../../components/SecurityPolicyPage";
import { SECURITY } from "../../../../content/pages";
import { twinsOf } from "../../../../lib/paths";
import { pageMetadata } from "../../../../lib/seo";

export const metadata: Metadata = pageMetadata({
  lang: "fr",
  ...SECURITY.fr.meta,
  twins: twinsOf("security"),
});

export default function SecurityFr(): ReactNode {
  return <SecurityPolicyPage lang="fr" />;
}
