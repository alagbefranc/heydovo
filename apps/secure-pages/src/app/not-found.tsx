import type { ReactNode } from "react";

import { BothLanguages } from "../components/BothLanguages";

/** An unknown page under /l (reached as /l/_not-found; other unknown paths are served the [token] page by the Worker today): the same words as a malformed link, in both languages. */
export default function NotFound(): ReactNode {
  return <BothLanguages title="invalidTitle" body="invalidBody" art="unplugged" />;
}
