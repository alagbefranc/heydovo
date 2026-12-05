import { describe, expect, it } from "vitest";

import {
  EMAIL_CANCELLED_REMOVE_SQL,
  EMAILS_DROPPABLE_SQL,
  FACTOR_CANCEL_PENDING_SQL,
  FACTOR_INSERT_SQL,
  PASSKEY_FLAG_SQL,
  PASSKEY_INSERT_SQL,
  PASSKEY_OWNER_SQL,
  PASSKEY_SIGN_COUNT_READ_SQL,
  PASSKEY_TICKETS_VOID_SQL,
  PASSKEYS_FLAGGED_SQL,
  postgresPinStore,
  PASSKEY_SIGN_COUNT_SQL,
  PASSKEY_TICKET_FIND_SQL,
  PASSKEY_TICKET_INSERT_SQL,
  PASSKEY_TICKET_INSERT_EMAIL_ONLY_SQL,
  FACTOR_PAGES_LIMITED_SQL,
  PASSKEY_TICKET_USE_SQL,
  PASSKEYS_COUNTING_SQL,
  postgresPasskeyStore,
  SECURITY_EVENT_SQL,
  WEBAUTHN_CHALLENGE_INSERT_SQL,
  WEBAUTHN_CHALLENGES_LIVE_SQL,
  WEBAUTHN_CHALLENGES_TRIM_SQL,
  WEBAUTHN_PASS_SQL,
  WEBAUTHN_PASS_USE_SQL,
  WEBAUTHN_PASS_VALID_SQL,
  WEBAUTHN_REGISTERED_SQL,
} from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import { factorAdded } from "../src/outbox-events";
import pgtap13 from "../../../infra/db/tests/13_authsec_passkeys.sql?raw";
import migration13 from "../../../infra/db/migrations/0013_authsec_passkeys.sql?raw";
import pgtap34 from "../../../infra/db/tests/34_authsec_resume_ticket.sql?raw";
import migration34 from "../../../infra/db/migrations/0034_authsec_resume_ticket.sql?raw";

/** The passkey store on Postgres (migration 0013): its statements, their arguments, the mapping. */

interface Recorded {
  text: string;
  values: readonly unknown[];
}

function recorder(answers: Record<string, unknown[]> = {}) {
  const queries: Recorded[] = [];
  const connection: Connection = {
    query(text, values) {
      queries.push({ text, values });
      const key = Object.keys(answers).find((fragment) => text === fragment);
      return Promise.resolve({ rows: key === undefined ? [] : (answers[key] ?? []) });
    },
    end: () => Promise.resolve(),
  };
  return { queries, connect: () => Promise.resolve(connection) };
}

const statements = (db: ReturnType<typeof recorder>) =>
  db.queries
    .map((q) => q.text)
    .filter((t) => !/^(begin|commit|rollback|select set_config)/.test(t));

const USER = uuidv7();
const LINK = uuidv7();
const KEY = new Uint8Array([
  0xa5,
  1,
  2,
  3,
  0x26,
  0x20,
  1,
  0x21,
  0x58,
  0x20,
  ...new Array<number>(32).fill(7),
]);
const passkeyRow = {
  id: uuidv7(),
  user_id: USER,
  credential_id: "AQIDBAUGBwgJCgsMDQ4PEA",
  public_key: KEY,
  sign_count: "7",
  rp_id: "secure.heydovo.test",
  transports: ["internal", "hybrid"],
};

const RP = "secure.heydovo.test";
const TICKET = uuidv7();

