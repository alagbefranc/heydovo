import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { harness, key, meta, USER, withCard } from "./helpers";

/**
 * D-156 item 5: the Vault's methods are in packages/contracts, and this service answers each with
 * UNAVAILABLE until its own PR puts src/vault.ts behind them (the handoff's Task 1, step 3). None
 * shows or changes a card, or mints a link, in the meantime.
 */
describe("the Vault's contract methods, not built yet (D-156 item 5)", () => {
  const pass = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";

  it("each refuses UNAVAILABLE, even for a customer with a saved card", async () => {
    const t = harness();
    withCard(t);
    const cardId = uuidv7();
    const calls = [
      () => t.h.createVaultLink({ userId: USER, idempotencyKey: key() }, meta()),
      () => t.h.getVault({ userId: USER, vaultPass: pass }, meta()),
      () => t.h.startCardSetup({ userId: USER, vaultPass: pass }, meta()),
      () =>
        t.h.setDefaultCard(
          { userId: USER, cardId, vaultPass: pass, idempotencyKey: key() },
          meta(),
        ),
      () =>
        t.h.removeCard({ userId: USER, cardId, vaultPass: pass, idempotencyKey: key() }, meta()),
      () => t.h.listCards({ userId: USER }, meta()),
      () => t.h.getDefaultCard({ userId: USER }, meta()),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });
});
