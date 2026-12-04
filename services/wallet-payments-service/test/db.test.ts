import { describe, expect, it } from "vitest";

import * as db from "../src/db";
import { withActor } from "../src/db";
import type { Connection } from "../src/db";
import pgtap from "../../../infra/db/tests/28_wallet.sql?raw";

interface Recorded {
  text: string;
  values: readonly unknown[];
}

/** A connection that records every statement; `fail` makes that text reject. */
function recorder(fail?: string) {
  const queries: Recorded[] = [];
  let ended = 0;
  const connection: Connection = {
    query(text, values) {
      queries.push({ text, values });
      if (text === fail) return Promise.reject(Object.assign(new Error("boom"), { code: "40001" }));
      return Promise.resolve({ rows: [] });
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
  it("pgTAP 28 runs every statement verbatim as svc_wallet_app", () => {
    expect(STATEMENTS.length).toBeGreaterThan(50);
    for (const [name, sql] of STATEMENTS) {
      expect(pgtap.includes(`$sql$${sql}$sql$`), name).toBe(true);
    }
  });

  it("runs each unit of work in one transaction with the actor set locally, then ends it", async () => {
    const r = recorder();
    const vendorId = "0193a000-0000-7000-8000-000000000201";
    await withActor(
      r.connect,
      { kind: "vendor", vendorId, role: "owner", status: "approved" },
      () => Promise.resolve(),
    );
    expect(r.queries).toEqual([
      { text: "begin transaction read only", values: [] },
      { text: db.SET_ACTOR_SQL, values: ["vendor", vendorId, "owner", "approved"] },
      { text: "commit", values: [] },
    ]);
    const s = recorder();
    await withActor(s.connect, { kind: "system" }, () => Promise.resolve(), "write");
    expect(s.queries.map((q) => q.values)).toEqual([[], ["system", "", "", ""], []]);
    expect(s.queries[0]?.text).toBe("begin transaction read write");
    expect(r.ended() + s.ended()).toBe(2);
  });

  it("rolls back and still ends the connection when the work fails", async () => {
    const r = recorder("select 1");
    await expect(
      withActor(r.connect, { kind: "system" }, (q) => q.query("select 1", []), "write"),
    ).rejects.toMatchObject({ code: "40001" });
    expect(r.queries.map((q) => q.text).at(-1)).toBe("rollback");
    expect(r.ended()).toBe(1);
  });
});
