import { describe, expect, it } from "vitest";

import * as db from "../src/db";
import { postgresStore, postgresTx, withActor } from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import pgtap from "../../../infra/db/tests/27_catalogue.sql?raw";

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
  it("pgTAP 25 runs every statement verbatim as svc_catalogue_app", () => {
    expect(STATEMENTS.length).toBe(40);
    for (const [name, sql] of STATEMENTS) {
      expect(pgtap.includes(`$sql$${sql}$sql$`), name).toBe(true);
    }
  });

  it("sets each actor's context locally in one transaction, then ends the connection", async () => {
    const vendorId = uuidv7();
    const r = recorder();
    await withActor(
      r.connect,
      { kind: "vendor", vendorId, role: "manager", status: "approved" },
      () => Promise.resolve(),
      "write",
    );
    expect(r.queries).toEqual([
      { text: "begin transaction read write", values: [] },
      { text: db.SET_ACTOR_SQL, values: ["vendor", "", vendorId, "manager", "approved"] },
      { text: "commit", values: [] },
    ]);
    const s = recorder();
    await withActor(s.connect, { kind: "user" }, () => Promise.resolve());
    expect(s.queries[0]?.text).toBe("begin transaction read only");
    expect(s.queries[1]?.values).toEqual(["user", "", "", "", ""]);
    expect(r.ended() + s.ended()).toBe(2);
  });

  it("rolls back and still ends the connection when the work fails", async () => {
    const r = recorder({}, db.QUOTE_SQL);
    await expect(
      postgresStore(r.connect).tx({ kind: "system" }, (tx) => tx.quote(uuidv7())),
    ).rejects.toThrow("boom");
    expect(r.queries.at(-1)?.text).toBe("rollback");
    expect(r.ended()).toBe(1);
  });

  it("passes the search words and a vector only as parameters", async () => {
    const r = recorder();
    const tx = postgresTx(await r.connect());
    await tx.searchProductsText([uuidv7()], "garri'); drop table x; --", 5);
    await tx.searchProductsVector([uuidv7()], "m", [0.5, 1], 5);
    expect(r.queries[0]?.values[1]).toBe("garri'); drop table x; --");
    expect(r.queries[0]?.text).not.toContain("garri");
    expect(r.queries[1]?.values[2]).toBe("[0.5,1]");
  });

  it("a key already taken is IDEMPOTENCY_KEY_REUSED", async () => {
    const r = recorder();
    const tx = postgresTx(await r.connect());
    await expect(
      tx.putKeyed(
        "acceptQuote",
        "k",
        { userId: uuidv7() },
        { requestHash: "0".repeat(64), response: {} },
      ),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });
});
