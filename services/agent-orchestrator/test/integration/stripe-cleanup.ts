/**
 * The test payments a run makes in Stripe's test mode, cancelled when it ends (docs/PENDING.md:
 * each run left unconfirmed PaymentIntents in the owner's Stripe test account). With
 * PAY_LINK_MODE=embedded the real wallet makes an unconfirmed PaymentIntent for every pay link
 * (summary-changed.test.ts, shopping.test.ts's fast path), and nothing pays or cancels them.
 * - `recordingIntents` wraps the Stripe gate the wallet Worker's outbound fetch goes through
 *   (order-booking's test/bindings/stripe-gate.ts: the test key only, the owner's test account,
 *   every answer `livemode: false`) and records the id of each PaymentIntent a create made.
 * - `cancelIntents` cancels those ids only, through the same gate (so in test mode only, never
 *   with a live key), each while it still waits for a card or a capture; one already cancelled,
 *   paid or processing is left as it is.
 * Runtime-agnostic (Request, Response): vitest.integration.config.ts and global-setup.ts wire them
 * on the Node side; test/stripe-cleanup.test.ts checks them.
 */

export type StripeOutbound = (request: Request) => Promise<Response>;

/**
 * A PaymentIntent id as Stripe writes it and the wallet stores it (its `StripeId`, migration
 * 0035): nothing else is ever put in a path.
 */
const INTENT_ID = /^pi_[A-Za-z0-9_]{1,250}$/;

/** The states in which Stripe cancels a PaymentIntent: nothing paid, at most authorised. */
const WAITING = new Set([
  "requires_payment_method",
  "requires_confirmation",
  "requires_action",
  "requires_capture",
]);

/** `stripe`, calling `record` with the id of each PaymentIntent a create made (test mode only). */
export function recordingIntents(
  stripe: StripeOutbound,
  record: (id: string) => void,
): StripeOutbound {
  return async (request) => {
    // Read before the gate takes the request's body.
    const create =
      request.method === "POST" && new URL(request.url).pathname === "/v1/payment_intents";
    const response = await stripe(request);
    if (!create || !response.ok) return response;
    const body = (await response
      .clone()
      .json()
      .catch(() => undefined)) as { id?: unknown; livemode?: unknown } | undefined;
    if (typeof body?.id === "string" && INTENT_ID.test(body.id) && body.livemode === false) {
      record(body.id);
    }
    return response;
  };
}

/**
 * The wiring check (review L1): the PaymentIntents the wallet's own database names (`made`, its
 * link rows) that the gate never recorded. In a run with a Stripe test key, any one means the
 * recorder is no longer on the wallet's outbound (an edit unwrapped it), so global-setup.ts fails
 * the run. Read from the database rather than from which test files ran, so a run of a subset of
 * the files, which made no link, is not an alarm.
 */
export function unrecorded(made: Iterable<string>, recorded: Iterable<string>): string[] {
  const seen = new Set(recorded);
  return [...new Set(made)].filter((id) => !seen.has(id));
}

export interface Cancelled {
  /** The distinct PaymentIntents this run made. */
  made: number;
  cancelled: number;
  /** Already cancelled, paid or processing: left as they are. */
  left: number;
  failed: number;
}

/** Cancels each distinct PaymentIntent of `ids` still waiting; a failure is counted, never thrown. */
export async function cancelIntents(
  ids: Iterable<string>,
  stripe: StripeOutbound,
): Promise<Cancelled> {
  const distinct = [...new Set(ids)];
  const out: Cancelled = { made: distinct.length, cancelled: 0, left: 0, failed: 0 };
  for (const id of distinct) {
    if (!INTENT_ID.test(id)) {
      out.failed += 1;
      continue;
    }
    const url = `https://api.stripe.com/v1/payment_intents/${id}`;
    try {
      const read = await stripe(new Request(url));
      const status = read.ok ? (await read.json<{ status?: unknown } | null>())?.status : undefined;
      if (typeof status !== "string") {
        out.failed += 1;
      } else if (!WAITING.has(status)) {
        out.left += 1;
      } else {
        const cancel = await stripe(
          new Request(`${url}/cancel`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: "cancellation_reason=abandoned",
          }),
        );
        if (cancel.ok) out.cancelled += 1;
        else out.failed += 1;
      }
    } catch {
      out.failed += 1;
    }
  }
  return out;
}
