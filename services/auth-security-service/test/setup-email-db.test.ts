import { describe, expect, it } from "vitest";

import {
  EMAIL_CONFIRM_FIND_SQL,
  EMAIL_CONFIRM_LINK_INSERT_SQL,
  EMAIL_CONFIRM_LINK_USE_SQL,
  EMAIL_CONFIRM_LINK_VOID_SQL,
  EMAIL_CONFIRM_SQL,
  EMAIL_COUNTS_NOW_SQL,
  EMAIL_CURRENT_SQL,
  EMAIL_CONFIRM_LINK_VOID_SQL as LINK_VOID_SQL,
  EMAIL_REMOVED_CANCEL_SQL,
  EMAIL_FACTOR_CANCEL_SQL,
  EMAIL_FACTOR_INSERT_SQL,
  EMAIL_FACTOR_STATE_INSERT_SQL,
  EMAIL_REMOVE_UNCONFIRMED_SQL,
  EMAIL_TICKET_USE_SQL,
  EMAIL_WAITING_SQL,
  HOLDER_PIN_FAIL_SQL,
  HOLDER_PIN_FAILURES_SQL,
  PASSKEY_TICKET_FIND_SQL,
  PASSKEY_TICKETS_VOID_SQL,
  PASSKEYS_REMOVE_SQL,
  PASSKEYS_COUNTING_SQL,
  EMAILS_REMOVE_SQL,
  EMAIL_COUNTING_SQL,
  EMAILS_DROPPABLE_SQL,
  EMAIL_DROPPED_SQL,
  postgresPinStore,
  postgresSetupEmailStore,
} from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import { factorAdded } from "../src/outbox-events";
import pgtap16 from "../../../infra/db/tests/16_authsec_setup_email.sql?raw";
import migration16 from "../../../infra/db/migrations/0016_authsec_setup_email.sql?raw";
import pgtap18 from "../../../infra/db/tests/18_authsec_factor_change.sql?raw";
import migration18 from "../../../infra/db/migrations/0018_authsec_factor_change.sql?raw";

/** The setup email's store on Postgres (migration 0016): its statements, arguments and outcomes. */

function recorder(answers: Record<string, unknown[]> = {}) {
  const queries: { text: string; values: readonly unknown[] }[] = [];
  const connection: Connection = {
    query(text, values) {
      queries.push({ text, values });
      return Promise.resolve({ rows: Object.hasOwn(answers, text) ? (answers[text] ?? []) : [] });
    },
    end: () => Promise.resolve(),
  };
  return { queries, connect: () => Promise.resolve(connection) };
}

const texts = (db: ReturnType<typeof recorder>) => db.queries.map((q) => q.text);
const statements = (db: ReturnType<typeof recorder>) =>
  texts(db).filter((t) => !/^(begin|commit|rollback|select set_config)/.test(t));

const USER = uuidv7();
const TICKET = uuidv7();
const LINK = uuidv7();
const FACTOR = uuidv7();
const STATE = uuidv7();
const OLD = uuidv7();
const OLD_LINK = uuidv7();
const HASH = "ab".repeat(32);
const at = new Date(Date.UTC(2026, 11, 3, 12));

const newEmail = {
  ticketId: TICKET,
  userId: USER,
  factorId: FACTOR,
  factorStateId: STATE,
  addressHash: HASH,
  keyVersion: 2,
  link: { id: LINK, tokenHash: "cd".repeat(32), minutes: 1440 },
};

