import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * The trades bookings' pages (D-166 items 17, 18; D-169 items 4, 11 to 13; D-170) on this service's
 * real Worker against a real Postgres as `svc_auth_app` (migration 0040's checks included):
 * order-booking mints `final_price` and `late_cancel` links and uses them up through its
 * OrderBookingApi binding; the page's PIN goes through SecurePagesApi, as api-gateway calls it,
 * with the real argon2id hasher. INSPECT_DB (a superuser) only reads rows and seeds a person, a
 * freeze and a clock moved back.
 */

const setup: Integration = inject("integration");

type Rpc = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
interface Lane {
  queue: string;
  type: string;
  envelope: { data: Record<string, unknown> };
}
interface ItEnv {
  AGENT_API: Rpc;
  SECURE_PAGES: Rpc;
  ORDER_BOOKING: Rpc;
  CAPTURE: Fetcher;
  INSPECT_DB: Hyperdrive;
}
const bindings = env as unknown as ItEnv;
const meta = () => ({ correlationId: uuidv7() });
const LINK_BASE = "https://links.example.test/l/";
const PIN = "482913";
const HASH = "ab".repeat(32);
const REVISED = "cd".repeat(32);
const CARD = uuidv7();

async function rpc(api: Rpc, method: string, input: unknown): Promise<unknown> {
  const fn = api[method];
  if (fn === undefined) throw new Error(`no ${method}`);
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

/** Made up: reserved fictional numbers, one per person. */
let phoneSeq = 60;
const newPhone = () => `+141655501${String(phoneSeq++).padStart(2, "0")}`;

/** A person with a PIN, set on a setup link as onboarding does. */
async function personWithPin(): Promise<string> {
  const userId = uuidv7();
  await sql(
    "insert into users.users (id, phone_e164, first_name, language) values ($1, $2, 'Test', 'en')",
    [userId, newPhone()],
  );
  const { url, linkId } = (await rpc(bindings.AGENT_API, "createSecureLink", {
    purpose: "setup",
    userId,
    idempotencyKey: `link:${uuidv7()}`,
  })) as { url: string; linkId: string };
  await sql("update authsec.secure_links set otp_verified_at = now() where id = $1", [linkId]);
  await rpc(bindings.SECURE_PAGES, "setPin", {
    token: url.slice(LINK_BASE.length),
    pin: PIN,
    pinConfirm: PIN,
  });
  return userId;
}

async function mint(input: Record<string, unknown>): Promise<{ linkId: string; token: string }> {
  const out = (await rpc(bindings.ORDER_BOOKING, "createSecureLink", {
    refType: "booking",
    summaryHash: HASH,
    idempotencyKey: `link:${uuidv7()}`,
    ...input,
  })) as { linkId: string; url: string };
  return { linkId: out.linkId, token: out.url.slice(LINK_BASE.length) };
}

const linkRow = async (id: string) =>
  (
    await sql<{ used: boolean; voided: boolean; life_ms: number }>(
      `select used_at is not null as used, voided_at is not null as voided,
        (extract(epoch from expires_at - created_at) * 1000)::int as life_ms
        from authsec.secure_links where id = $1`,
      [id],
    )
  )[0];

/** The `pin.verified` for this link: still in the outbox, or already on order-booking's lane. */
async function verifiedEvent(linkId: string): Promise<Record<string, unknown> | undefined> {
  for (let i = 0; i < 300; i++) {
    const rows = await sql<{ data: Record<string, unknown> }>(
      "select envelope->'data' as data from authsec.outbox where type = 'pin.verified' and envelope->'data'->>'linkId' = $1",
      [linkId],
    );
    if (rows[0] !== undefined) return rows[0].data;
    const { lanes } = await (
      await bindings.CAPTURE.fetch("http://capture/")
    ).json<{ lanes: Lane[] }>();
    const sent = lanes.find(
      (m) => m.type === "pin.verified" && m.envelope.data["linkId"] === linkId,
    );
    if (sent !== undefined) return sent.envelope.data;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
}

describe.skipIf(setup.skip !== undefined)(
  `the booking pages' links, real Worker and Postgres${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("a final price: 24 hours, a revision voids the earlier page, the PIN approves the extra", async () => {
      const userId = await personWithPin();
      const bookingId = uuidv7();
      const first = await mint({
        purpose: "final_price",
        userId,
        refId: bookingId,
        amountCents: 22700,
      });
      expect((await linkRow(first.linkId))?.life_ms).toBe(24 * 60 * 60_000);

      const revised = await mint({
        purpose: "final_price",
        userId,
        refId: bookingId,
        amountCents: 15000,
        summaryHash: REVISED,
      });
      expect(await linkRow(first.linkId)).toMatchObject({ used: true, voided: true });
      await expect(
        rpc(bindings.SECURE_PAGES, "verifyPin", {
          token: first.token,
          pin: PIN,
          savedCardId: CARD,
        }),
      ).rejects.toMatchObject({ code: "LINK_USED" });
      await expect(
        rpc(bindings.SECURE_PAGES, "resolveLink", { token: revised.token }),
      ).resolves.toMatchObject({
        purpose: "final_price",
        amountCents: 15000,
        summaryHash: REVISED,
      });

      await expect(
        rpc(bindings.SECURE_PAGES, "verifyPin", {
          token: revised.token,
          pin: PIN,
          savedCardId: CARD,
        }),
      ).resolves.toEqual({ ok: true });
      const approvals = await sql(
        "select amount_cents, ref_type, ref_id, summary_hash, saved_card_id from authsec.pin_approvals where link_id = $1",
        [revised.linkId],
      );
      expect(approvals).toEqual([
        {
          amount_cents: 15000,
          ref_type: "booking",
          ref_id: bookingId,
          summary_hash: REVISED,
          saved_card_id: CARD,
        },
      ]);
      expect(await verifiedEvent(revised.linkId)).toMatchObject({
        purpose: "final_price",
        amountCents: 15000,
        refId: bookingId,
      });
    });

    it("a final price within the approved amount takes no PIN (INVALID_TRANSITION)", async () => {
      const userId = await personWithPin();
      const within = await mint({ purpose: "final_price", userId, refId: uuidv7() });
      await expect(
        rpc(bindings.SECURE_PAGES, "verifyPin", {
          token: within.token,
          pin: PIN,
          savedCardId: CARD,
        }),
      ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
      expect(await linkRow(within.linkId)).toMatchObject({ used: false });
    });

    it("consumeSecureLinks uses the page up, once; a replay is LINK_USED", async () => {
      const userId = await personWithPin();
      const bookingId = uuidv7();
      const price = await mint({
        purpose: "final_price",
        userId,
        refId: bookingId,
        amountCents: 500,
      });
      const input = { userId, purpose: "final_price", refType: "booking", refId: bookingId };
      await expect(
        rpc(bindings.ORDER_BOOKING, "consumeSecureLinks", {
          ...input,
          idempotencyKey: "consume:1",
        }),
      ).resolves.toEqual({ consumed: 1 });
      expect(await linkRow(price.linkId)).toMatchObject({ used: true, voided: false });
      // A retry with the same key replays the first answer (D-172).
      await expect(
        rpc(bindings.ORDER_BOOKING, "consumeSecureLinks", {
          ...input,
          idempotencyKey: "consume:1",
        }),
      ).resolves.toEqual({ consumed: 1 });
      await expect(
        rpc(bindings.SECURE_PAGES, "resolveLink", { token: price.token }),
      ).rejects.toMatchObject({ code: "LINK_USED" });
      await expect(
        rpc(bindings.SECURE_PAGES, "verifyPin", {
          token: price.token,
          pin: PIN,
          savedCardId: CARD,
        }),
      ).rejects.toMatchObject({ code: "LINK_USED" });
    });

    it("M3: consume with key A, mint revision 2, retry key A: revision 2 stays live", async () => {
      const userId = await personWithPin();
      const bookingId = uuidv7();
      const first = await mint({
        purpose: "final_price",
        userId,
        refId: bookingId,
        amountCents: 500,
      });
      const consumeA = {
        userId,
        purpose: "final_price",
        refType: "booking",
        refId: bookingId,
        idempotencyKey: `consume:${bookingId}:1`,
      };
      await expect(rpc(bindings.ORDER_BOOKING, "consumeSecureLinks", consumeA)).resolves.toEqual({
        consumed: 1,
      });
      expect(await linkRow(first.linkId)).toMatchObject({ used: true, voided: false });
      const revised = await mint({
        purpose: "final_price",
        userId,
        refId: bookingId,
        amountCents: 700,
        summaryHash: REVISED,
      });
      await expect(rpc(bindings.ORDER_BOOKING, "consumeSecureLinks", consumeA)).resolves.toEqual({
        consumed: 1,
      });
      expect(await linkRow(revised.linkId)).toMatchObject({ used: false, voided: false });
      await expect(
        rpc(bindings.SECURE_PAGES, "resolveLink", { token: revised.token }),
      ).resolves.toMatchObject({ purpose: "final_price", amountCents: 700 });
      expect(
        await sql("select ref_id, consumed from authsec.link_consumptions where user_id = $1", [
          userId,
        ]),
      ).toEqual([{ ref_id: bookingId, consumed: 1 }]);
    });

    it("two consumes with one key at once: one UPDATE takes effect, both answer the same", async () => {
      for (let round = 0; round < 5; round++) {
        const userId = await personWithPin();
        const bookingId = uuidv7();
        const links = [];
        for (const amountCents of [300, 400]) {
          // Two open links for one booking are possible only as minted rows (a mint voids the
          // earlier one), so the second is seeded open by hand to make the count telling.
          links.push(await mint({ purpose: "final_price", userId, refId: bookingId, amountCents }));
        }
        await sql(
          "update authsec.secure_links set used_at = null, voided_at = null where id = $1",
          [links[0]?.linkId],
        );
        const input = {
          userId,
          purpose: "final_price",
          refType: "booking",
          refId: bookingId,
          idempotencyKey: `consume:${bookingId}:1`,
        };
        const answers = await Promise.all([
          rpc(bindings.ORDER_BOOKING, "consumeSecureLinks", input),
          rpc(bindings.ORDER_BOOKING, "consumeSecureLinks", input),
        ]);
        expect(answers).toEqual([{ consumed: 2 }, { consumed: 2 }]);
        expect(
          await sql<{ consumed: number }>(
            "select consumed from authsec.link_consumptions where user_id = $1",
            [userId],
          ),
        ).toEqual([{ consumed: 2 }]);
        for (const link of links) {
          expect(await linkRow(link.linkId)).toMatchObject({ used: true, voided: false });
        }
      }
    });

    it("a late cancel: 30 minutes, the PIN without a card, no approval to redeem; expired is LINK_EXPIRED", async () => {
      const userId = await personWithPin();
      const bookingId = uuidv7();
      const cancel = await mint({
        purpose: "late_cancel",
        userId,
        refId: bookingId,
        amountCents: 9900,
      });
      expect((await linkRow(cancel.linkId))?.life_ms).toBe(30 * 60_000);
      await expect(
        rpc(bindings.SECURE_PAGES, "verifyPin", { token: cancel.token, pin: PIN }),
      ).resolves.toEqual({ ok: true });
      expect(
        await sql("select id from authsec.pin_approvals where link_id = $1", [cancel.linkId]),
      ).toEqual([]);
      expect(await verifiedEvent(cancel.linkId)).toMatchObject({
        purpose: "late_cancel",
        amountCents: 9900,
        refId: bookingId,
      });

      const late = await mint({
        purpose: "late_cancel",
        userId,
        refId: uuidv7(),
        amountCents: 9900,
      });
      await sql(
        "update authsec.secure_links set created_at = now() - interval '40 minutes', expires_at = now() - interval '10 minutes' where id = $1",
        [late.linkId],
      );
      await expect(
        rpc(bindings.SECURE_PAGES, "verifyPin", { token: late.token, pin: PIN }),
      ).rejects.toMatchObject({ code: "LINK_EXPIRED" });

      // A new cancel quote for a booking voids its earlier page (D-170).
      const requoted = uuidv7();
      const quote1 = await mint({
        purpose: "late_cancel",
        userId,
        refId: requoted,
        amountCents: 9900,
      });
      const quote2 = await mint({
        purpose: "late_cancel",
        userId,
        refId: requoted,
        amountCents: 12000,
      });
      expect(await linkRow(quote1.linkId)).toMatchObject({ used: true, voided: true });
      expect(await linkRow(quote2.linkId)).toMatchObject({ used: false, voided: false });
    });

    it("neither is minted while Frozen, and only order-booking mints or uses them up", async () => {
      const userId = await personWithPin();
      await sql(
        "insert into authsec.blocks (id, subject_type, subject_id, kind, cause) values ($1, 'user', $2, 'frozen', 'not_me')",
        [uuidv7(), userId],
      );
      for (const purpose of ["final_price", "late_cancel"]) {
        await expect(
          mint({ purpose, userId, refId: uuidv7(), amountCents: 100 }),
        ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
        await expect(
          rpc(bindings.AGENT_API, "createSecureLink", {
            purpose,
            userId,
            refType: "booking",
            refId: uuidv7(),
            amountCents: 100,
            summaryHash: HASH,
            idempotencyKey: `link:${uuidv7()}`,
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      for (const api of [bindings.AGENT_API, bindings.SECURE_PAGES]) {
        await expect(
          rpc(api, "consumeSecureLinks", {
            userId,
            purpose: "final_price",
            refType: "booking",
            refId: uuidv7(),
            idempotencyKey: `consume:${uuidv7()}`,
          }),
        ).rejects.toThrow(/does not implement/);
      }
      expect(
        await sql(
          "select id from authsec.secure_links where user_id = $1 and purpose in ('final_price', 'late_cancel')",
          [userId],
        ),
      ).toEqual([]);
    });
  },
);
