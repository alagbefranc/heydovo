import type { ReactNode } from "react";

import { NotFoundPage } from "../../../components/NotFoundPage";
import { fr } from "../../../content/fr";

export default function Introuvable(): ReactNode {
  return <NotFoundPage copy={fr} />;
}
