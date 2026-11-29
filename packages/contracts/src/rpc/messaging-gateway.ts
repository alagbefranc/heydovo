import { z } from "zod";

import { E164, IsoUtc } from "../common/primitives";
import { defineMethods } from "./define";

/**
 * messaging-gateway: the only service that talks to Telnyx. Its one RPC method wraps Telnyx Number
 * Lookup for auth-security, which blocks wallet approvals after a recent SIM change or port
 * (docs/ALGORITHMS.md §7, §18).
 */

/**
 * What the lookup found. `unavailable` covers every case where no answer could be had (Telnyx
 * cannot report it for this number or carrier, a timeout, an error): it never means "no change".
 */
export const NumberChangeStatus = z
  .enum(["recent_change", "no_recent_change", "unavailable"])
  .meta({ id: "NumberChangeStatus" });

/** A new SIM in the same number, or the number moved to another carrier. */
export const NumberChangeKind = z.enum(["sim", "port"]).meta({ id: "NumberChangeKind" });

export const messagingGatewayMethods = defineMethods("messaging-gateway", {
  lookupNumber: {
    kind: "read",
    callers: ["auth-security-service"],
    input: z.strictObject({ phoneE164: E164 }),
    output: z
      .object({
        status: NumberChangeStatus,
        /** Only with `recent_change`, and only when the provider says which. */
        kind: NumberChangeKind.optional(),
        /** Only with `recent_change`, and only when the provider gives the time. */
        changedAt: IsoUtc.optional(),
        checkedAt: IsoUtc,
      })
      .refine(
        (out) =>
          out.status === "recent_change" || (out.kind === undefined && out.changedAt === undefined),
        { message: "kind and changedAt go only with recent_change", path: ["status"] },
      ),
    errors: ["VALIDATION_FAILED"],
    shape: "mixed",
    note: "[CONFIRM] whether Telnyx Number Lookup can report a SIM change or port for Canadian numbers. The answer works either way: if it cannot, every lookup returns `unavailable`, and auth-security decides what `unavailable` means for a PIN reset (open question). A failed lookup is `unavailable`, never an error and never `no_recent_change`.",
  },
});
