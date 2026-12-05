import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * Setup resumed with the existing PIN (D-147), on this service's real Worker (SecurePagesApi, as
 * api-gateway calls it; the real argon2id hasher) against a real Postgres as `svc_auth_app`, with
 * user-service's real Worker for the phone. A person sets a PIN on a first setup link; a second
 * setup link takes that PIN, never a new one: a wrong PIN counts, the right one uses the link once,
 * and the stored hash never changes. While a factor already counts, the resumed ticket registers no
 * passkey and the email it gives waits 72 hours (D-147, "email only, with wait").
 */

const setup: Integration = inject("integration");

type Rpc = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
interface Lane {
  queue: string;
  type: string;
  envelope: { data: { userId?: unknown; factor?: unknown; change?: unknown } };
}
interface ItEnv {
  AGENT_API: Rpc;
  SECURE_PAGES: Rpc;
  /** The publisher's lanes as the sink Worker read them (vitest.integration.config.ts). */
  CAPTURE: Fetcher;
  INSPECT_DB: Hyperdrive;
}
const bindings = env as unknown as ItEnv;
const meta = () => ({ correlationId: uuidv7() });
const LINK_BASE = "https://links.example.test/l/";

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

/** A setup link with its one-time code marked verified (the code's own path is otp-sender's). */
async function verifiedSetupLink(userId: string): Promise<string> {
  const { url, linkId } = (await rpc(bindings.AGENT_API, "createSecureLink", {
    purpose: "setup",
    userId,
    idempotencyKey: `link:${uuidv7()}`,
  })) as { url: string; linkId: string };
  await sql("update authsec.secure_links set otp_verified_at = now() where id = $1", [linkId]);
  return url.slice(LINK_BASE.length);
}

/**
 * Whether `security.factor_changed` (an email added) was written for this user: still in the outbox,
 * or already published to notification-service's lane, since the publisher runs after the answer
 * and deletes the row it sent (src/index.ts `written`). Polled every 100 ms for at most 30 s.
 */
