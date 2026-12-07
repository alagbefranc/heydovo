import type { ReactNode } from "react";

import { BothLanguages } from "../../components/BothLanguages";

/**
 * `/l/vault`: the Vault's address once its token is taken out before Stripe.js loads to add a card
 * (D-156, `hideTokenFromAddress` in src/lib/stripe.ts), as `/l/pay` for the pay page. A reload, a
 * tab the phone discarded during the bank's check, or Stripe's return if a card ever needed a
 * full-page redirect lands here with no token: the card may already be saving, so this says so
 * and points back to the texted link (it stays usable for its 15 minutes, D-156 item 10). Static:
 * no token, no call, nothing personal. A static segment, so it wins over `[token]`.
 */
export default function VaultReloadPage(): ReactNode {
  return <BothLanguages title="vaultReloadTitle" body="vaultReloadBody" art="wallet" />;
}
