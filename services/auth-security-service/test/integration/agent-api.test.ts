import { AUTH_AGENT_ENTRYPOINT } from "@heydovo/contracts";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * AgentApi (D-128 item 2) as agent-orchestrator reaches it: a real service binding from this test
 * Worker to this service's real Worker (bundled by Wrangler), which connects to a real Postgres
 * with every migration as `svc_auth_app`, under RLS. Nothing is faked. INSPECT_DB (a superuser)
 * only reads rows and seeds what no AgentApi method can make (a freeze, a frozen staff phone).
 */

const setup: Integration = inject("integration");

type Rpc = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
interface ItEnv {
  AGENT_API: Rpc;
  INSPECT_DB: Hyperdrive;
}
const bindings = env as unknown as ItEnv;
const meta = () => ({ correlationId: uuidv7() });
const LINK_BASE = "https://links.example.test/l/";

/**
 * Awaited here, so a rejection is handled once. The stub answers any name with a callable (an
 * unknown one is refused by the remote side), so `fn` is never undefined; `fn.call` would itself
 * be an RPC name.
 */
async function call(method: string, input: unknown): Promise<unknown> {
  const fn = bindings.AGENT_API[method];
  if (fn === undefined) throw new Error(`no AgentApi.${method}`);
  return await fn(input, meta());
}

async function sql<T = Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const key = (prefix: string) => `${prefix}:${uuidv7()}`;
const link = (purpose: string, userId: string, extra: Record<string, unknown> = {}) =>
  call("createSecureLink", { purpose, userId, idempotencyKey: key("link"), ...extra });

/** A made-up Canadian number per test (555-01xx is reserved for fiction). */
let phoneSeq = 10;
const newPhone = () => `+1416555${String(100 + phoneSeq++).padStart(4, "0")}`;

