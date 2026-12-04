/**
 * Which Uber keys the tests may use (D-127 item 1): only the Test app's. The keys are
 * TEST_UBER_DIRECT_CUSTOMER_ID / _CLIENT_ID / _CLIENT_SECRET; both ids must equal the Test app's,
 * TEST_UBER_DIRECT_EXPECTED_CUSTOMER_ID and TEST_UBER_DIRECT_EXPECTED_CLIENT_ID (in CI the
 * `test-providers` environment's variables; locally from the Test app's file). Checked before any
 * request. No keys: the Uber tests are skipped. Keys given only in part, or not the Test app's (or no expected id
 * to check them by): the run fails, so a misconfigured CI job never passes quietly. Never prints
 * either id.
 */
export function sandboxKeys(
  env: Record<string, string | undefined>,
): Record<string, string> | undefined {
  const customer = env["TEST_UBER_DIRECT_CUSTOMER_ID"];
  const client = env["TEST_UBER_DIRECT_CLIENT_ID"];
  const secret = env["TEST_UBER_DIRECT_CLIENT_SECRET"];
  const given = [customer, client, secret].filter(Boolean).length;
  if (given === 0) return undefined;
  if (!customer || !client || !secret) {
    throw new Error("Uber keys refused: TEST_UBER_DIRECT_* given only in part");
  }
  for (const [given, expected] of [
    [customer, "TEST_UBER_DIRECT_EXPECTED_CUSTOMER_ID"],
    [client, "TEST_UBER_DIRECT_EXPECTED_CLIENT_ID"],
  ] as const) {
    if (given !== env[expected]) {
      throw new Error(`Uber keys refused: not the Test app's (${expected} is unset or differs)`);
    }
  }
  return {
    UBER_DIRECT_CUSTOMER_ID: customer,
    UBER_DIRECT_CLIENT_ID: client,
    UBER_DIRECT_CLIENT_SECRET: secret,
  };
}

/** A token request (form body) names the Test app's client id, and no other. */
export function tokenClientIs(body: string | null, clientId: string): boolean {
  return body !== null && new URLSearchParams(body).getAll("client_id").join() === clientId;
}