describe("postgresSetupEmailStore.add", () => {
  it("in one write transaction: the ticket's email use, the old waiting email replaced, the link, the email, its waiting factor", async () => {
    const db = recorder({
      [EMAIL_TICKET_USE_SQL]: [{ user_id: USER }],
      [EMAIL_CURRENT_SQL]: [{ id: OLD, confirmed_at: null, confirm_link_id: OLD_LINK }],
      [EMAIL_CONFIRM_LINK_INSERT_SQL]: [{ expires_at: at }],
    });
    await expect(postgresSetupEmailStore(db.connect).add(newEmail)).resolves.toEqual({
      expiresAt: at,
    });
    expect(texts(db)[0]).toMatch(/^begin/);
    expect(texts(db)[0]).not.toMatch(/read only/);
    expect(texts(db).at(-1)).toBe("commit");
    expect(statements(db)).toEqual([
      EMAIL_TICKET_USE_SQL,
      EMAIL_CURRENT_SQL,
      EMAIL_WAITING_SQL,
      EMAIL_REMOVE_UNCONFIRMED_SQL,
      EMAIL_FACTOR_CANCEL_SQL,
      EMAIL_CONFIRM_LINK_VOID_SQL,
      EMAIL_CONFIRM_LINK_INSERT_SQL,
      EMAIL_FACTOR_INSERT_SQL,
      EMAIL_FACTOR_STATE_INSERT_SQL,
    ]);
    const values = (sql: string) => db.queries.find((q) => q.text === sql)?.values;
    expect(values(EMAIL_TICKET_USE_SQL)).toEqual([TICKET]);
    expect(values(EMAIL_CURRENT_SQL)).toEqual([USER]);
    expect(values(EMAIL_REMOVE_UNCONFIRMED_SQL)).toEqual([OLD]);
    expect(values(EMAIL_CONFIRM_LINK_VOID_SQL)).toEqual([OLD_LINK]);
    expect(values(EMAIL_CONFIRM_LINK_INSERT_SQL)).toEqual([LINK, "cd".repeat(32), USER, 1440]);
    expect(values(EMAIL_FACTOR_INSERT_SQL)).toEqual([FACTOR, USER, HASH, 2, LINK]);
    expect(values(EMAIL_FACTOR_STATE_INSERT_SQL)).toEqual([STATE, USER, FACTOR, false]);
  });

  it("without a confirm link (no sender yet, D-146): no link row, the email names none, no expiry", async () => {
    const db = recorder({ [EMAIL_TICKET_USE_SQL]: [{ user_id: USER }] });
    await expect(
      postgresSetupEmailStore(db.connect).add({ ...newEmail, link: undefined }),
    ).resolves.toEqual({ expiresAt: undefined });
    expect(statements(db)).toEqual([
      EMAIL_TICKET_USE_SQL,
      EMAIL_CURRENT_SQL,
      EMAIL_WAITING_SQL,
      EMAIL_FACTOR_INSERT_SQL,
      EMAIL_FACTOR_STATE_INSERT_SQL,
    ]);
    const values = (sql: string) => db.queries.find((q) => q.text === sql)?.values;
    expect(values(EMAIL_FACTOR_INSERT_SQL)).toEqual([FACTOR, USER, HASH, 2, null]);
    expect(texts(db).at(-1)).toBe("commit");
  });

  it("from the factor page: waits, and its security.factor_added row commits or rolls back with it", async () => {
    const answers = {
      [EMAIL_TICKET_USE_SQL]: [{ user_id: USER }],
      [EMAIL_CONFIRM_LINK_INSERT_SQL]: [{ expires_at: at }],
    };
    const added = factorAdded(() => at.getTime(), USER, "email", FACTOR, uuidv7());
    const ok = recorder(answers);
    await expect(postgresSetupEmailStore(ok.connect).add({ ...newEmail, added })).resolves.toEqual({
      expiresAt: at,
    });
    const values = (sql: string) => ok.queries.find((q) => q.text === sql)?.values;
    expect(values(EMAIL_FACTOR_STATE_INSERT_SQL)).toEqual([STATE, USER, FACTOR, true]);
    expect(texts(ok).slice(-2)).toEqual([
      expect.stringMatching(/^insert into authsec.outbox/),
      "commit",
    ]);
    // The outbox write fails: nothing of the email is kept.
    const failing = recorder(answers);
    const connect = failing.connect;
    failing.connect = async () => {
      const c = await connect();
      return {
        ...c,
        query: (text: string, params?: readonly unknown[]) =>
          text.startsWith("insert into authsec.outbox")
            ? Promise.reject(new Error("outbox down"))
            : c.query(text, params ?? []),
      };
    };
    await expect(
      postgresSetupEmailStore(failing.connect).add({ ...newEmail, added }),
    ).rejects.toThrow();
    expect(texts(failing).at(-1)).toBe("rollback");
    expect(texts(failing)).not.toContain("commit");
  });

  it("a used ticket, or a confirmed email on file, rolls back with nothing written", async () => {
    const used = recorder();
    await expect(postgresSetupEmailStore(used.connect).add(newEmail)).resolves.toBe("used");
    expect(statements(used)).toEqual([EMAIL_TICKET_USE_SQL]);
    expect(texts(used).at(-1)).toBe("rollback");

    const confirmed = recorder({
      [EMAIL_TICKET_USE_SQL]: [{ user_id: USER }],
      [EMAIL_CURRENT_SQL]: [{ id: OLD, confirmed_at: at, confirm_link_id: null }],
    });
    await expect(postgresSetupEmailStore(confirmed.connect).add(newEmail)).resolves.toBe(
      "confirmed",
    );
    expect(statements(confirmed)).toEqual([
      EMAIL_TICKET_USE_SQL,
      EMAIL_CURRENT_SQL,
      EMAIL_WAITING_SQL,
    ]);
    expect(texts(confirmed).at(-1)).toBe("rollback");
  });

  it("a replacement still waiting its 72 hours refuses the next email, nothing written (D-104 item 7)", async () => {
    const db = recorder({
      [EMAIL_TICKET_USE_SQL]: [{ user_id: USER }],
      [EMAIL_CURRENT_SQL]: [{ id: OLD, confirmed_at: at, confirm_link_id: null }],
      [EMAIL_WAITING_SQL]: [{ id: OLD }],
    });
    const added = factorAdded(() => 0, USER, "email", FACTOR, uuidv7(), { counted: true });
    await expect(postgresSetupEmailStore(db.connect).add({ ...newEmail, added })).resolves.toBe(
      "waiting",
    );
    expect(db.queries.find((q) => q.text === EMAIL_WAITING_SQL)?.values).toEqual([USER]);
    expect(texts(db).at(-1)).toBe("rollback");
    expect(texts(db)).not.toContain("commit");
  });

  it("from the factor page, a confirmed email stays beside the new one (D-096 item 7)", async () => {
    const db = recorder({
      [EMAIL_TICKET_USE_SQL]: [{ user_id: USER }],
      [EMAIL_CURRENT_SQL]: [{ id: OLD, confirmed_at: at, confirm_link_id: null }],
      [EMAIL_CONFIRM_LINK_INSERT_SQL]: [{ expires_at: at }],
    });
    const added = factorAdded(() => 0, USER, "email", FACTOR, uuidv7(), { counted: true });
    await expect(postgresSetupEmailStore(db.connect).add({ ...newEmail, added })).resolves.toEqual({
      expiresAt: at,
    });
    expect(statements(db)).not.toContain(EMAIL_REMOVE_UNCONFIRMED_SQL);
    expect(texts(db).at(-1)).toBe("commit");
  });
});

