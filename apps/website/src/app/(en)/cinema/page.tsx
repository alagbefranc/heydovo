import type { ReactNode } from "react";
import { LandingPage } from "../../../components/landing/LandingPage";
import { Film } from "../../../components/cinema/Film";
import { en } from "../../../content/en";

export const metadata = {
  title: en.meta.title,
  icons: { icon: "/cinema/icon.svg" },
  robots: { index: false, follow: false },
};

export default function Cinema(): ReactNode {
  return <LandingPage copy={en} intro={<Film lang="en" />} />;
}
