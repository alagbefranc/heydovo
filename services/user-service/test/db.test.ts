import { describe, expect, it } from "vitest";

import * as db from "../src/db";
import { postgresStore, postgresTx, withActor } from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import pgtap from "../../../infra/db/tests/19_users.sql?raw";

interface Recorded {
  text: string;
  values: readonly unknown[];
}

/** A connection that records every statement and answers from `answers` (by exact text). */
function recorder(answers: Record<string, unknown[]> = {}, fail?: string) {
  const queries: Recorded[] = [];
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
  return { queries, connect: () => Promise.resolve(connection), ended: () => ended };
}

const STATEMENTS = Object.entries(db as Record<string, unknown>).filter(
  (entry): entry is [string, string] => entry[0].endsWith("_SQL") && typeof entry[1] === "string",
);

describe("the data module", () => {
  it("pgTAP 19 runs every statement verbatim as svc_user_app", () => {
    expect(STATEMENTS.length).toBeGreaterThan(30);
    for (const [name, sql] of STATEMENTS) {
      expect(pgtap.includes(`$sql$${sql}$sql$`), name).toBe(true);
    }
  });

  it("runs each unit of work in one transaction with the actor set locally, then ends it", async () => {
    const r = recorder();
    const userId = uuidv7();
    await withActor(r.connect, { kind: "user", userId }, () => Promise.resolve(), "write");
    expect(r.queries).toEqual([
      { text: "begin transaction read write", values: [] },
      { text: db.SET_ACTOR_SQL, values: ["user", userId] },
      { text: "commit", values: [] },
    ]);
    const s = recorder();
    await withActor(s.connect, { kind: "system" }, () => Promise.resolve());
    expect(s.queries.map((q) => q.values)).toEqual([[], ["system", ""], []]);
    expect(s.queries[0]?.text).toBe("begin transaction read only");
    expect(r.ended() + s.ended()).toBe(2);
  });

  it("rolls back and still ends the connection when the work fails", async () => {
    const r = recorder({}, db.USER_SQL);
    await expect(
      postgresStore(r.connect).tx({ kind: "system" }, (tx) => tx.user(uuidv7())),
    ).rejects.toThrow("boom");
    expect(r.queries.at(-1)?.text).toBe("rollback");
    expect(r.ended()).toBe(1);
  });

  it("passes a point as longitude then latitude, and reads it back by name", async () => {
    const r = recorder();
    const tx = postgresTx(await r.connect());
    const at = new Date("2026-12-03T12:00:00.000Z");
    await tx.insertAddress({
      id: uuidv7(),
      userId: uuidv7(),
      line1: "100 Main St",
      city: "Winnipeg",
      province: "MB",
      postalCode: "R3C 1A1",
      lat: 49.8951,
      lng: -97.1384,
      isDefault: false,
      createdAt: at,
    });
    const values = r.queries[0]?.values ?? [];
    expect(values.slice(8, 10)).toEqual([-97.1384, 49.8951]);
    expect(values.at(-1)).toBe(at.toISOString());
  });

  it("a key someone else holds is IDEMPOTENCY_KEY_REUSED; a malformed row is refused", async () => {
    const r = recorder();
    const tx = postgresTx(await r.connect());
    await expect(
      tx.putKeyed("updateProfile", "key-12345678", undefined, {
        requestHash: "a".repeat(64),
        response: {},
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    const bad = recorder({ [db.USER_SQL]: [{ id: "not-a-uuid" }] });
    await expect(postgresTx(await bad.connect()).user(uuidv7())).rejects.toThrow();
  });

  it("erases this service's own part, never the users row or the consents", async () => {
    const r = recorder();
    const userId = uuidv7();
    await postgresTx(await r.connect()).eraseOwnPart(userId);
    expect(r.queries.map((q) => q.text)).toEqual([
      db.ERASE_BSUIDS_SQL,
      db.ERASE_ADDRESSES_SQL,
      db.ERASE_EMAILS_SQL,
      db.ERASE_WAITLIST_SQL,
      db.ERASE_KEYED_SQL,
    ]);
    expect(r.queries.every((q) => q.values[0] === userId)).toBe(true);
    expect(r.queries.map((q) => q.text).join("\n")).not.toMatch(/users\.users|users\.consents/);
  });
});

describe("the client's error listener", () => {
  it("stays quiet once ended, and warns with the SQLSTATE and type only before that", () => {
    const lines: string[] = [];
    const log = createLogger({
      service: "user-service",
      correlationId: uuidv7(),
      sink: (l) => lines.push(l),
    });
    // pg-cloudflare reports the closed socket after end() (found by test/integration).
    db.clientErrorListener(log, () => true)(new TypeError("This socket has been closed."));
    expect(lines).toEqual([]);
    db.clientErrorListener(
      log,
      () => false,
    )(
      Object.assign(new Error("password authentication failed for svc_x at 10.0.0.1"), {
        code: "28P01",
      }),
    );
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      level: "warn",
      message: "db_client_error",
      sqlState: "28P01",
      errorType: "Error",
    });
    expect(lines.join("\n")).not.toMatch(/password|10\.0\.0\.1/);
  });
});
