import type { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, catalogue-quotes-service), checked at start-up (rule 8).
 * shortcut: AI_GATEWAY_URL, CF_AIG_TOKEN and OPENAI_API_KEY (docs/ENV.md) are not read yet: the
 * embedding model and where its key is kept are open ([CONFIRM model dims]; docs/OPEN_ITEMS.md),
 * so this Worker has no embedder and search is full text only until they are decided.
 */
export const Config = BaseEnv;

export type Config = z.output<typeof Config>;
