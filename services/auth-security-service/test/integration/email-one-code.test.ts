import { env } from "cloudflare:workers";
import { authSecurityMethods } from "@heydovo/contracts";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";

import { emailAddressHash } from "../../src/email-hash";
import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * One emailed code per tap (D-251) on real Workers and real bindings: a secure page's
 * `startEmailCode` (SecurePagesApi, as api-gateway calls it) reaches this service's real Worker,
 * which hands the code to notification-service's real Worker (NOTIFICATION_SERVICE), which reads the
 * address from user-service's, each on its own runtime role against one real Postgres. Email
 * Service is never reached (vitest.integration.config.ts): the email stops at the machine's edge,
 * taken or refused there. What only a real database shows: two taps at once take turns under the
 * person's lock, and the code sent by a later request is the one that request never saw made.
 */

const setup: Integration = inject("integration");

type Rpc = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
interface ItEnv {
  AGENT_API: Rpc;
  SECURE_PAGES: Rpc;
  CAPTURE: Fetcher;
  INSPECT_DB: Hyperdrive;
}
interface Captured {
  emails: { to: string; text: string }[];
  printed: string;
}
const bindings = env as unknown as ItEnv;
const meta = () => ({ correlationId: uuidv7() });
const LINK_BASE = "https://links.example.test/l/";
/** vitest.integration.config.ts's made-up key, the same on both services. */
const EMAIL_KEY = "it-email-key-made-up-not-real-0123456789";

async function rpc(api: Rpc, method: string, input: unknown, m = meta()): Promise<unknown> {
  const fn = api[method];
  if (fn === undefined) throw new Error(`no ${method}`);
  return await fn(input, m);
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

const capture = async (init?: RequestInit): Promise<Captured> =>
  (await bindings.CAPTURE.fetch("http://capture/", init)).json<Captured>();
const emailsTo = async (address: string) =>
  (await capture()).emails.filter((e) => e.to === address);
const codeIn = (text: string | undefined) => /(?<!\d)\d{6}(?!\d)/.exec(text ?? "")?.[0] ?? "";

interface Row {
  id: string;
  code_hash: string;
  idempotency_key: string | null;
  handovers: number;
  handed_over: boolean;
  live: boolean;
}
const codes = (userId: string) =>
  sql<Row>(
    `select id, code_hash, idempotency_key, handovers, handed_over_at is not null as handed_over,
        ended_at is null and expires_at > now() as live
      from authsec.email_challenges where user_id = $1 order by created_at, id`,
    [userId],
  );

/** The work after an answer runs on its own: looked at every 100 ms, 20 s at most. */
async function until(done: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("still not there after 20 s");
}

/** A person whose confirmed email counts (or none), with a link that asks for an emailed code. */
async function person(withEmail = true) {
  const userId = uuidv7();
  const address = `person-${userId}@example.invalid`;
  await sql("insert into users.users (id, status) values ($1, 'active')", [userId]);
  if (withEmail) {
    const factor = uuidv7();
    await sql(
      "insert into users.security_emails (id, user_id, email, role) values ($1, $2, $3, 'confirmed')",
      [factor, userId, address],
    );
    await sql(
      `insert into authsec.email_factors (id, user_id, address_hash, key_version, created_at, confirmed_at)
        values ($1, $2, $3, 1, now() - interval '2 hours', now() - interval '2 hours')`,
      [factor, userId, await emailAddressHash(EMAIL_KEY, address)],
    );
    await sql(
      `insert into authsec.factor_state (id, user_id, kind, email_factor_id, counts_from, created_at)
        values ($1, $2, 'email', $3, now() - interval '1 hour', now() - interval '2 hours')`,
      [uuidv7(), userId, factor],
    );
  }
  const { url } = (await rpc(bindings.AGENT_API, "createSecureLink", {
    purpose: "unfreeze",
    userId,
    idempotencyKey: `link:${uuidv7()}`,
  })) as { url: string };
  return { userId, address, token: url.slice(LINK_BASE.length) };
}

const start = async (token: string, idempotencyKey?: string, m = meta()) =>
  authSecurityMethods.startEmailCode.output.parse(
    await rpc(
      bindings.SECURE_PAGES,
      "startEmailCode",
      { token, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) },
      m,
    ),
  );
const finish = (token: string, code: string) =>
  rpc(bindings.SECURE_PAGES, "finishEmailCode", { token, code });
const newKey = () => `tap-${uuidv7()}`;