describe("postgresPasskeyStore", () => {
  it("reads the counting passkeys of a relying party and maps them, the sign count from bigint text", async () => {
    const db = recorder({ [PASSKEYS_COUNTING_SQL]: [passkeyRow] });
    const rows = await postgresPasskeyStore(db.connect).countingPasskeys(USER, RP);
    expect(statements(db)).toEqual([PASSKEYS_COUNTING_SQL]);
    expect(db.queries.find((q) => q.text === PASSKEYS_COUNTING_SQL)?.values).toEqual([USER, RP]);
    expect(PASSKEYS_COUNTING_SQL).not.toMatch(/limit/i);
    expect(rows).toEqual([
      {
        id: passkeyRow.id,
        userId: USER,
        credentialId: passkeyRow.credential_id,
        publicKey: KEY,
        signCount: 7,
        rpId: RP,
        transports: ["internal", "hybrid"],
      },
    ]);
  });

  it("refuses a stored row that breaks the shape, rather than check against it", async () => {
    for (const bad of [
      { ...passkeyRow, credential_id: "has spaces" },
      { ...passkeyRow, public_key: "not bytes" },
      { ...passkeyRow, sign_count: "-1" },
      { ...passkeyRow, transports: ["telepathy"] },
    ]) {
      const db = recorder({ [PASSKEYS_COUNTING_SQL]: [bad] });
      await expect(postgresPasskeyStore(db.connect).countingPasskeys(USER, RP)).rejects.toThrow();
    }
  });

  it("starts a challenge in one transaction: the new one, then the oldest beyond three ended", async () => {
    const db = recorder();
    const id = uuidv7();
    const expiresAt = new Date(Date.UTC(2026, 11, 2, 12, 5));
    const store = postgresPasskeyStore(db.connect);
    await store.startChallenge({
      id,
      userId: USER,
      owner: { linkId: LINK },
      ceremony: "assert",
      challengeHash: "ab".repeat(32),
      expiresAt,
    });
    expect(statements(db)).toEqual([WEBAUTHN_CHALLENGE_INSERT_SQL, WEBAUTHN_CHALLENGES_TRIM_SQL]);
    expect(db.queries.filter((q) => q.text === "commit")).toHaveLength(1);
    expect(db.queries.find((q) => q.text === WEBAUTHN_CHALLENGE_INSERT_SQL)?.values).toEqual([
      id,
      USER,
      LINK,
      null,
      "assert",
      "ab".repeat(32),
      expiresAt.toISOString(),
    ]);
    expect(db.queries.find((q) => q.text === WEBAUTHN_CHALLENGES_TRIM_SQL)?.values).toEqual([
      LINK,
      null,
      "assert",
      3,
    ]);
    const reg = recorder();
    await postgresPasskeyStore(reg.connect).startChallenge({
      id,
      userId: USER,
      owner: { ticketId: TICKET },
      ceremony: "register",
      challengeHash: "ab".repeat(32),
      expiresAt,
    });
    expect(reg.queries.find((q) => q.text === WEBAUTHN_CHALLENGES_TRIM_SQL)?.values).toEqual([
      null,
      TICKET,
      "register",
      3,
    ]);
  });

  it("reads the live challenges without using any", async () => {
    const hash = "cd".repeat(32);
    const id = uuidv7();
    const db = recorder({
      [WEBAUTHN_CHALLENGES_LIVE_SQL]: [{ id, user_id: USER, challenge_hash: hash }],
    });
    await expect(
      postgresPasskeyStore(db.connect).liveChallenges({ linkId: LINK }, "assert"),
    ).resolves.toEqual([{ id, userId: USER, challengeHash: hash }]);
    expect(statements(db)).toEqual([WEBAUTHN_CHALLENGES_LIVE_SQL]);
    expect(db.queries.find((q) => q.text === WEBAUTHN_CHALLENGES_LIVE_SQL)?.values).toEqual([
      LINK,
      null,
      "assert",
    ]);
    expect(db.queries.some((q) => q.text === "begin transaction read only")).toBe(true);
  });

  it("records a pass: claims the challenge, then compares the locked sign count, in one transaction", async () => {
    const challengeId = uuidv7();
    const passkeyId = uuidv7();
    const passExpiresAt = new Date(Date.UTC(2026, 11, 2, 12, 5));
    const pass = {
      challengeId,
      passkeyId,
      newSignCount: 9,
      passHash: "ef".repeat(32),
      passExpiresAt,
    };
    const db = recorder({
      [WEBAUTHN_PASS_SQL]: [{ id: challengeId }],
      [PASSKEY_SIGN_COUNT_READ_SQL]: [{ sign_count: "5" }],
    });
    await expect(postgresPasskeyStore(db.connect).recordPass(pass)).resolves.toBe("passed");
    expect(statements(db)).toEqual([
      WEBAUTHN_PASS_SQL,
      PASSKEY_SIGN_COUNT_READ_SQL,
      PASSKEY_SIGN_COUNT_SQL,
    ]);
    expect(db.queries.filter((q) => q.text === "commit")).toHaveLength(1);
    expect(db.queries.find((q) => q.text === WEBAUTHN_PASS_SQL)?.values).toEqual([
      challengeId,
      passkeyId,
      "ef".repeat(32),
      passExpiresAt.toISOString(),
    ]);
    expect(db.queries.find((q) => q.text === PASSKEY_SIGN_COUNT_SQL)?.values).toEqual([
      passkeyId,
      "9",
    ]);
    // Lost the claim (a double post): nothing compared, nothing flagged.
    const lost = recorder();
    await expect(postgresPasskeyStore(lost.connect).recordPass(pass)).resolves.toBe("lost");
    expect(statements(lost)).toEqual([WEBAUTHN_PASS_SQL]);
    // A count that went back: the claim rolls back, then the flag and its event together.
    const back = recorder({
      [WEBAUTHN_PASS_SQL]: [{ id: challengeId }],
      [PASSKEY_SIGN_COUNT_READ_SQL]: [{ sign_count: "9" }],
      [PASSKEY_OWNER_SQL]: [{ user_id: USER }],
    });
    await expect(postgresPasskeyStore(back.connect).recordPass(pass)).resolves.toBe("regressed");
    expect(statements(back)).toEqual([
      WEBAUTHN_PASS_SQL,
      PASSKEY_SIGN_COUNT_READ_SQL,
      PASSKEY_OWNER_SQL,
      PASSKEY_FLAG_SQL,
      SECURITY_EVENT_SQL,
    ]);
    expect(
      back.queries.map((q) => q.text).filter((t) => t === "rollback" || t === "commit"),
    ).toEqual(["rollback", "commit"]);
    const event = back.queries.find((q) => q.text === SECURITY_EVENT_SQL)?.values;
    expect(event?.slice(1)).toEqual([
      "user",
      USER,
      "passkey_counter_regressed",
      JSON.stringify({ passkeyId }),
    ]);
  });

  it("asks whether a flagged passkey still decides, by relying party", async () => {
    const db = recorder({ [PASSKEYS_FLAGGED_SQL]: [{ flagged: true }] });
    await expect(postgresPasskeyStore(db.connect).hasFlagged(USER, RP)).resolves.toBe(true);
    expect(db.queries.find((q) => q.text === PASSKEYS_FLAGGED_SQL)?.values).toEqual([USER, RP]);
  });

  it("checks and uses a pass by its link, person, hash and relying party", async () => {
    const use = { linkId: LINK, userId: USER, passHash: "12".repeat(32), rpId: RP };
    const db = recorder({
      [WEBAUTHN_PASS_VALID_SQL]: [{ valid: true }],
      [WEBAUTHN_PASS_USE_SQL]: [{ id: uuidv7() }],
    });
    const store = postgresPasskeyStore(db.connect);
    await expect(store.passValid(use)).resolves.toBe(true);
    await expect(store.usePass(use)).resolves.toBe(true);
    for (const sql of [WEBAUTHN_PASS_VALID_SQL, WEBAUTHN_PASS_USE_SQL]) {
      expect(db.queries.find((q) => q.text === sql)?.values).toEqual([
        LINK,
        USER,
        "12".repeat(32),
        RP,
      ]);
    }
    const none = postgresPasskeyStore(
      recorder({ [WEBAUTHN_PASS_VALID_SQL]: [{ valid: false }] }).connect,
    );
    await expect(none.passValid(use)).resolves.toBe(false);
    await expect(none.usePass(use)).resolves.toBe(false);
  });

  it("issues and finds a ticket by its hash", async () => {
    const expiresAt = new Date(Date.UTC(2026, 11, 2, 12, 5));
    const db = recorder({
      [PASSKEY_TICKET_FIND_SQL]: [
        {
          id: TICKET,
          user_id: USER,
          expires_at: expiresAt,
          used_at: null,
          email_used_at: expiresAt,
          waits: false,
          email_only: false,
        },
      ],
    });
    const store = postgresPasskeyStore(db.connect);
    await store.issueTicket({
      id: TICKET,
      userId: USER,
      setupLinkId: LINK,
      tokenHash: "aa".repeat(32),
      expiresAt,
    });
    expect(db.queries.find((q) => q.text === PASSKEY_TICKET_INSERT_SQL)?.values).toEqual([
      TICKET,
      USER,
      LINK,
      "aa".repeat(32),
      expiresAt.toISOString(),
    ]);
    await expect(store.findTicketByHash("aa".repeat(32))).resolves.toEqual({
      id: TICKET,
      userId: USER,
      expiresAt,
      usedAt: undefined,
      emailUsedAt: expiresAt,
      waits: false,
      emailOnly: false,
    });
    await expect(
      postgresPasskeyStore(recorder().connect).findTicketByHash("aa".repeat(32)),
    ).resolves.toBe(undefined);
  });

  it("an email-only ticket (a resumed setup while a factor counts, D-147) has its own insert", async () => {
    const expiresAt = new Date(Date.UTC(2026, 11, 5, 12, 5));
    const db = recorder();
    await postgresPasskeyStore(db.connect).issueTicket({
      id: TICKET,
      userId: USER,
      setupLinkId: LINK,
      tokenHash: "bb".repeat(32),
      expiresAt,
      emailOnly: true,
    });
    expect(db.queries.some((q) => q.text === PASSKEY_TICKET_INSERT_SQL)).toBe(false);
    expect(db.queries.find((q) => q.text === PASSKEY_TICKET_INSERT_EMAIL_ONLY_SQL)?.values).toEqual(
      [TICKET, USER, LINK, "bb".repeat(32), expiresAt.toISOString()],
    );
    for (const sql of [
      PASSKEY_TICKET_INSERT_EMAIL_ONLY_SQL,
      PASSKEY_TICKET_FIND_SQL,
      FACTOR_PAGES_LIMITED_SQL,
    ]) {
      expect(pgtap34).toContain(`$sql$${sql}$sql$`);
    }
    expect(migration34).toContain(
      "alter table authsec.passkey_tickets add column email_only boolean not null default false;",
    );
  });

  it("registers in one transaction (ticket, passkey, factor, challenge) and rolls back on a refusal", async () => {
    const challengeId = uuidv7();
    const passkey = {
      id: uuidv7(),
      userId: USER,
      credentialId: passkeyRow.credential_id,
      publicKey: KEY,
      signCount: 0,
      rpId: RP,
      transports: ["internal"],
    };
    const ok = recorder({
      [PASSKEY_TICKET_USE_SQL]: [{ user_id: USER }],
      [PASSKEY_INSERT_SQL]: [{ id: passkey.id }],
      [WEBAUTHN_REGISTERED_SQL]: [{ id: challengeId }],
    });
    await expect(
      postgresPasskeyStore(ok.connect).register(TICKET, challengeId, passkey),
    ).resolves.toBe("ok");
    expect(statements(ok)).toEqual([
      PASSKEY_TICKET_USE_SQL,
      PASSKEY_INSERT_SQL,
      FACTOR_INSERT_SQL,
      WEBAUTHN_REGISTERED_SQL,
    ]);
    expect(ok.queries.find((q) => q.text === PASSKEY_INSERT_SQL)?.values).toEqual([
      passkey.id,
      USER,
      passkey.credentialId,
      KEY,
      "0",
      RP,
      ["internal"],
    ]);
    expect(ok.queries.find((q) => q.text === WEBAUTHN_REGISTERED_SQL)?.values).toEqual([
      challengeId,
      TICKET,
      passkey.id,
    ]);
    const used = recorder();
    await expect(
      postgresPasskeyStore(used.connect).register(TICKET, challengeId, passkey),
    ).resolves.toBe("used");
    expect(used.queries.some((q) => q.text === "rollback")).toBe(true);
    const dup = recorder({ [PASSKEY_TICKET_USE_SQL]: [{ user_id: USER }] });
    await expect(
      postgresPasskeyStore(dup.connect).register(TICKET, challengeId, passkey),
    ).resolves.toBe("duplicate");
    expect(dup.queries.some((q) => q.text === "rollback")).toBe(true);
    const lost = recorder({
      [PASSKEY_TICKET_USE_SQL]: [{ user_id: USER }],
      [PASSKEY_INSERT_SQL]: [{ id: passkey.id }],
    });
    await expect(
      postgresPasskeyStore(lost.connect).register(TICKET, challengeId, passkey),
    ).resolves.toBe("used");
    expect(lost.queries.some((q) => q.text === "rollback")).toBe(true);
  });

  it("a factor added later: waits, and its security.factor_added row is in the same transaction", async () => {
    const passkey = {
      id: uuidv7(),
      userId: USER,
      credentialId: passkeyRow.credential_id,
      publicKey: KEY,
      signCount: 0,
      rpId: RP,
      transports: ["internal"],
    };
    const event = factorAdded(() => Date.UTC(2026, 11, 2), USER, "passkey", passkey.id, uuidv7());
    const answers = {
      [PASSKEY_TICKET_USE_SQL]: [{ user_id: USER }],
      [PASSKEY_INSERT_SQL]: [{ id: passkey.id }],
    };
    const outboxAt = (db: ReturnType<typeof recorder>) =>
      db.queries.findIndex((q) => q.text.startsWith("insert into authsec.outbox"));
    const ok = recorder({ ...answers, [WEBAUTHN_REGISTERED_SQL]: [{ id: "c" }] });
    await expect(
      postgresPasskeyStore(ok.connect).register(TICKET, "c", passkey, event),
    ).resolves.toBe("ok");
    expect(ok.queries.find((q) => q.text === FACTOR_INSERT_SQL)?.values[3]).toBe(true);
    expect(ok.queries[outboxAt(ok)]?.values[1]).toBe("security.factor_added");
    expect(ok.queries.at(-1)?.text).toBe("commit");
    // The challenge lost after the event was written: the whole transaction, event included, rolls back.
    const lost = recorder(answers);
    await expect(
      postgresPasskeyStore(lost.connect).register(TICKET, "c", passkey, event),
    ).resolves.toBe("used");
    expect(outboxAt(lost)).toBeGreaterThan(0);
    expect(lost.queries.at(-1)?.text).toBe("rollback");
    expect(lost.queries.some((q) => q.text === "commit")).toBe(false);
  });

  it("a freeze voids live tickets and cancels pending factors inside its own transaction", async () => {
    const db = recorder({
      [PASSKEY_TICKETS_VOID_SQL]: [{ id: TICKET }],
      [FACTOR_CANCEL_PENDING_SQL]: [{ id: uuidv7() }],
      [EMAILS_DROPPABLE_SQL]: [{ id: TICKET }],
    });
    const counts = await postgresPinStore(db.connect).transaction(async (tx) => [
      await tx.voidPasskeyTickets(USER),
      await tx.cancelPendingFactors(USER, "freeze"),
    ]);
    // The confirmed emails whose addresses user-service drops (D-100 item 2).
    expect(counts).toEqual([1, [TICKET]]);
    expect(statements(db)).toEqual([
      PASSKEY_TICKETS_VOID_SQL,
      FACTOR_CANCEL_PENDING_SQL,
      EMAIL_CANCELLED_REMOVE_SQL,
      EMAILS_DROPPABLE_SQL,
    ]);
    expect(db.queries.filter((q) => q.text === "commit")).toHaveLength(1);
    const values = (sql: string) => db.queries.find((q) => q.text === sql)?.values;
    expect(values(PASSKEY_TICKETS_VOID_SQL)).toEqual([USER]);
    expect(values(FACTOR_CANCEL_PENDING_SQL)).toEqual([USER, "freeze"]);
  });
});

