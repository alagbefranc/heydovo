import { describe, expect, it } from "vitest";

import {
  EMAIL_CHALLENGE_END_SQL,
  EMAIL_CHALLENGE_INSERT_KEY_SQL,
  EMAIL_CHALLENGE_INSERT_SQL,
  EMAIL_CHALLENGE_LIVE_SQL,
  EMAIL_CHALLENGE_REPEAT_SQL,
  EMAIL_CHALLENGES_END_LINK_SQL,
  EMAIL_CODES_VOID_SQL,
  EMAIL_COUNTING_SQL,
  EMAIL_FAILURE_INSERT_SQL,
  EMAIL_HANDED_OVER_SQL,
  EMAIL_HANDOVER_CLAIM_SQL,
  EMAIL_LOCKED_SQL,
  EMAIL_PASS_SQL,
  EMAIL_PASS_USE_SQL,
  EMAIL_PASS_VALID_SQL,
  EMAIL_SENDS_SQL,
  EMAIL_WRONG_SQL,
  postgresEmailStore,
  postgresPinStore,
  SUBJECT_LOCK_SQL,
} from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import pgtap14 from "../../../infra/db/tests/14_authsec_email_codes.sql?raw";
import migration14 from "../../../infra/db/migrations/0014_authsec_email_codes.sql?raw";
import pgtap56 from "../../../infra/db/tests/56_authsec_email_code_key_queries.sql?raw";

/** The emailed-code store on Postgres (migration 0014): its statements, arguments and mapping. */

interface Recorded {
  text: string;
  values: readonly unknown[];
}

function recorder(answers: Record<string, unknown[]> = {}) {
  const queries: Recorded[] = [];
  const connection: Connection = {
    query(text, values) {
      queries.push({ text, values });
      const rows = Object.hasOwn(answers, text) ? (answers[text] ?? []) : [];
      return Promise.resolve({ rows });
    },
    end: () => Promise.resolve(),
  };
  return { queries, connect: () => Promise.resolve(connection) };
}

const statements = (db: ReturnType<typeof recorder>) =>
  db.queries
    .map((q) => q.text)
    .filter((t) => !/^(begin|commit|rollback|select set_config)/.test(t));
const begins = (db: ReturnType<typeof recorder>) =>
  db.queries.map((q) => q.text).filter((t) => t.startsWith("begin"));

const USER = uuidv7();
const LINK = uuidv7();
const CHALLENGE = uuidv7();
const EMAIL = uuidv7();
const HASH = "ab".repeat(32);

