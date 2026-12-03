// Test keys only, never real. The Ed25519 seed is the byte 0x5a 32 times; the public key below is
// its pair, so tests can sign webhooks the Worker under test accepts.
export const FAKE_SIGNING_SEED_HEX = "5a".repeat(32);
export const FAKE_TELNYX_PUBLIC_KEY = "DXVQdU4IAKXSN+71gmA1dmubPloVhoqUCrKJlYeI47A=";
export const FAKE_OPT_OUT_HASH_KEY = "fake-opt-out-hash-key-for-tests-only-000";
