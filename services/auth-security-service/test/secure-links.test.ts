import { SETTINGS_DEFAULTS } from "@heydovo/contracts";
import type { ServiceName } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { pinStateFromTable } from "../src/sources";
import { lifetimeMinutes } from "../src/secure-links";
import { block, LINK_BASE_URL, meta, NOW, sha256HexOf, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";
import { pinRow, SUMMARY_HASH } from "./pin-helpers";

/**
 * createSecureLink (docs/ALGORITHMS.md §8; D-021, D-081 C12, C13, D-082 3.11), through the handler
 * frame with the caller its entrypoint names.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;

async function deps(): Promise<TestDeps> {
  const d = await testDeps();
  d.pinStates = pinStateFromTable(d.pinStore);
  return d;
}

const key = () => `link:${uuidv7()}`;

function create(d: TestDeps, caller: ServiceName, input: Record<string, unknown>) {
  return createHandlers(d).createSecureLink(caller)({ idempotencyKey: key(), ...input }, meta());
}

function approve(userId: string, amountCents = 4250) {
  return {
    purpose: "pin_approve",
    userId,
    refType: "order",
    refId: uuidv7(),
    amountCents,
    summaryHash: SUMMARY_HASH,
  };
}

function withPin(d: TestDeps, overrides: Parameters<typeof pinRow>[2] = {}): string {
  const userId = uuidv7();
  d.pinStore.pins.set(userId, pinRow(userId, "482913", overrides));
  return userId;
}

describe("createSecureLink", () => {
  it("returns a 256-bit base64url token once, in the URL; only its SHA-256 is stored", async () => {
    const d = await deps();
    const userId = withPin(d);
    const out = await create(d, "order-booking-service", approve(userId));
    expect(out.url.startsWith(LINK_BASE_URL)).toBe(true);
    const token = out.url.slice(LINK_BASE_URL.length);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const link = d.store.links.find((row) => row.id === out.linkId);
    expect(link).toMatchObject({ userId, purpose: "pin_approve", amountCents: 4250 });
    expect(d.store.linkHashes.get(out.linkId)).toBe(await sha256HexOf(token));
    expect(d.pinStore.summaryHashes.get(out.linkId)).toBe(SUMMARY_HASH);
    expect(d.logs.join("\n")).not.toContain(token);
    // The link it made resolves.
    await expect(createHandlers(d).resolveLink({ token }, meta())).resolves.toMatchObject({
      linkId: out.linkId,
      purpose: "pin_approve",
    });
  });

  it("each purpose lives as §8 says, pay_link and privacy 30 minutes (D-087)", async () => {
    const ttl = SETTINGS_DEFAULTS.linkTtl;
    expect(lifetimeMinutes("pin_approve", ttl)).toBe(10);
    expect(lifetimeMinutes("setup", ttl)).toBe(30);
    expect(lifetimeMinutes("topup", ttl)).toBe(30);
    expect(lifetimeMinutes("unfreeze", ttl)).toBe(30);
    expect(lifetimeMinutes("not_me", ttl)).toBe(72 * 60);
    expect(lifetimeMinutes("track", ttl)).toBe(7 * 24 * 60);
    // D-087 item 4: 30 minutes each (no settings key holds them yet).
    expect(lifetimeMinutes("pay_link", ttl)).toBe(30);
    expect(lifetimeMinutes("privacy", ttl)).toBe(30);
    // D-091 item 2, D-156: the Vault page 15 minutes, a constant like the factor page's.
    expect(lifetimeMinutes("vault", ttl)).toBe(15);
    const d = await deps();
    const out = await create(d, "agent-orchestrator", { purpose: "not_me", userId: uuidv7() });
    expect(out.expiresAt).toBe(new Date(NOW + 72 * HOUR).toISOString());
    const pay = await create(d, "wallet-payments-service", {
      purpose: "pay_link",
      userId: uuidv7(),
      refType: "order",
      refId: uuidv7(),
    });
    expect(pay.expiresAt).toBe(new Date(NOW + 30 * MIN).toISOString());
    const privacy = await create(d, "agent-orchestrator", { purpose: "privacy", userId: uuidv7() });
    expect(privacy.expiresAt).toBe(new Date(NOW + 30 * MIN).toISOString());
  });

  it("each caller creates only its own purposes", async () => {
    const d = await deps();
    const userId = withPin(d);
    await expect(create(d, "wallet-payments-service", approve(userId))).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      create(d, "order-booking-service", { purpose: "topup", userId }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      create(d, "notification-service", { purpose: "unfreeze", userId }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(create(d, "user-service", { purpose: "setup", userId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(d.store.links).toHaveLength(0);
  });

  it("refuses a pin_approve link without its binding, and a ref without its id", async () => {
    const d = await deps();
    const userId = withPin(d);
    const { summaryHash: _, ...unbound } = approve(userId);
    await expect(create(d, "order-booking-service", unbound)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(
      create(d, "order-booking-service", { purpose: "track", userId, refType: "order" }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("refuses a link that names a linked client until that client's cap is counted (§24)", async () => {
    const d = await deps();
    const userId = withPin(d);
    const used: string[] = [];
    const store = d.pinStore;
    d.pinStore = new Proxy(store, {
      get(of, name) {
        used.push(String(name));
        return Reflect.get(of, name) as unknown;
      },
    });
    const input = { ...approve(userId), idempotencyKey: key() };
    await expect(
      create(d, "order-booking-service", { ...input, clientId: uuidv7() }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(used).toEqual([]);
    expect(d.store.links).toHaveLength(0);
    // The same order without the client is what it always was, under the same key.
    await expect(create(d, "order-booking-service", input)).resolves.toMatchObject({
      linkId: expect.any(String) as string,
    });
    expect(d.store.links).toHaveLength(1);
  });

  it("refuses a pin_approve link the wallet could not spend on, before it exists", async () => {
    const d = await deps();
    await expect(create(d, "order-booking-service", approve(uuidv7()))).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const locked = withPin(d, { failedAttempts: 5, lockedAt: new Date(NOW - HOUR) });
    await expect(create(d, "order-booking-service", approve(locked))).rejects.toMatchObject({
      code: "PIN_LOCKED",
    });
    const exposed = withPin(d, { resetRequiredAt: new Date(NOW - HOUR) });
    await expect(create(d, "order-booking-service", approve(exposed))).rejects.toMatchObject({
      code: "PIN_RESET_REQUIRED",
    });
    const frozen = withPin(d);
    d.store.blocks.push(block({ kind: "frozen", subjectId: frozen }));
    await expect(create(d, "order-booking-service", approve(frozen))).rejects.toMatchObject({
      code: "ACCOUNT_FROZEN",
    });
    const sim = withPin(d);
    d.store.blocks.push(
      block({ kind: "sim_change", subjectId: sim, until: new Date(NOW + 10 * HOUR) }),
    );
    await expect(create(d, "order-booking-service", approve(sim))).rejects.toMatchObject({
      code: "BLOCKED",
    });
    const capped = withPin(d);
    d.store.blocks.push(
      block({ kind: "post_reset_cap", subjectId: capped, until: new Date(NOW + 10 * HOUR) }),
    );
    await expect(create(d, "order-booking-service", approve(capped, 5001))).rejects.toMatchObject({
      code: "PIN_RESET_HOLD",
    });
    await expect(create(d, "order-booking-service", approve(capped, 5000))).resolves.toBeDefined();
    expect(d.store.links).toHaveLength(1);
  });

  it("refuses a vault link while the Vault cannot open: no PIN, locked, or a reset needed (D-156 item 6); read-only states still get one", async () => {
    const d = await deps();
    const vault = (userId: string) => ({ purpose: "vault", userId });
    await expect(create(d, "wallet-payments-service", vault(uuidv7()))).rejects.toMatchObject({ code: "NOT_FOUND" });
    const locked = withPin(d, { failedAttempts: 5, lockedAt: new Date(NOW - HOUR) });
    await expect(create(d, "wallet-payments-service", vault(locked))).rejects.toMatchObject({ code: "PIN_LOCKED" });
    const exposed = withPin(d, { resetRequiredAt: new Date(NOW - HOUR) });
    await expect(create(d, "wallet-payments-service", vault(exposed))).rejects.toMatchObject({ code: "PIN_RESET_REQUIRED" });
    expect(d.store.links).toHaveLength(0);
    // Read-only or closed by a block, the link is still sent: the page says why (a freeze and the
    // cap let the customer look; a SIM-change block and a long-inactive reset refuse at the PIN,
    // D-156 items 14 and 15).
    for (const kind of ["frozen", "sim_change", "inactive_reset", "post_reset_cap"] as const) {
      const userId = withPin(d);
      const noEnd = kind === "frozen" || kind === "inactive_reset";
      d.store.blocks.push(block({ kind, subjectId: userId, until: noEnd ? undefined : new Date(NOW + 10 * HOUR) }));
      const out = await create(d, "wallet-payments-service", vault(userId));
      expect(d.store.links.find((row) => row.id === out.linkId)).toMatchObject({ userId, purpose: "vault" });
    }
  }); // prettier-ignore

  it("while Frozen no new topup or Muse link; a track link is still made", async () => {
    const d = await deps();
    const userId = uuidv7();
    d.store.blocks.push(block({ kind: "frozen", subjectId: userId }));
    await expect(
      create(d, "wallet-payments-service", { purpose: "topup", userId }),
    ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
    await expect(
      create(d, "mcp-connector-service", { purpose: "muse_link", userId }),
    ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
    await expect(
      create(d, "order-booking-service", {
        purpose: "track",
        userId,
        refType: "order",
        refId: uuidv7(),
      }),
    ).resolves.toBeDefined();
  });

  it("a retry with the same key gives the same link a new token; anything else under it is refused", async () => {
    const d = await deps();
    const userId = withPin(d);
    const input = { ...approve(userId), idempotencyKey: key() };
    const h = createHandlers(d).createSecureLink("order-booking-service");
    const first = await h(input, meta());
    const second = await h(input, meta());
    expect(second.linkId).toBe(first.linkId);
    expect(second.url).not.toBe(first.url);
    expect(second.expiresAt).toBe(first.expiresAt);
    expect(d.store.links).toHaveLength(1);
    // The first URL no longer resolves.
    await expect(
      createHandlers(d).resolveLink({ token: first.url.slice(LINK_BASE_URL.length) }, meta()),
    ).rejects.toMatchObject({ code: "LINK_INVALID" });
    await expect(h({ ...input, amountCents: 999 }, meta())).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    const link = d.store.links[0];
    if (link !== undefined) link.usedAt = new Date(NOW);
    await expect(h(input, meta())).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("caps links asked for on unverified words: 5 per hour per purpose; system alerts not counted", async () => {
    const d = await deps();
    const userId = uuidv7();
    for (let i = 0; i < 5; i += 1) {
      await create(d, "agent-orchestrator", { purpose: "clients", userId });
    }
    await expect(
      create(d, "agent-orchestrator", { purpose: "clients", userId }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    // Another purpose has its own 5; the system's own alert links are never counted.
    await expect(
      create(d, "agent-orchestrator", { purpose: "not_me", userId }),
    ).resolves.toBeDefined();
    for (let i = 0; i < 8; i += 1) {
      await create(d, "notification-service", { purpose: "not_me", userId });
    }
    d.clock.advance(HOUR + 1);
    await expect(
      create(d, "agent-orchestrator", { purpose: "clients", userId }),
    ).resolves.toBeDefined();
  });

  it("caps the wallet's vault links like every link texted on unverified words: 5 per hour (D-081 C13)", async () => {
    const d = await deps();
    const userId = withPin(d);
    for (let i = 0; i < 5; i += 1) {
      await create(d, "wallet-payments-service", { purpose: "vault", userId });
    }
    await expect(
      create(d, "wallet-payments-service", { purpose: "vault", userId }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(d.store.links).toHaveLength(5);
    d.clock.advance(HOUR + 1);
    await expect(
      create(d, "wallet-payments-service", { purpose: "vault", userId }),
    ).resolves.toBeDefined();
  });

  it("a recovery link is neither voided nor duplicated while live; 10 a day in total", async () => {
    const d = await deps();
    const userId = uuidv7();
    const first = await create(d, "agent-orchestrator", { purpose: "unfreeze", userId });
    await expect(
      create(d, "agent-orchestrator", { purpose: "unfreeze", userId }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(d.store.links.find((row) => row.id === first.linkId)?.usedAt).toBeUndefined();
    // Ten recovery links in a day (each once the one before has expired), then support.
    let made = 1;
    while (made < 10) {
      d.clock.advance(31 * MIN);
      await create(d, "agent-orchestrator", {
        // pin_reset shares the recovery total (D-082 3.11, D-128 item 2).
        purpose: (["unfreeze", "setup", "pin_reset"] as const)[made % 3],
        userId,
      });
      made += 1;
    }
    d.clock.advance(31 * MIN);
    await expect(
      create(d, "agent-orchestrator", { purpose: "setup", userId }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("a resent not_me voids the earlier resent one, never the system's own alert link", async () => {
    const d = await deps();
    const userId = uuidv7();
    const alert = await create(d, "notification-service", { purpose: "not_me", userId });
    const resent = await create(d, "agent-orchestrator", { purpose: "not_me", userId });
    const again = await create(d, "agent-orchestrator", { purpose: "not_me", userId });
    const used = (id: string) => d.store.links.find((row) => row.id === id)?.usedAt;
    expect(used(alert.linkId)).toBeUndefined();
    expect(used(resent.linkId)).toBeDefined();
    expect(d.pinStore.linkMeta.get(resent.linkId)?.voidedAt).toBeDefined();
    expect(used(again.linkId)).toBeUndefined();
  });

  it("fails closed without the base URL", async () => {
    const d = await deps();
    await expect(
      createHandlers({ ...d, linkBaseUrl: undefined }).createSecureLink("agent-orchestrator")(
        { purpose: "setup", userId: uuidv7(), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(d.store.links).toHaveLength(0);
  });
});
