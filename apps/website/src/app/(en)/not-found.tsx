import type { ReactNode } from "react";

import { NotFoundPage } from "../../components/NotFoundPage";
import { en } from "../../content/en";

export default function NotFound(): ReactNode {
  return <NotFoundPage copy={en} />;
}