describe("postgresSetupEmailStore.findConfirm and confirm", () => {
  it("finds the confirm link with its email's state, read-only", async () => {
    const row = {
      link_id: LINK,
      user_id: USER,
      expires_at: at,
      used_at: null,
      factor_id: FACTOR,
      confirmed_at: null,
      removed_at: null,
      cancelled_at: null,
    };
    const db = recorder({ [EMAIL_CONFIRM_FIND_SQL]: [row] });
    await expect(postgresSetupEmailStore(db.connect).findConfirm("ef".repeat(32))).resolves.toEqual(
      {
        linkId: LINK,
        userId: USER,
        expiresAt: at,
        usedAt: undefined,
        factorId: FACTOR,
        open: true,
      },
    );
    expect(texts(db)[0]).toMatch(/read only/);
    expect(db.queries.find((q) => q.text === EMAIL_CONFIRM_FIND_SQL)?.values).toEqual([
      "ef".repeat(32),
    ]);
    for (const closed of [{ confirmed_at: at }, { removed_at: at }, { cancelled_at: at }]) {
      const again = recorder({ [EMAIL_CONFIRM_FIND_SQL]: [{ ...row, ...closed }] });
      await expect(
        postgresSetupEmailStore(again.connect).findConfirm("ef".repeat(32)),
      ).resolves.toMatchObject({ open: false });
    }
    await expect(
      postgresSetupEmailStore(recorder().connect).findConfirm("ef".repeat(32)),
    ).resolves.toBeUndefined();
  });

  it("confirms in one transaction: the link used, the email confirmed, counting from now", async () => {
    const db = recorder({
      [EMAIL_CONFIRM_LINK_USE_SQL]: [{ user_id: USER }],
      [EMAIL_CONFIRM_SQL]: [{ id: FACTOR }],
      [EMAIL_COUNTS_NOW_SQL]: [{ id: STATE }],
    });
    await expect(postgresSetupEmailStore(db.connect).confirm(LINK, FACTOR)).resolves.toBe(
      "confirmed",
    );
    expect(statements(db)).toEqual([
      EMAIL_CONFIRM_LINK_USE_SQL,
      EMAIL_CONFIRM_SQL,
      EMAIL_COUNTS_NOW_SQL,
    ]);
    expect(db.queries.find((q) => q.text === EMAIL_CONFIRM_SQL)?.values).toEqual([FACTOR, LINK]);
    expect(texts(db).at(-1)).toBe("commit");
  });

  it("a link no longer live is `used`; an email gone is `gone`: each rolls back", async () => {
    const used = recorder();
    await expect(postgresSetupEmailStore(used.connect).confirm(LINK, FACTOR)).resolves.toBe("used");
    expect(texts(used).at(-1)).toBe("rollback");
    for (const answers of [
      { [EMAIL_CONFIRM_LINK_USE_SQL]: [{ user_id: USER }] },
      { [EMAIL_CONFIRM_LINK_USE_SQL]: [{ user_id: USER }], [EMAIL_CONFIRM_SQL]: [{ id: FACTOR }] },
    ]) {
      const gone = recorder(answers);
      await expect(postgresSetupEmailStore(gone.connect).confirm(LINK, FACTOR)).resolves.toBe(
        "gone",
      );
      expect(texts(gone).at(-1)).toBe("rollback");
    }
  });
});