describe("postgresEmailStore", () => {
  it("countingEmail reads the email that counts, read-only", async () => {
    const db = recorder({
      [EMAIL_COUNTING_SQL]: [{ id: EMAIL, address_hash: HASH, key_version: 2 }],
    });
    await expect(postgresEmailStore(db.connect).countingEmail(USER)).resolves.toEqual({
      id: EMAIL,
      addressHash: HASH,
      keyVersion: 2,
    });
    expect(db.queries.find((q) => q.text === EMAIL_COUNTING_SQL)?.values).toEqual([USER]);
    expect(begins(db)).toEqual(["begin transaction read only"]);
    const none = recorder();
    await expect(postgresEmailStore(none.connect).countingEmail(USER)).resolves.toBeUndefined();
    // A key version outside 1 to 9 is our data's fault: refused, never sent on.
    const odd = recorder({
      [EMAIL_COUNTING_SQL]: [{ id: EMAIL, address_hash: HASH, key_version: 10 }],
    });
    await expect(postgresEmailStore(odd.connect).countingEmail(USER)).rejects.toBeDefined();
  });

  it("locked asks with 10 wrong codes and 24 hours (D-094 item 2)", async () => {
    const db = recorder({ [EMAIL_LOCKED_SQL]: [{ locked: true }] });
    await expect(postgresEmailStore(db.connect).locked(USER)).resolves.toBe(true);
    expect(db.queries.find((q) => q.text === EMAIL_LOCKED_SQL)?.values).toEqual([USER, 10, 24]);
  });

  it("startChallenge takes the person's lock, counts, ends the link's code and inserts, in one write", async () => {
    const db = recorder({ [EMAIL_SENDS_SQL]: [{ n: 2 }] });
    const expiresAt = new Date("2026-12-02T12:10:00.000Z");
    const since = new Date("2026-12-02T11:45:00.000Z");
    await expect(
      postgresEmailStore(db.connect).startChallenge(
        { id: CHALLENGE, userId: USER, linkId: LINK, codeHash: HASH, expiresAt },
        3,
        since,
      ),
    ).resolves.toBe("started");
    expect(statements(db)).toEqual([
      SUBJECT_LOCK_SQL,
      EMAIL_SENDS_SQL,
      EMAIL_CHALLENGES_END_LINK_SQL,
      EMAIL_CHALLENGE_INSERT_SQL,
    ]);
    expect(db.queries.map((q) => q.values).slice(2, 6)).toEqual([
      [`authsec.email-codes:${USER}`],
      [USER, since.toISOString()],
      [LINK],
      [CHALLENGE, USER, LINK, HASH, expiresAt.toISOString()],
    ]);
    expect(begins(db)).toEqual(["begin transaction read write"]);
    const full = recorder({ [EMAIL_SENDS_SQL]: [{ n: 3 }] });
    await expect(
      postgresEmailStore(full.connect).startChallenge(
        { id: CHALLENGE, userId: USER, linkId: LINK, codeHash: HASH, expiresAt },
        3,
        since,
      ),
    ).resolves.toBe("limit");
    expect(statements(full)).toEqual([SUBJECT_LOCK_SQL, EMAIL_SENDS_SQL]);
  });

  it("recordWrong takes the person's lock and checks the lock again before it counts (review item 3)", async () => {
    const db = recorder({ [EMAIL_LOCKED_SQL]: [{ locked: true }] });
    await expect(postgresEmailStore(db.connect).recordWrong(CHALLENGE, USER, 5)).resolves.toBe(
      "locked",
    );
    expect(statements(db)).toEqual([SUBJECT_LOCK_SQL, EMAIL_LOCKED_SQL]);
    expect(db.queries.map((q) => q.values).slice(2, 4)).toEqual([
      [`authsec.email-codes:${USER}`],
      [USER, 10, 24],
    ]);
    expect(begins(db)).toEqual(["begin transaction read write"]);
  });

  it("recordPass takes the person's lock and checks the lock again before the pass (review item 3)", async () => {
    const db = recorder({
      [EMAIL_LOCKED_SQL]: [{ locked: true }],
      [EMAIL_PASS_SQL]: [{ id: CHALLENGE }],
    });
    await expect(
      postgresEmailStore(db.connect).recordPass({
        challengeId: CHALLENGE,
        userId: USER,
        emailFactorId: EMAIL,
        passHash: HASH,
        passExpiresAt: new Date("2026-12-02T12:05:00.000Z"),
        maxAttempts: 5,
      }),
    ).resolves.toBe("locked");
    expect(statements(db)).toEqual([SUBJECT_LOCK_SQL, EMAIL_LOCKED_SQL]);
    expect(db.queries.map((q) => q.values).slice(2, 4)).toEqual([
      [`authsec.email-codes:${USER}`],
      [USER, 10, 24],
    ]);
    expect(begins(db)).toEqual(["begin transaction read write"]);
  });

  it("recordWrong counts the try and its failure row in one write; nothing when it was not live", async () => {
    const db = recorder({
      [EMAIL_LOCKED_SQL]: [{ locked: false }],
      [EMAIL_WRONG_SQL]: [{ attempts: 5, ended: true }],
    });
    await expect(postgresEmailStore(db.connect).recordWrong(CHALLENGE, USER, 5)).resolves.toEqual({
      attempts: 5,
      ended: true,
    });
    expect(statements(db)).toEqual([
      SUBJECT_LOCK_SQL,
      EMAIL_LOCKED_SQL,
      EMAIL_WRONG_SQL,
      EMAIL_FAILURE_INSERT_SQL,
    ]);
    expect(db.queries.find((q) => q.text === EMAIL_FAILURE_INSERT_SQL)?.values).toEqual([
      USER,
      CHALLENGE,
    ]);
    const gone = recorder({ [EMAIL_LOCKED_SQL]: [{ locked: false }] });
    await expect(postgresEmailStore(gone.connect).recordWrong(CHALLENGE, USER, 5)).resolves.toBe(
      undefined,
    );
    expect(statements(gone)).toEqual([SUBJECT_LOCK_SQL, EMAIL_LOCKED_SQL, EMAIL_WRONG_SQL]);
  });

  it("liveChallenge, recordPass, passValid, usePass and endChallenge map their rows", async () => {
    const expiresAt = new Date("2026-12-02T12:10:00.000Z");
    const db = recorder({
      [EMAIL_CHALLENGE_LIVE_SQL]: [
        {
          id: CHALLENGE,
          user_id: USER,
          link_id: LINK,
          code_hash: HASH,
          expires_at: expiresAt,
          attempts: 2,
        },
      ],
      [EMAIL_PASS_SQL]: [{ id: CHALLENGE }],
      [EMAIL_LOCKED_SQL]: [{ locked: false }],
      [EMAIL_PASS_VALID_SQL]: [{ id: CHALLENGE }],
      [EMAIL_PASS_USE_SQL]: [{ id: CHALLENGE }],
    });
    const store = postgresEmailStore(db.connect);
    await expect(store.liveChallenge(LINK)).resolves.toEqual({
      id: CHALLENGE,
      userId: USER,
      linkId: LINK,
      codeHash: HASH,
      expiresAt,
      attempts: 2,
    });
    const passExpiresAt = new Date("2026-12-02T12:05:00.000Z");
    await expect(
      store.recordPass({
        challengeId: CHALLENGE,
        userId: USER,
        emailFactorId: EMAIL,
        passHash: HASH,
        passExpiresAt,
        maxAttempts: 5,
      }),
    ).resolves.toBe("recorded");
    expect(db.queries.find((q) => q.text === EMAIL_PASS_SQL)?.values).toEqual([
      CHALLENGE,
      EMAIL,
      HASH,
      passExpiresAt.toISOString(),
      5,
    ]);
    const use = { linkId: LINK, userId: USER, passHash: HASH };
    await expect(store.passValid(use)).resolves.toBe(true);
    await expect(store.usePass(use)).resolves.toBe(true);
    expect(db.queries.find((q) => q.text === EMAIL_PASS_USE_SQL)?.values).toEqual([
      LINK,
      USER,
      HASH,
    ]);
    await store.endChallenge(CHALLENGE);
    expect(db.queries.find((q) => q.text === EMAIL_CHALLENGE_END_SQL)?.values).toEqual([CHALLENGE]);
    const empty = postgresEmailStore(recorder({ [EMAIL_LOCKED_SQL]: [{ locked: false }] }).connect);
    await expect(empty.passValid(use)).resolves.toBe(false);
    await expect(empty.usePass(use)).resolves.toBe(false);
    await expect(
      empty.recordPass({
        challengeId: CHALLENGE,
        userId: USER,
        emailFactorId: EMAIL,
        passHash: HASH,
        passExpiresAt,
        maxAttempts: 5,
      }),
    ).resolves.toBe("ended");
  });

  it("a freeze voids the person's emailed codes inside its own transaction", async () => {
    const db = recorder({ [EMAIL_CODES_VOID_SQL]: [{ id: CHALLENGE }, { id: uuidv7() }] });
    const voided = await postgresPinStore(db.connect).transaction((tx) => tx.voidEmailCodes(USER));
    expect(voided).toBe(2);
    expect(statements(db)).toEqual([EMAIL_CODES_VOID_SQL]);
    expect(begins(db)).toHaveLength(1);
  });
});

