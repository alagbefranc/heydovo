import type { ReactNode } from "react";

import { BothLanguages } from "../../components/BothLanguages";

/**
 * `/l/pay`: the pay page's address once its token is taken out before Stripe.js loads (D-152
 * amendment, `hideTokenFromAddress` in src/lib/stripe.ts). A reload, or a phone that discarded the
 * tab during 3D Secure, lands here with no token, possibly with the card already held, so this says
 * so instead of the invalid link (D-152 owner amendment, 2026-12-05). Static: no token, no call,
 * nothing personal, nothing that starts a payment. A static segment, so it wins over `[token]`.
 */
export default function PayReloadPage(): ReactNode {
  return <BothLanguages title="payReloadTitle" body="payReloadBody" art="wallet" />;
}
