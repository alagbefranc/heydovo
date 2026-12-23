import { describe, expect, it, vi } from "vitest";

import * as db from "../src/db";
import { actorValues, clientErrorListener, postgresStore, postgresTx, withActor } from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import pgtap from "../../../infra/db/tests/48_admin.sql?raw";

/** A connection that records every statement and answers from `answers` (by exact text). */
function recorder(answers: Record<string, unknown[]> = {}, fail?: string) {
  const queries: { text: string; values: readonly unknown[] }[] = [];
  let ended = 0;
  const connection: Connection = {
    query(text, values) {
      queries.push({ text, values });
      if (text === fail) return Promise.reject(Object.assign(new Error("boom"), { code: "40001" }));
      return Promise.resolve({ rows: answers[text] ?? [] });
    },
    end() {
      ended += 1;
      return Promise.resolve();
    },
  };
  return { queries, connection, connect: () => Promise.resolve(connection), ended: () => ended };
}

const STATEMENTS = Object.entries(db as Record<string, unknown>).filter(
  (entry): entry is [string, string] => entry[0].endsWith("_SQL") && typeof entry[1] === "string",
);
const STAFF = {
  kind: "staff",
  id: "00000000-0000-4000-8000-000000000001",
  role: "support",
} as const;
const AUDIT = {
  actor: { kind: "staff" as const, id: STAFF.id },
  action: "review_item.assigned",
  targetType: "review_item",
  targetId: "x",
  correlationId: "y",
  at: new Date(0),
};

describe("the data module", () => {
  it("pgTAP 48 runs every statement verbatim as svc_admin_app", () => {
    expect(STATEMENTS.length).toBeGreaterThanOrEqual(18);
    for (const [name, sql] of STATEMENTS) {
      expect(pgtap.includes(`('${name}', $sql$${sql}$sql$)`), name).toBe(true);
      // Declared in the test file, and used by at least one of its assertions.
      expect(
        pgtap.split(`pg_temp.s('${name}')`).length + pgtap.split(`has_key('${name}'`).length,
        name,
      ).toBeGreaterThan(2);
    }
  });

  it("the sdk's prune is the statement pgTAP runs", async () => {
    const r = recorder();
    await postgresTx(r.connection, { kind: "system" }).pruneEvents(1);
    const normal = (text: string) => text.replace(/\s+/g, " ").trim();
    expect(normal(pgtap)).toContain(normal(r.queries[0]?.text ?? "none"));
  });

  it("sets the whole context for each kind of actor, and nothing it does not have", () => {
    expect(actorValues(STAFF)).toEqual(["staff", STAFF.id, "", "", "", "support"]);
    expect(actorValues({ kind: "system" })).toEqual(["system", "", "", "", "", ""]);
  });

  it("runs each unit of work in one transaction with the actor set locally, then ends it", async () => {
    const r = recorder();
    await withActor(r.connect, STAFF, () => Promise.resolve(), "write");
    expect(r.queries.map((q) => q.text)).toEqual([
      "begin transaction read write",
      db.SET_ACTOR_SQL,
      "commit",
    ]);
    expect(r.ended()).toBe(1);
    const s = recorder();
    await withActor(s.connect, { kind: "system" }, () => Promise.resolve());
    expect(s.queries[0]?.text).toBe("begin transaction read only");
  });

  it("rolls back and still ends the connection when the work fails", async () => {
    const r = recorder({}, db.SETTINGS_SQL);
    await expect(
      postgresStore(r.connect).tx({ kind: "system" }, (tx) => tx.settings()),
    ).rejects.toThrow("boom");
    expect(r.queries.at(-1)?.text).toBe("rollback");
    expect(r.ended()).toBe(1);
  });

  it("writes the audit line alone as system, for the staff member, and gives their role back", async () => {
    const r = recorder();
    await postgresTx(r.connection, STAFF).audit(AUDIT);
    expect(r.queries.map((q) => [q.text, ...q.values.slice(0, 2), q.values[5]])).toEqual([
      ["savepoint audit_as_system", undefined],
      // Whose change it is stays set: the database takes no line in another's name.
      [db.SET_ACTOR_SQL, "system", STAFF.id, ""],
      [db.AUDIT_INSERT_SQL, expect.any(String), "staff", "x"],
      [db.SET_ACTOR_SQL, "staff", STAFF.id, "support"],
      ["release savepoint audit_as_system", undefined],
    ]);
  });

  it("an audit line that fails takes the savepoint back, role included, and is thrown", async () => {
    const r = recorder({}, db.AUDIT_INSERT_SQL);
    await expect(postgresTx(r.connection, STAFF).audit(AUDIT)).rejects.toThrow("boom");
    expect(r.queries.at(-1)?.text).toBe("rollback to savepoint audit_as_system");
  });

  it("our own work needs no savepoint to write it", async () => {
    const r = recorder();
    await postgresTx(r.connection, { kind: "system" }).audit(AUDIT);
    expect(r.queries.map((q) => q.text)).toEqual([db.AUDIT_INSERT_SQL]);
  });

  it("a malformed row is refused", async () => {
    const r = recorder({ [db.ITEM_LOCK_SQL]: [{ id: "not-a-uuid" }] });
    await expect(
      postgresTx(r.connection, { kind: "system" }).itemForUpdate(uuidv7()),
    ).rejects.toThrow();
  });

  it("a key stored meanwhile (the lock's backstop) is IDEMPOTENCY_KEY_REUSED", async () => {
    const taken: Connection = {
      query: () => Promise.reject(Object.assign(new Error("dup"), { code: "23505" })),
      end: () => Promise.resolve(),
    };
    await expect(
      postgresTx(taken, STAFF).putKeyed(STAFF.id, "assignReviewItem", "k", {
        requestHash: "a".repeat(64),
        response: {},
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });
});

describe("the Hyperdrive client's error listener", () => {
  const capture = () => {
    const lines: string[] = [];
    const log = createLogger({
      service: "admin-service",
      correlationId: uuidv7(),
      sink: (line) => lines.push(line),
    });
    return { lines, log };
  };

  it("warns with the SQLSTATE and the error's type only, never its message", () => {
    const { lines, log } = capture();
    const onError = clientErrorListener(log, () => false);
    onError(Object.assign(new Error("password failed for svc_x at 10.0.0.1"), { code: "28P01" }));
    onError(Object.assign(new Error("x"), { name: "Error at 10.0.0.1", code: "EPIPE" }));
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      level: "warn",
      message: "db_client_error",
      sqlState: "28P01",
      errorType: "Error",
    });
    expect(JSON.parse(lines[1] ?? "{}")).toMatchObject({ errorType: "unknown" });
    expect(JSON.parse(lines[1] ?? "{}")).not.toHaveProperty("sqlState");
    expect(lines.join("\n")).not.toMatch(/password|10\.0\.0\.1/);
  });

  it("stays quiet once the client was ended (pg-cloudflare reports the closed socket)", () => {
    const { lines, log } = capture();
    clientErrorListener(log, () => true)(new TypeError("This socket has been closed."));
    expect(lines).toEqual([]);
  });
});

it("a logger never writes a review item's subject, reason or resolution", () => {
  const sink = vi.fn();
  createLogger({ service: "admin-service", correlationId: "c", sink }).info("x", {
    subjectId: "+15005550006",
    reason: "words",
    nested: { resolution: "words" },
    itemId: "kept",
  });
  const line = String(sink.mock.calls[0]?.[0]);
  expect(line).not.toMatch(/5005550006|words/);
  expect(line).toContain("kept");
});
