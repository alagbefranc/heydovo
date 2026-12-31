import type { ReactNode } from "react";
import { LandingPage } from "../../../../components/landing/LandingPage";
import { Film } from "../../../../components/cinema/Film";
import { fr } from "../../../../content/fr";

export const metadata = {
  title: fr.meta.title,
  icons: { icon: "/cinema/icon.svg" },
  robots: { index: false, follow: false },
};

export default function Cinema(): ReactNode {
  return <LandingPage copy={fr} intro={<Film lang="fr" />} />;
}