describe("postgresEmailStore: one code per tap (D-251, migration 0056)", () => {
  const KEY = "tap-00000001";
  const expiresAt = new Date("2026-12-02T12:10:00.000Z");
  const since = new Date("2026-12-02T11:45:00.000Z");
  const challenge = {
    id: CHALLENGE,
    userId: USER,
    linkId: LINK,
    codeHash: HASH,
    expiresAt,
    idempotencyKey: KEY,
  };

  it("a new key: looked up under the person's lock, before the count, and kept with its code", async () => {
    const db = recorder({ [EMAIL_SENDS_SQL]: [{ n: 0 }] });
    await expect(postgresEmailStore(db.connect).startChallenge(challenge, 3, since)).resolves.toBe(
      "started",
    );
    expect(statements(db)).toEqual([
      SUBJECT_LOCK_SQL,
      EMAIL_CHALLENGE_REPEAT_SQL,
      EMAIL_SENDS_SQL,
      EMAIL_CHALLENGES_END_LINK_SQL,
      EMAIL_CHALLENGE_INSERT_KEY_SQL,
    ]);
    expect(db.queries.find((q) => q.text === EMAIL_CHALLENGE_REPEAT_SQL)?.values).toEqual([
      LINK,
      USER,
      KEY,
    ]);
    expect(db.queries.find((q) => q.text === EMAIL_CHALLENGE_INSERT_KEY_SQL)?.values).toEqual([
      CHALLENGE,
      USER,
      LINK,
      HASH,
      expiresAt.toISOString(),
      KEY,
    ]);
    expect(begins(db)).toEqual(["begin transaction read write"]);
  });

  it("a key seen before: the live code, and nothing counted, ended or added", async () => {
    const live = uuidv7();
    const db = recorder({
      [EMAIL_CHALLENGE_REPEAT_SQL]: [{ id: live, expires_at: expiresAt }],
      // Even with the three sends used.
      [EMAIL_SENDS_SQL]: [{ n: 3 }],
    });
    await expect(
      postgresEmailStore(db.connect).startChallenge(challenge, 3, since),
    ).resolves.toEqual({ id: live, expiresAt });
    expect(statements(db)).toEqual([SUBJECT_LOCK_SQL, EMAIL_CHALLENGE_REPEAT_SQL]);
  });

  it("claimHandover and markHandedOver are one statement each, in their own write", async () => {
    const db = recorder({
      [EMAIL_HANDOVER_CLAIM_SQL]: [{ code_hash: HASH, expires_at: expiresAt, handovers: 2 }],
    });
    const store = postgresEmailStore(db.connect);
    await expect(store.claimHandover(CHALLENGE, 3, 15)).resolves.toEqual({
      codeHash: HASH,
      expiresAt,
      handovers: 2,
    });
    await store.markHandedOver(CHALLENGE);
    expect(statements(db)).toEqual([EMAIL_HANDOVER_CLAIM_SQL, EMAIL_HANDED_OVER_SQL]);
    expect(db.queries.find((q) => q.text === EMAIL_HANDOVER_CLAIM_SQL)?.values).toEqual([
      CHALLENGE,
      3,
      15,
    ]);
    expect(db.queries.find((q) => q.text === EMAIL_HANDED_OVER_SQL)?.values).toEqual([CHALLENGE]);
    expect(begins(db)).toEqual(["begin transaction read write", "begin transaction read write"]);
    await expect(
      postgresEmailStore(recorder().connect).claimHandover(CHALLENGE, 3, 15),
    ).resolves.toBeUndefined();
  });

  it("pgTAP 56 runs each of these statements verbatim as svc_auth_app", () => {
    for (const sql of [
      EMAIL_CHALLENGE_REPEAT_SQL,
      EMAIL_CHALLENGE_INSERT_KEY_SQL,
      EMAIL_HANDOVER_CLAIM_SQL,
      EMAIL_HANDED_OVER_SQL,
    ]) {
      expect(pgtap56).toContain(`$sql$${sql}$sql$`);
    }
  });
});

