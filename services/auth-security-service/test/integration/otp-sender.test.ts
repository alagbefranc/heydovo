import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * The texted one-time code (D-142 item 1) on real Workers and real bindings: a secure page's
 * `startOtp` (SecurePagesApi, as api-gateway calls it) reaches this service's real Worker, which
 * reads the phone from user-service's real Worker (USER_SERVICE) and hands the code to
 * messaging-gateway's real Worker (MESSAGING_CODE, AuthSecurityCodeApi), each on its own runtime
 * role against one real Postgres. Telnyx is never reached (vitest.integration.config.ts): the
 * request stops at the machine's edge, so the send ends `send_unknown` and counts as not sent.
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
  telnyx: { host: string; path: string; to: unknown; code: string | undefined }[];
  printed: string;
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

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const captured = async (): Promise<Captured> =>
  (await bindings.CAPTURE.fetch("http://capture/")).json<Captured>();

/** A made-up Canadian number (555-01xx is reserved for fiction): never a real one. */
const PHONE = "+14165550142";

describe.skipIf(setup.skip !== undefined)(
  `startOtp texts the code through messaging-gateway, real Workers and bindings${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("hands messaging-gateway the code under the challenge id; not sent ends the challenge; the code is in no log or row", async () => {
      const userId = uuidv7();
      await sql(
        "insert into users.users (id, phone_e164, first_name, language) values ($1, $2, 'Test', 'fr')",
        [userId, PHONE],
      );
      const { url } = (await rpc(bindings.AGENT_API, "createSecureLink", {
        purpose: "setup",
        userId,
        idempotencyKey: `link:${uuidv7()}`,
      })) as { url: string };
      const token = url.slice(LINK_BASE.length);
      const before = (await captured()).telnyx.length;

      // Telnyx gives no answer (blocked): send_unknown, so not sent, so UNAVAILABLE.
      await expect(
        rpc(bindings.SECURE_PAGES, "startOtp", {
          purpose: "setup",
          token,
          idempotencyKey: `otp:${uuidv7()}`,
        }),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });

      const { telnyx, printed } = await captured();
      const sent = telnyx.slice(before);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ host: "api.telnyx.com", to: PHONE });
      const code = sent[0]?.code ?? "";
      expect(code).toMatch(/^\d{6}$/);

      const [challenge] = await sql<{ id: string; consumed: boolean; code_hash: string }>(
        `select id, consumed_at is not null as consumed, code_hash from authsec.otp_challenges
          where user_id = $1`,
        [userId],
      );
      expect(challenge?.consumed).toBe(true);
      expect(challenge?.code_hash).toMatch(/^[0-9a-f]{64}$/);

      // messaging-gateway's key is the challenge id, scoped to the number.
      const key = `otp:${await sha256Hex(`${PHONE}\n${challenge?.id ?? ""}`)}`;
      const rows = await sql<{ status: string; error: string; text_redacted: string }>(
        "select status, error, text_redacted from messaging.outbound_messages where idempotency_key = $1",
        [key],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "unknown", error: "send_unknown" });
      expect(rows[0]?.text_redacted).not.toContain(code);

      // The Workers' output was captured (messaging-gateway's own log line is there), and the
      // code is in none of it.
      expect(printed).toContain("otp_send");
      expect(new RegExp(`(?<!\\d)${code}(?!\\d)`).test(printed)).toBe(false);
    });

    it.skip("a live send through Telnyx (skipped: no Telnyx messaging sandbox is in use, and tests never text a number, real or made up)", () => {
      // Left to a staging check with the owner, on their own phone.
    });
  },
);