async function factorChangedWritten(userId: string): Promise<boolean> {
  const match = (data: { userId?: unknown; factor?: unknown; change?: unknown }) =>
    data.userId === userId && data.factor === "email" && data.change === "added";
  for (let i = 0; i < 300; i++) {
    const rows = await sql<{ data: { userId?: unknown; factor?: unknown; change?: unknown } }>(
      "select envelope->'data' as data from authsec.outbox where type = 'security.factor_changed'",
    );
    if (rows.some((r) => match(r.data))) return true;
    const { lanes } = await (
      await bindings.CAPTURE.fetch("http://capture/")
    ).json<{ lanes: Lane[] }>();
    const sent = lanes.some(
      (m) =>
        m.queue === "heydovo-local-notification-service-from-auth-security" &&
        m.type === "security.factor_changed" &&
        match(m.envelope.data),
    );
    if (sent) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/** Made up: a reserved fictional number and a PIN that passes the weak-PIN rule for it. */
const PHONE = "+14165550143";
const PIN = "482913";
const WRONG = "590417";

describe.skipIf(setup.skip !== undefined)(
  `setPin on a setup link resumes with the existing PIN, real Worker and Postgres${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("a wrong PIN counts, the right one succeeds once, and the hash is never overwritten", async () => {
      const userId = uuidv7();
      await sql(
        "insert into users.users (id, phone_e164, first_name, language) values ($1, $2, 'Test', 'en')",
        [userId, PHONE],
      );
      const first = await verifiedSetupLink(userId);
      await expect(
        rpc(bindings.SECURE_PAGES, "setPin", { token: first, pin: PIN, pinConfirm: PIN }),
      ).resolves.toMatchObject({ ok: true });
      const [before] = await sql<{ pin_hash: string; set_at: Date }>(
        "select pin_hash, set_at from authsec.pins where user_id = $1",
        [userId],
      );

      const second = await verifiedSetupLink(userId);
      await expect(
        rpc(bindings.SECURE_PAGES, "setPin", { token: second, pin: WRONG, pinConfirm: WRONG }),
      ).rejects.toMatchObject({ code: "PIN_INCORRECT" });
      const [afterWrong] = await sql<{ failed_attempts: number; pin_hash: string }>(
        "select failed_attempts, pin_hash from authsec.pins where user_id = $1",
        [userId],
      );
      expect(afterWrong).toMatchObject({ failed_attempts: 1, pin_hash: before?.pin_hash });

      await expect(
        rpc(bindings.SECURE_PAGES, "setPin", { token: second, pin: PIN, pinConfirm: PIN }),
      ).resolves.toMatchObject({ ok: true });
      await expect(
        rpc(bindings.SECURE_PAGES, "setPin", { token: second, pin: PIN, pinConfirm: PIN }),
      ).rejects.toMatchObject({ code: "LINK_USED" });

      const [after] = await sql<{ pin_hash: string; set_at: Date; failed_attempts: number }>(
        "select pin_hash, set_at, failed_attempts from authsec.pins where user_id = $1",
        [userId],
      );
      expect(after).toMatchObject({
        pin_hash: before?.pin_hash,
        set_at: before?.set_at,
        failed_attempts: 0,
      });
      const used = await sql<{ used: boolean }>(
        `select used_at is not null as used from authsec.secure_links
          where user_id = $1 and purpose = 'setup' order by created_at`,
        [userId],
      );
      expect(used.map((r) => r.used)).toEqual([true, true]);
    });

    it("with a counting passkey, a resumed ticket registers no passkey and its email waits", async () => {
      const userId = uuidv7();
      await sql(
        "insert into users.users (id, phone_e164, first_name, language) values ($1, $2, 'Test', 'en')",
        [userId, "+14165550144"],
      );
      await expect(
        rpc(bindings.SECURE_PAGES, "setPin", {
          token: await verifiedSetupLink(userId),
          pin: PIN,
          pinConfirm: PIN,
        }),
      ).resolves.toMatchObject({ ok: true });
      // A passkey that counts now (made up; registering one needs a browser).
      const passkeyId = uuidv7();
      await sql(
        `insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id)
          values ($1, $2, $3, decode(repeat('01', 77), 'hex'), 'links.example.test')`,
        [passkeyId, userId, `cred${passkeyId.replaceAll("-", "")}`],
      );
      await sql(
        `insert into authsec.factor_state (id, user_id, kind, passkey_id, counts_from)
          values ($1, $2, 'passkey', $3, now())`,
        [uuidv7(), userId, passkeyId],
      );

      const resumed = (await rpc(bindings.SECURE_PAGES, "setPin", {
        token: await verifiedSetupLink(userId),
        pin: PIN,
        pinConfirm: PIN,
      })) as { ok: true; registrationTicket?: string };
      const ticket = resumed.registrationTicket;
      expect(ticket).toBeTypeOf("string");
      await expect(
        rpc(bindings.SECURE_PAGES, "startPasskeyRegistration", { token: ticket }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      const challenges = await sql("select 1 from authsec.webauthn_challenges where user_id = $1", [
        userId,
      ]);
      expect(challenges).toHaveLength(0);

      await expect(
        rpc(bindings.SECURE_PAGES, "addEmail", { token: ticket, email: "resume@example.test" }),
      ).resolves.toMatchObject({ ok: true });
      const [email] = await sql<{ waiting: boolean; counting: boolean }>(
        `select f.waits_from is not null as waiting, f.counts_from is not null as counting
          from authsec.factor_state f where f.user_id = $1 and f.kind = 'email'`,
        [userId],
      );
      expect(email).toEqual({ waiting: true, counting: false });
      expect(await factorChangedWritten(userId)).toBe(true);
    });

    it("after a cancel, resumed tickets count toward 3 per 7 days and the fourth gives none (D-081 C16)", async () => {
      const userId = uuidv7();
      await sql(
        "insert into users.users (id, phone_e164, first_name, language) values ($1, $2, 'Test', 'en')",
        [userId, "+14165550145"],
      );
      const resume = async () =>
        (await rpc(bindings.SECURE_PAGES, "setPin", {
          token: await verifiedSetupLink(userId),
          pin: PIN,
          pinConfirm: PIN,
        })) as { ok: true; registrationTicket?: string };
      await resume();
      // A passkey that counts, and a factor added later that the person cancelled (made up).
      for (const [state, hex] of [
        ["counts_from", "01"],
        ["waits_from", "02"],
      ] as const) {
        const passkeyId = uuidv7();
        await sql(
          `insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id)
            values ($1, $2, $3, decode(repeat($4, 77), 'hex'), 'links.example.test')`,
          [passkeyId, userId, `cred${passkeyId.replaceAll("-", "")}`, hex],
        );
        await sql(
          `insert into authsec.factor_state (id, user_id, kind, passkey_id, ${state})
            values ($1, $2, 'passkey', $3, now())`,
          [uuidv7(), userId, passkeyId],
        );
      }
      await sql(
        `update authsec.factor_state set cancelled_at = now(), cancelled_by = 'customer'
          where user_id = $1 and waits_from is not null`,
        [userId],
      );
      for (let i = 0; i < 3; i += 1) {
        expect((await resume()).registrationTicket).toBeTypeOf("string");
      }
      await expect(resume()).resolves.toEqual({ ok: true });
      const tickets = await sql<{ email_only: boolean }>(
        "select email_only from authsec.passkey_tickets where user_id = $1 order by created_at",
        [userId],
      );
      // The first setup's ticket, then three email-only ones; none for the fourth.
      expect(tickets.map((t) => t.email_only)).toEqual([false, true, true, true]);
    });
  },
);
