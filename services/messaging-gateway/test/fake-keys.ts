// Test keys only, never real. The Ed25519 seed is the byte 0x5a 32 times; the public key below is
// its pair, so tests can sign webhooks the Worker under test accepts.
export const FAKE_SIGNING_SEED_HEX = "5a".repeat(32);
export const FAKE_TELNYX_PUBLIC_KEY = "DXVQdU4IAKXSN+71gmA1dmubPloVhoqUCrKJlYeI47A=";
export const FAKE_OPT_OUT_HASH_KEY = "fake-opt-out-hash-key-for-tests-only-000";
// Patterned, never real: a fake Telnyx key, our fake number (555-01xx) and a made-up profile id.
export const FAKE_TELNYX_API_KEY = "KEYfakefakefakefakefakefakefake0000";
export const FAKE_OUR_NUMBER = "+12045550100";
export const FAKE_PROFILE_ID = "00000000-0000-4000-8000-0000000000aa";
