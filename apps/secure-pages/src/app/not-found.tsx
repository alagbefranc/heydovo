import type { ReactNode } from "react";

import { BothLanguages } from "../components/BothLanguages";

/** Any other path under /l: the same words as a malformed link, in both languages. */
export default function NotFound(): ReactNode {
  return <BothLanguages title="invalidTitle" body="invalidBody" />;
}
