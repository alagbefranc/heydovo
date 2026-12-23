import { postgresProcessed } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import * as db from "../src/db";
import { asSystem, clientErrorListener, sqlDb } from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import * as metrics from "../src/metrics";
import pgtap from "../../../infra/db/tests/49_analytics.sql?raw";

/** A connection that records every statement and answers with no rows. */
function recorder(fail?: string) {
  const queries: { text: string; values: readonly unknown[] }[] = [];
  let ended = 0;
  const connection: Connection = {
    query(text, values) {
      queries.push({ text, values });
      if (text === fail) return Promise.reject(new Error("boom"));
      return Promise.resolve({ rows: [] });
    },
    end() {
      ended += 1;
      return Promise.resolve();
    },
  };
  return { queries, connect: () => Promise.resolve(connection), ended: () => ended };
}

const STATEMENTS = Object.entries({ ...db, ...metrics } as Record<string, unknown>).filter(
  (entry): entry is [string, string] => entry[0].endsWith("_SQL") && typeof entry[1] === "string",
);

describe("the data module", () => {
  it("pgTAP 49 runs every statement verbatim as svc_analytics_app", () => {
    expect(STATEMENTS.length).toBeGreaterThan(20);
    for (const [name, sql] of STATEMENTS) {
      expect(pgtap.includes(`$sql$${sql}$sql$`), name).toBe(true);
    }
  });

  it("pgTAP 49 prunes the handled event ids with the sdk's own statement", async () => {
    const seen: string[] = [];
    await postgresProcessed("analytics").prune(
      { query: (text) => (seen.push(text), Promise.resolve([])) },
      1,
    );
    expect(pgtap.includes(`$sql$${String(seen[0])}$sql$`)).toBe(true);
  });

  it("runs each unit of work in one transaction as the system, then ends it", async () => {
    const r = recorder();
    await asSystem(r.connect, () => Promise.resolve(), "write");
    expect(r.queries.map((q) => q.text)).toEqual([
      "begin transaction read write",
      db.SET_ACTOR_SQL,
      "commit",
    ]);
    const reading = recorder();
    await asSystem(reading.connect, () => Promise.resolve());
    expect(reading.queries[0]?.text).toBe("begin transaction read only");
    expect(r.ended() + reading.ended()).toBe(2);
  });

  it("rolls back and still ends the connection when the work fails", async () => {
    const r = recorder("select 1");
    await expect(sqlDb(r.connect).transaction((tx) => tx.query("select 1"))).rejects.toThrow(
      "boom",
    );
    expect(r.queries.at(-1)?.text).toBe("rollback");
    expect(r.ended()).toBe(1);
  });

  it("logs a lost connection by its code only, and nothing once it was ended", () => {
    const lines: string[] = [];
    const log = createLogger({
      service: "test",
      correlationId: uuidv7(),
      sink: (line) => lines.push(line),
    });
    let ended = false;
    const listener = clientErrorListener(log, () => ended);
    listener(Object.assign(new Error("terminating connection on db.internal"), { code: "57P01" }));
    ended = true;
    listener(new Error("socket closed"));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      message: "db_client_error",
      sqlState: "57P01",
    });
    expect(lines[0]).not.toContain("db.internal");
  });
});