describe.skipIf(setup.skip !== undefined)(
  `startEmailCode with a key: one tap, one email, real Workers and Postgres${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("five taps at once, and one later, are one code and one email, and the code passes", async () => {
      const { userId, address, token } = await person();
      const key = newKey();
      const answers = await Promise.all(Array.from({ length: 5 }, () => start(token, key)));
      expect(new Set(answers.map((a) => a.expiresAt)).size).toBe(1);
      await until(async () => (await codes(userId))[0]?.handed_over === true);
      await expect(start(token, key)).resolves.toEqual(answers[0]);
      const rows = await codes(userId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ idempotency_key: key, live: true });

      const emails = await emailsTo(address);
      expect(emails).toHaveLength(1);
      const code = codeIn(emails[0]?.text);
      expect(code).toMatch(/^\d{6}$/);
      await expect(finish(token, code)).resolves.toHaveProperty("emailPass");

      // The code is in no log line of any of the Workers, and no row holds it.
      const { printed } = await capture();
      expect(printed).toContain("auth-security-service");
      expect(new RegExp(`(?<!\\d)${code}(?!\\d)`).test(printed)).toBe(false);
      expect(JSON.stringify(rows)).not.toContain(`"${code}"`);
      // And notification-service's record of the send does not hold the id the code is made from.
      const log = await sql<{ idempotency_key: string }>(
        "select idempotency_key from notify.notification_log where recipient_id = $1",
        [userId],
      );
      expect(log).toHaveLength(1);
      expect(log[0]?.idempotency_key).toMatch(/^sendSecurityCode:email-code:[0-9a-f]{64}$/);
      expect(printed).not.toContain(rows[0]?.id);
    });

    it("five taps at once whose one email is refused: a tap 15 seconds on sends the same code, once", async () => {
      const { userId, address, token } = await person();
      const key = newKey();
      await capture({ method: "PUT", body: address });
      const metas = Array.from({ length: 5 }, meta);
      const answers = await Promise.all(metas.map((m) => start(token, key, m)));
      const first = answers[0];
      expect(new Set(answers.map((a) => a.expiresAt)).size).toBe(1);
      // The burst's handover has given up (its line, by its correlation id), and the others' work
      // has had its time.
      const gaveUp = async () =>
        (await capture()).printed
          .split("\n")
          .filter((l) => l.includes("email_code_send_failed"))
          .filter((l) => metas.some((m) => l.includes(m.correlationId))).length;
      await until(async () => (await gaveUp()) > 0);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await expect(emailsTo(address)).resolves.toEqual([]);
      const [before] = await codes(userId);
      expect(before).toMatchObject({ handovers: 1, handed_over: false, live: true });
      await expect(gaveUp()).resolves.toBe(1);

      await capture({ method: "DELETE", body: address });
      // The database's own clock says when the second try may be.
      await until(async () => {
        const [row] = await sql<{ due: boolean }>(
          `select now() >= created_at + interval '15 seconds' as due
            from authsec.email_challenges where id = $1`,
          [before?.id],
        );
        return row?.due === true;
      });
      await expect(start(token, key)).resolves.toEqual(first);
      await until(async () => (await codes(userId))[0]?.handed_over === true);
      await expect(start(token, key)).resolves.toEqual(first);
      const after = await codes(userId);
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        id: before?.id,
        code_hash: before?.code_hash,
        handovers: 2,
      });
      const emails = await emailsTo(address);
      expect(emails).toHaveLength(1);
      await expect(finish(token, codeIn(emails[0]?.text))).resolves.toHaveProperty("emailPass");
    });

    it("a used code's key sends a new one, within the 3 sends; then OTP_SEND_LIMIT, as declared", async () => {
      const { userId, address, token } = await person();
      const key = newKey();
      for (let n = 1; n <= 3; n++) {
        await start(token, key);
        await until(async () => (await emailsTo(address)).length === n);
        await finish(token, codeIn((await emailsTo(address)).at(-1)?.text));
      }
      expect(authSecurityMethods.startEmailCode.errors).toContain("OTP_SEND_LIMIT");
      await expect(start(token, key)).rejects.toMatchObject({ code: "OTP_SEND_LIMIT" });
      await expect(codes(userId)).resolves.toHaveLength(3);
    });

    it("no email: the same answer and the same row as anybody's, and nothing is sent", async () => {
      const { userId, address, token } = await person(false);
      const key = newKey();
      const first = await start(token, key);
      await expect(start(token, key)).resolves.toEqual(first);
      await until(async () => (await codes(userId))[0]?.handovers === 1);
      await expect(codes(userId)).resolves.toMatchObject([{ handed_over: false, live: true }]);
      await expect(emailsTo(address)).resolves.toEqual([]);
    });

    it("without a key each tap is a new code and a new email, as before", async () => {
      const { userId, address, token } = await person();
      await start(token);
      await until(async () => (await emailsTo(address)).length === 1);
      await start(token);
      await until(async () => (await emailsTo(address)).length === 2);
      await expect(codes(userId)).resolves.toMatchObject([
        { idempotency_key: null, handovers: 0, handed_over: false, live: false },
        { idempotency_key: null, handovers: 0, handed_over: false, live: true },
      ]);
    });
  },
);
