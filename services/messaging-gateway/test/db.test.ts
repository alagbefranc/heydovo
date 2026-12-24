import { describe, expect, it } from "vitest";

import * as db from "../src/db";
import { postgresRelayStore, postgresStore } from "../src/db";
import type { Connection } from "../src/db";
import { createLogger } from "../src/lib/logger";
import pgtap from "../../../infra/db/tests/21_messaging_inbound.sql?raw";
import pgtap22 from "../../../infra/db/tests/22_messaging_sending.sql?raw";
import pgtap23 from "../../../infra/db/tests/23_messaging_relay.sql?raw";
import pgtap24 from "../../../infra/db/tests/24_messaging_retention.sql?raw";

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
  it("pgTAP 21 to 24 run every statement verbatim as svc_messaging_app", () => {
    expect(STATEMENTS.length).toBe(40);
    for (const [name, sql] of STATEMENTS) {
      const quoted = `$sql$${sql}$sql$`;
      expect(
        pgtap.includes(quoted) ||
          pgtap22.includes(quoted) ||
          pgtap23.includes(quoted) ||
          pgtap24.includes(quoted),
        name,
      ).toBe(true);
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

  it("the relay store: one transaction as system per call, bigint text read as numbers", async () => {
    const r = recorder({
      [db.RELAY_KILL_SWITCH_SQL]: [{ key: "kill_switch" }],
      [db.RELAY_RESERVE_SQL]: [{ turns: 3, tokens: 120 }],
      [db.RELAY_DAY_SPEND_SQL]: [{ micro_usd: "4000", estimated_usd: "700" }],
      [db.RELAY_SETTLE_SQL]: [{ micro_usd: "5000" }],
      [db.RELAY_MONTH_SQL]: [{ micro_usd: "9000" }],
      [db.RELAY_FLAG_SQL]: [],
    });
    const store = postgresRelayStore(r.connect);
    const hash = "a".repeat(64);
    expect(await store.killSwitchOn()).toBe(true);
    expect(await store.reserveTurn(hash, "2026-12-03", "relay-key-0001", 40, 60_000)).toBe(120);
    expect(await store.daySpend("2026-12-03")).toEqual({ reported: 4000, estimated: 700 });
    await store.hold(hash, "2026-12-03", 3012, 1000);
    expect(
      await store.settle(hash, "2026-12-03", -2900, 70, -1000, "2026-12-01", "2027-01-01"),
    ).toEqual({ day: 5000, month: 9000 });
    expect(await store.setFlag("kill_switch", new Date(0), "global_ceiling")).toBe(false);
    const texts = r.queries.map((q) => q.text);
    expect(texts.filter((t) => t === "begin transaction read write")).toHaveLength(6);
    expect(r.ended()).toBe(6);
    // What a call may cost is held as an estimate, then corrected.
    expect(r.queries.find((q) => q.text === db.RELAY_SPEND_ADD_SQL)?.values).toEqual([
      "2026-12-03",
      0,
      1000,
    ]);
    const at = texts.indexOf(db.RELAY_TOKENS_SQL);
    expect(texts.slice(at, at + 3)).toEqual([
      db.RELAY_TOKENS_SQL,
      db.RELAY_SPEND_ADD_SQL,
      "commit",
    ]);
    const settled = texts.indexOf(db.RELAY_SETTLE_SQL);
    expect(texts.slice(settled - 1, settled + 3)).toEqual([
      db.RELAY_TOKENS_SQL,
      db.RELAY_SETTLE_SQL,
      db.RELAY_MONTH_SQL,
      "commit",
    ]);
    expect(r.queries[settled]?.values).toEqual(["2026-12-03", 70, -1000]);
    expect(r.queries.find((q) => q.text === db.RELAY_RESERVE_SQL)?.values).toEqual([
      hash,
      "2026-12-03",
      "relay-key-0001",
      40,
      60_000,
    ]);
  });

  it("erasure: the number's rows in one transaction, the Telnyx ids and counts read back", async () => {
    const r = recorder({
      [db.ERASE_INBOUND_SQL]: [{ provider_message_id: "tx-1" }, { provider_message_id: "tx-2" }],
      [db.ERASE_OUTBOUND_SQL]: [{ id: ROW.id }],
      [db.ERASE_CONTACT_SQL]: [{ phone_e164: ROW.fromE164 }],
      [db.ERASE_RELAY_USAGE_SQL]: [{ day: "2026-12-03" }, { day: "2026-12-02" }],
      [db.INBOUND_FROM_SQL]: [{ provider_message_id: "tx-1", media_pending: false }],
      [db.ERASE_OUTBOX_SQL]: [{ id: ROW.id }],
    });
    const closedAt = new Date(0);
    const store = postgresStore(r.connect);
    const hash = "a".repeat(64);
    expect(await store.tx((tx) => tx.inboundFrom(ROW.fromE164, closedAt))).toEqual([
      { providerMessageId: "tx-1", mediaPending: false },
    ]);
    expect(
      await store.tx((tx) =>
        tx.eraseNumber(ROW.fromE164, hash, {
          closedAt,
          outboundUntil: new Date(86_400_000),
        }),
      ),
    ).toEqual({
      inbound: 2,
      inboundIds: ["tx-1", "tx-2"],
      outbound: 1,
      contacts: 1,
      relayUsage: 2,
      outbox: 1,
    });
    const texts = r.queries.map((q) => q.text);
    const at = texts.indexOf(db.ERASE_INBOUND_SQL);
    expect(texts.slice(at, at + 6)).toEqual([
      db.ERASE_INBOUND_SQL,
      db.ERASE_OUTBOUND_SQL,
      db.ERASE_CONTACT_SQL,
      db.ERASE_RELAY_USAGE_SQL,
      db.ERASE_OUTBOX_SQL,
      "commit",
    ]);
    const values = (text: string) => r.queries.find((q) => q.text === text)?.values;
    // Every erase is bounded by the closing (High 1 of the review).
    expect(values(db.INBOUND_FROM_SQL)).toEqual([ROW.fromE164, closedAt]);
    expect(values(db.ERASE_INBOUND_SQL)).toEqual([ROW.fromE164, closedAt]);
    expect(values(db.ERASE_OUTBOUND_SQL)).toEqual([ROW.fromE164, new Date(86_400_000)]);
    expect(values(db.ERASE_CONTACT_SQL)).toEqual([ROW.fromE164, closedAt]);
    expect(values(db.ERASE_RELAY_USAGE_SQL)).toEqual([hash, "1970-01-01"]);
    expect(values(db.ERASE_OUTBOX_SQL)).toEqual([ROW.fromE164, closedAt, ["tx-1", "tx-2"]]);
    // Never the opt-outs.
    expect(texts.some((t) => t.includes("opt_outs"))).toBe(false);
  });

  it("retention: bounded statements with their cutoffs and limits", async () => {
    const r = recorder({
      [db.RETAIN_INBOUND_SELECT_SQL]: [{ provider_message_id: "tx-1" }],
      [db.RETAIN_INBOUND_DELETE_SQL]: [{ provider_message_id: "tx-1" }],
      [db.RETAIN_OUTBOUND_SQL]: [{ id: ROW.id }],
      [db.RETAIN_CONTACTS_SQL]: [],
      [db.RETAIN_RELAY_USAGE_SQL]: [{ day: "2026-01-01" }],
    });
    const store = postgresStore(r.connect);
    const before = new Date(0);
    expect(await store.tx((tx) => tx.oldInbound(before, 100))).toEqual(["tx-1"]);
    expect(await store.tx((tx) => tx.deleteInbound(["tx-1"], before))).toBe(1);
    expect(await store.tx((tx) => tx.deleteOldOutbound(before, 1000))).toBe(1);
    expect(await store.tx((tx) => tx.deleteOldContacts(before, 1000))).toBe(0);
    expect(await store.tx((tx) => tx.deleteOldRelayUsage("2026-11-03", 1000))).toBe(1);
    const values = (text: string) => r.queries.find((q) => q.text === text)?.values;
    expect(values(db.RETAIN_INBOUND_SELECT_SQL)).toEqual([before, 100]);
    expect(values(db.RETAIN_INBOUND_DELETE_SQL)).toEqual([["tx-1"], before]);
    expect(values(db.RETAIN_OUTBOUND_SQL)).toEqual([before, 1000]);
    expect(values(db.RETAIN_CONTACTS_SQL)).toEqual([before, 1000]);
    expect(values(db.RETAIN_RELAY_USAGE_SQL)).toEqual(["2026-11-03", 1000]);
  });
});

describe("the Hyperdrive client's error listener", () => {
  const capture = () => {
    const lines: string[] = [];
    const log = createLogger({
      service: "messaging-gateway",
      correlationId: "c",
      sink: (line) => lines.push(line),
    });
    return { lines, log };
  };

  it("warns with the SQLSTATE and the error's type only, never its message", () => {
    const { lines, log } = capture();
    const onError = db.clientErrorListener(log, () => false);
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
    db.clientErrorListener(log, () => true)(new TypeError("This socket has been closed."));
    expect(lines).toEqual([]);
  });
});