describe("migration 0016 and pgTAP 16", () => {
  it("pgTAP 16 runs every new statement verbatim as svc_auth_app", () => {
    for (const sql of [
      EMAIL_TICKET_USE_SQL,
      EMAIL_CURRENT_SQL,
      EMAIL_REMOVE_UNCONFIRMED_SQL,
      EMAIL_FACTOR_CANCEL_SQL,
      EMAIL_CONFIRM_LINK_VOID_SQL,
      EMAIL_CONFIRM_LINK_INSERT_SQL,
      EMAIL_FACTOR_INSERT_SQL,
      EMAIL_FACTOR_STATE_INSERT_SQL,
      EMAIL_CONFIRM_FIND_SQL,
      EMAIL_CONFIRM_LINK_USE_SQL,
      EMAIL_CONFIRM_SQL,
      EMAIL_COUNTS_NOW_SQL,
      PASSKEY_TICKET_FIND_SQL,
      PASSKEY_TICKETS_VOID_SQL,
    ]) {
      expect(pgtap16).toContain(`$sql$${sql}$sql$`);
    }
  });

  it("adds the purpose with its limits, the ticket's email use, and confirmation only through a used link", () => {
    expect(migration16).toContain("'unfreeze', 'email_confirm'));");
    expect(migration16).toContain("add constraint secure_links_email_confirm");
    expect(migration16).toContain("expires_at <= created_at + interval '24 hours'");
    expect(migration16).toContain(
      "grant update (email_used_at) on authsec.passkey_tickets to svc_auth_app;",
    );
    expect(migration16).toContain("message = 'authsec: confirmed only through its link'");
    expect(migration16).not.toMatch(/grant update \([^)]*confirm_link_id/);
    expect(migration16).not.toMatch(/create policy|drop policy|disable row level security/);
  });
});

describe("migration 0018 and pgTAP 18 (changing and removing a factor)", () => {
  it("pgTAP 18 runs every new statement verbatim as svc_auth_app", () => {
    for (const sql of [
      PASSKEYS_REMOVE_SQL,
      EMAILS_REMOVE_SQL,
      EMAIL_REMOVED_CANCEL_SQL,
      EMAILS_DROPPABLE_SQL,
      EMAIL_DROPPED_SQL,
      EMAIL_COUNTING_SQL,
      PASSKEYS_COUNTING_SQL,
      EMAIL_WAITING_SQL,
      HOLDER_PIN_FAIL_SQL,
      HOLDER_PIN_FAILURES_SQL,
    ]) {
      expect(pgtap18).toContain(`$sql$${sql}$sql$`);
    }
  });

  it("adds factor_undo (72 hours at most) and its staff-only cause; one waiting email", () => {
    expect(migration18).toContain("'factor_cancel',\n    'factor_undo'));");
    expect(migration18).toContain("expires_at <= created_at + interval '72 hours'");
    expect(migration18).toContain("check (cause in ('not_me', 'factor_cancel', 'factor_undo'))");
    expect(migration18).not.toContain("confirmed_at is not null;");
    expect(migration18).toContain("where removed_at is null and confirmed_at is null;");
    expect(migration18).not.toMatch(/create policy|drop policy|grant |disable row level security/);
  });

  it("removeFactors: passkeys in one statement; emails with their confirm links and waiting factors", async () => {
    const keys = recorder({ [PASSKEYS_REMOVE_SQL]: [{ id: OLD }, { id: FACTOR }] });
    await expect(
      postgresPinStore(keys.connect).transaction((tx) => tx.removeFactors(USER, "passkey")),
    ).resolves.toBe(2);
    expect(statements(keys)).toEqual([PASSKEYS_REMOVE_SQL]);
    const mails = recorder({
      [EMAILS_REMOVE_SQL]: [
        { id: OLD, confirm_link_id: null },
        { id: FACTOR, confirm_link_id: LINK },
      ],
    });
    await expect(
      postgresPinStore(mails.connect).transaction((tx) => tx.removeFactors(USER, "email")),
    ).resolves.toBe(2);
    expect(mails.queries.filter((q) => !/^(begin|commit|select set_config)/.test(q.text))).toEqual([
      { text: EMAILS_REMOVE_SQL, values: [USER] },
      { text: EMAIL_REMOVED_CANCEL_SQL, values: [OLD] },
      { text: LINK_VOID_SQL, values: [LINK] },
      { text: EMAIL_REMOVED_CANCEL_SQL, values: [FACTOR] },
    ]);
  });
});
