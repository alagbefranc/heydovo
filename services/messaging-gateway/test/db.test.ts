import { describe, expect, it } from "vitest";

import * as db from "../src/db";
import { postgresStore } from "../src/db";
import type { Connection } from "../src/db";
import pgtap from "../../../infra/db/tests/21_messaging_inbound.sql?raw";
import pgtap22 from "../../../infra/db/tests/22_messaging_sending.sql?raw";

interface Recorded {
  text: string;
  values: readonly unknown[];
}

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

const ROW = {
  id: "00000000-0000-7000-8000-000000000001",
  providerMessageId: "tx-1",
  fromE164: "+12045550123",
  channel: "sms" as const,
  type: "text" as const,
  textRedacted: "hi",
  redactionKinds: [],
  mediaKeys: [],
  mediaPending: false,
  receivedAt: new Date(0),
};

describe("the data module", () => {
  it("pgTAP 21 and 22 run every statement verbatim as svc_messaging_app", () => {
    expect(STATEMENTS.length).toBe(18);
    for (const [name, sql] of STATEMENTS) {
      const quoted = `$sql$${sql}$sql$`;
      expect(pgtap.includes(quoted) || pgtap22.includes(quoted), name).toBe(true);
    }
    // The inbound insert changed with 0022: both files run its current text.
    expect(pgtap22.includes(`$sql$${db.INBOUND_INSERT_SQL}$sql$`)).toBe(true);
  });

  it("runs each unit of work in one transaction as system, then ends the connection", async () => {
    const r = recorder({ [db.INBOUND_INSERT_SQL]: [{ id: ROW.id }] });
    const stored = await postgresStore(r.connect).tx((tx) => tx.insertInbound(ROW));
    expect(stored).toBe(true);
    expect(r.queries.map((q) => q.text)).toEqual([
      "begin transaction read write",
      db.SET_ACTOR_SQL,
      db.INBOUND_INSERT_SQL,
      "commit",
    ]);
    expect(r.queries[1]?.values).toEqual(["system", ""]);
    expect(r.queries[2]?.values).toEqual([
      ROW.id,
      "tx-1",
      "+12045550123",
      "sms",
      "text",
      null,
      "hi",
      [],
      null,
      ROW.receivedAt,
      [],
      false,
    ]);
    expect(r.ended()).toBe(1);
  });

  it("reads a duplicate, a repeated opt-out and an opt-in of a number not opted out as false", async () => {
    const r = recorder();
    const store = postgresStore(r.connect);
    expect(await store.tx((tx) => tx.insertInbound(ROW))).toBe(false);
    expect(await store.tx((tx) => tx.optOut("a".repeat(64), "STOP", new Date(0)))).toBe(false);
    expect(await store.tx((tx) => tx.optIn("a".repeat(64)))).toBe(false);
  });

  it("rolls back and still ends the connection when the work fails", async () => {
    const r = recorder({}, db.OPT_OUT_INSERT_SQL);
    await expect(
      postgresStore(r.connect).tx((tx) => tx.optOut("a".repeat(64), "STOP", new Date(0))),
    ).rejects.toThrow("boom");
    expect(r.queries.at(-1)?.text).toBe("rollback");
    expect(r.ended()).toBe(1);
  });

  it("writes events to messaging.outbox in the same transaction", async () => {
    const r = recorder();
    await postgresStore(r.connect).tx((tx) =>
      tx.writeEvent({ id: ROW.id, type: "messaging.opted_out" } as never),
    );
    expect(r.queries[2]?.text).toContain("insert into messaging.outbox");
  });
});