describe.skipIf(setup.skip !== undefined)(
  `AgentApi over a real service binding, real Worker and database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("creates each of the agent's five links: the URL once, only the token's SHA-256 stored, issued by agent-orchestrator", async () => {
      for (const purpose of AUTH_AGENT_ENTRYPOINT.linkPurposes) {
        const userId = uuidv7();
        const out = (await link(purpose, userId)) as { linkId: string; url: string };
        expect(out.url.startsWith(LINK_BASE), purpose).toBe(true);
        const token = out.url.slice(LINK_BASE.length);
        expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        const rows = await sql<{ purpose: string; issued_by: string; token_hash: string }>(
          "select purpose, issued_by, token_hash from authsec.secure_links where user_id = $1",
          [userId],
        );
        expect(rows).toEqual([
          { purpose, issued_by: "agent-orchestrator", token_hash: await sha256Hex(token) },
        ]);
      }
    });

    it("refuses every other purpose, money and the Vault first, and makes no link", async () => {
      const userId = uuidv7();
      const others = [
        "pin_approve",
        "pay_link",
        "topup",
        "track",
        "muse_link",
        "privacy",
        "clients",
        "vendor_action",
        "passkey_register",
        "email_confirm",
        "factor_cancel",
        "factor_undo",
      ];
      for (const purpose of others) {
        await expect(link(purpose, userId), purpose).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      // A complete pin_approve binding changes nothing.
      await expect(
        link("pin_approve", userId, {
          refType: "order",
          refId: uuidv7(),
          amountCents: 4250,
          summaryHash: "a".repeat(64),
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(
        await sql("select 1 from authsec.secure_links where user_id = $1", [userId]),
      ).toHaveLength(0);
    });

    it("exposes nothing else: other entrypoints' methods are not on the agent's binding", async () => {
      for (const method of [
        "redeemApproval",
        "getSpendAllowance",
        "resolveLink",
        "setPin",
        "verifyPin",
        "freeze",
        "liftBlock",
        "createVendorActionLink",
        "checkSecretExposure",
      ]) {
        await expect(call(method, {}), method).rejects.toThrow(/does not implement/);
      }
    });

    it("pin_reset is a recovery link: never two live, and none while Frozen", async () => {
      const userId = uuidv7();
      await link("pin_reset", userId);
      await expect(link("pin_reset", userId)).rejects.toMatchObject({ code: "CONFLICT" });
      // The one live link stays as it was.
      const live = await sql<{ used_at: Date | null }>(
        "select used_at from authsec.secure_links where user_id = $1 and purpose = 'pin_reset'",
        [userId],
      );
      expect(live).toEqual([{ used_at: null }]);

      const frozen = uuidv7();
      await sql(
        "insert into authsec.blocks (id, subject_type, subject_id, kind, cause) values ($1, 'user', $2, 'frozen', 'not_me')",
        [uuidv7(), frozen],
      );
      await expect(link("pin_reset", frozen)).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
      await expect(link("setup", frozen)).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
      // not_me and unfreeze still work while Frozen: they are the way out.
      await expect(link("unfreeze", frozen)).resolves.toBeDefined();
      await expect(link("not_me", frozen)).resolves.toBeDefined();
    });

    it("a retry with the same key gives the same link a new URL; another purpose under it is refused", async () => {
      const userId = uuidv7();
      const idempotencyKey = key("link");
      const first = (await call("createSecureLink", {
        purpose: "unfreeze",
        userId,
        idempotencyKey,
      })) as { linkId: string; url: string };
      const again = (await call("createSecureLink", {
        purpose: "unfreeze",
        userId,
        idempotencyKey,
      })) as { linkId: string; url: string };
      expect(again.linkId).toBe(first.linkId);
      expect(again.url).not.toBe(first.url);
      await expect(
        call("createSecureLink", { purpose: "not_me", userId, idempotencyKey }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    });

    it("action records: a button token answers once, for its phone and action only; never stored in clear", async () => {
      const phoneE164 = newPhone();
      const refId = uuidv7();
      const { buttonToken } = (await call("issueActionCode", {
        phoneE164,
        staffId: uuidv7(),
        actions: ["accept", "decline"],
        refType: "order",
        refId,
        idempotencyKey: key("action"),
      })) as { buttonToken: string };
      const stored = await sql<{ button_token_hash: string; issued_by: string }>(
        "select button_token_hash, issued_by from authsec.action_records where phone_e164 = $1",
        [phoneE164],
      );
      expect(stored).toEqual([
        { button_token_hash: await sha256Hex(buttonToken), issued_by: "agent-orchestrator" },
      ]);

      const tap = (over: Record<string, unknown>) =>
        call("verifyActionCode", { phoneE164, action: "accept", buttonToken, ...over });
      await expect(tap({ phoneE164: newPhone() })).rejects.toMatchObject({
        code: "CODE_INCORRECT",
      });
      await expect(tap({ action: "ready" })).rejects.toMatchObject({ code: "CODE_INCORRECT" });
      await expect(tap({})).resolves.toEqual({ action: "accept", refType: "order", refId });
      await expect(tap({ action: "decline" })).rejects.toMatchObject({ code: "CODE_INCORRECT" });
    });

    it("a frozen staff phone takes no new button", async () => {
      const phoneE164 = newPhone();
      await sql(
        "insert into authsec.blocks (id, subject_type, subject_id, kind) values ($1, 'staff_phone', $2, 'staff_phone_frozen')",
        [uuidv7(), phoneE164],
      );
      await expect(
        call("issueActionCode", {
          phoneE164,
          staffId: uuidv7(),
          actions: ["accept"],
          idempotencyKey: key("action"),
        }),
      ).rejects.toMatchObject({ code: "BLOCKED" });
      await expect(call("getCommandPolicy", { phoneE164 })).resolves.toEqual({ frozen: true });
    });

    it("three plain declines start the step-up hour: the policy says so, earlier buttons die, taps are BLOCKED", async () => {
      const phoneE164 = newPhone();
      await expect(call("getCommandPolicy", { phoneE164 })).resolves.toEqual({ frozen: false });
      const { buttonToken } = (await call("issueActionCode", {
        phoneE164,
        staffId: uuidv7(),
        actions: ["accept"],
        idempotencyKey: key("action"),
      })) as { buttonToken: string };
      const signal = () =>
        call("recordCommandSignal", {
          phoneE164,
          kind: "plain_decline",
          idempotencyKey: key("signal"),
        });
      await expect(signal()).resolves.toEqual({ ok: true });
      await expect(signal()).resolves.toEqual({ ok: true });
      await expect(call("getCommandPolicy", { phoneE164 })).resolves.toEqual({ frozen: false });
      await signal();
      const policy = (await call("getCommandPolicy", { phoneE164 })) as { stepUpUntil?: string };
      const until = Date.parse(policy.stepUpUntil ?? "");
      expect(until - Date.now()).toBeGreaterThan(55 * 60_000);
      // The hour is set by the database's clock, which may run a little ahead of the Worker's.
      expect(until - Date.now()).toBeLessThanOrEqual(61 * 60_000);
      await expect(
        call("verifyActionCode", { phoneE164, action: "accept", buttonToken }),
      ).rejects.toMatchObject({ code: "BLOCKED" });
      const voided = await sql<{ voided_at: Date | null }>(
        "select voided_at from authsec.action_records where phone_e164 = $1",
        [phoneE164],
      );
      expect(voided).toHaveLength(1);
      expect(voided[0]?.voided_at).not.toBeNull();
    });

    it("refuses malformed input before anything is asked", async () => {
      await expect(call("getCommandPolicy", { phoneE164: "4165550100" })).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
      await expect(
        call("recordCommandSignal", { phoneE164: newPhone(), kind: "accept" }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    });
  },
);