describe("migration 0013 and pgTAP 13", () => {
  it("pgTAP 13 runs every passkey statement verbatim as svc_auth_app", () => {
    for (const sql of [
      PASSKEYS_COUNTING_SQL,
      WEBAUTHN_CHALLENGE_INSERT_SQL,
      WEBAUTHN_CHALLENGES_TRIM_SQL,
      WEBAUTHN_CHALLENGES_LIVE_SQL,
      WEBAUTHN_PASS_SQL,
      PASSKEY_SIGN_COUNT_SQL,
      WEBAUTHN_PASS_VALID_SQL,
      WEBAUTHN_PASS_USE_SQL,
      PASSKEY_FLAG_SQL,
      PASSKEY_SIGN_COUNT_READ_SQL,
      PASSKEYS_FLAGGED_SQL,
      PASSKEY_TICKETS_VOID_SQL,
      PASSKEY_OWNER_SQL,
      PASSKEY_TICKET_INSERT_SQL,
      PASSKEY_TICKET_FIND_SQL,
      PASSKEY_TICKET_USE_SQL,
      PASSKEY_INSERT_SQL,
      FACTOR_INSERT_SQL,
      WEBAUTHN_REGISTERED_SQL,
      FACTOR_CANCEL_PENDING_SQL,
    ]) {
      expect(pgtap13).toContain(`$sql$${sql}$sql$`);
    }
  });

  it("creates the four tables, system-only, with no private key and no secret in clear", () => {
    for (const table of ["passkeys", "factor_state", "webauthn_challenges", "passkey_tickets"]) {
      expect(migration13).toContain(`create table authsec.${table} (`);
      expect(migration13).toContain(`alter table authsec.${table} force row level security;`);
    }
    for (const column of ["challenge_hash", "pass_hash", "token_hash"]) {
      expect(migration13).toMatch(
        new RegExp(
          `${column} text (not null )?check \\(${column} ~ '\\^\\[0-9a-f\\]\\{64\\}\\$'\\)`,
        ),
      );
    }
    expect(migration13).not.toMatch(/private_key|challenge text|pass text|ticket text/);
  });
});
