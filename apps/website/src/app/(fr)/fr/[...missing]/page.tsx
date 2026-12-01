import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { fr } from "../../../../content/fr";

// Next.js adds <meta name="robots" content="noindex"> to every 404 itself.
export const metadata: Metadata = { title: fr.notFound.title };

/** Any path under /fr with no page is a 404 inside the French root layout (`lang="fr-CA"`). */
export default function Introuvable(): never {
  notFound();
}