describe("migration 0014 and pgTAP 14", () => {
  it("pgTAP 14 runs every emailed-code statement verbatim as svc_auth_app", () => {
    for (const sql of [
      EMAIL_COUNTING_SQL,
      EMAIL_LOCKED_SQL,
      EMAIL_SENDS_SQL,
      EMAIL_CHALLENGES_END_LINK_SQL,
      EMAIL_CHALLENGE_INSERT_SQL,
      EMAIL_CHALLENGE_END_SQL,
      EMAIL_CHALLENGE_LIVE_SQL,
      EMAIL_WRONG_SQL,
      EMAIL_FAILURE_INSERT_SQL,
      EMAIL_PASS_SQL,
      EMAIL_PASS_VALID_SQL,
      EMAIL_PASS_USE_SQL,
      EMAIL_CODES_VOID_SQL,
    ]) {
      expect(pgtap14).toContain(`$sql$${sql}$sql$`);
    }
  });

  it("keeps no address, code or pass in clear: only 64-hex hashes", () => {
    for (const table of ["email_factors", "email_challenges", "email_code_failures"]) {
      expect(migration14).toContain(`create table authsec.${table} (`);
      expect(migration14).toContain(`alter table authsec.${table} force row level security;`);
    }
    for (const column of ["address_hash", "code_hash", "pass_hash"]) {
      expect(migration14).toMatch(
        new RegExp(
          `${column} text (not null )?check \\(${column} ~ '\\^\\[0-9a-f\\]\\{64\\}\\$'\\)`,
        ),
      );
    }
    expect(migration14).not.toMatch(/\baddress text|\bemail text|\bcode text|\bpass text/);
  });
});
