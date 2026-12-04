import { describe, expect, it } from "vitest";

import * as db from "../src/db";
import { actorValues, postgresStore, postgresTx, withActor } from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import pgtap from "../../../infra/db/tests/30_reviews.sql?raw";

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
  return { queries, connect: () => Promise.resolve(connection), ended: () => ended };
}

const STATEMENTS = Object.entries(db as Record<string, unknown>).filter(
  (entry): entry is [string, string] => entry[0].endsWith("_SQL") && typeof entry[1] === "string",
);

describe("the data module", () => {
  it("pgTAP 30 runs every statement verbatim as svc_reviews_app", () => {
    expect(STATEMENTS.length).toBeGreaterThan(35);
    for (const [name, sql] of STATEMENTS) {
      expect(pgtap.includes(`$sql$${sql}$sql$`), name).toBe(true);
    }
  });

  it("sets the whole context for each kind of actor, and nothing it does not have", () => {
    const id = uuidv7();
    expect(actorValues({ kind: "user", userId: id })).toEqual(["user", id, "", "", "", ""]);
    expect(
      actorValues({ kind: "vendor", vendorId: id, role: "owner", status: "approved" }),
    ).toEqual(["vendor", "", id, "owner", "approved", ""]);
    expect(actorValues({ kind: "staff", role: "support" })).toEqual([
      "staff",
      "",
      "",
      "",
      "",
      "support",
    ]);
    expect(actorValues({ kind: "system" })).toEqual(["system", "", "", "", "", ""]);
  });

  it("runs each unit of work in one transaction with the actor set locally, then ends it", async () => {
    const r = recorder();
    const userId = uuidv7();
    await withActor(r.connect, { kind: "user", userId }, () => Promise.resolve(), "write");
    expect(r.queries.map((q) => q.text)).toEqual([
      "begin transaction read write",
      db.SET_ACTOR_SQL,
      "commit",
    ]);
    expect(r.queries[1]?.values).toEqual(["user", userId, "", "", "", ""]);
    const s = recorder();
    await withActor(s.connect, { kind: "system" }, () => Promise.resolve());
    expect(s.queries[0]?.text).toBe("begin transaction read only");
    expect(r.ended() + s.ended()).toBe(2);
  });

  it("rolls back and still ends the connection when the work fails", async () => {
    const r = recorder({}, db.REF_SQL);
    await expect(
      postgresStore(r.connect).tx({ kind: "system" }, (tx) => tx.ref("order", uuidv7())),
    ).rejects.toThrow("boom");
    expect(r.queries.at(-1)?.text).toBe("rollback");
    expect(r.ended()).toBe(1);
  });

  it("a key someone else holds is IDEMPOTENCY_KEY_REUSED; a malformed row is refused", async () => {
    const r = recorder();
    const tx = postgresTx(await r.connect());
    await expect(
      tx.putKeyed(
        "createReview",
        "key-12345678",
        {},
        { requestHash: "a".repeat(64), response: {} },
      ),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    const bad = recorder({ [db.REVIEW_SQL]: [{ id: "not-a-uuid" }] });
    await expect(postgresTx(await bad.connect()).review(uuidv7())).rejects.toThrow();
  });

  it("reads a review and a dispute row back into their shapes", async () => {
    const id = uuidv7();
    const at = "2026-12-02T12:00:00.000Z";
    const r = recorder({
      [db.REVIEW_SQL]: [
        {
          id,
          ref_type: "order",
          ref_id: id,
          ref: "D12345",
          user_id: null,
          vendor_id: id,
          rating: 4,
          text: null,
          lang: "fr",
          status: "published",
          hidden_by: null,
          hidden_reason: null,
          vendor_reply: "Merci",
          vendor_reply_held: false,
          vendor_replied_at: at,
          replied_by: id,
          created_at: at,
        },
      ],
      [db.DISPUTE_SQL]: [
        {
          id,
          ref_type: "booking",
          ref_id: id,
          user_id: id,
          vendor_id: id,
          reason: "no_show",
          description: "x",
          evidence_keys: ["ev/a.jpg"],
          status: "resolved",
          outcome: "full_refund",
          refund_cents: "1200",
          liable: "vendor",
          resolved_by: id,
          resolution_note: "n",
          approval_count: 1,
          vendor_due_at: at,
          sla_due_at: at,
          vendor_lapsed_at: null,
          sla_flagged_at: null,
          created_at: at,
          updated_at: at,
          resolved_at: at,
          evidence_erased_at: null,
        },
      ],
    });
    const tx = postgresTx(await r.connect());
    expect(await tx.review(id)).toMatchObject({
      userId: undefined,
      vendorReply: "Merci",
      rating: 4,
    });
    expect(await tx.dispute(id)).toMatchObject({ refundCents: 1200, outcome: "full_refund" });
  });

  it("erases the customer's part: never the outcomes", async () => {
    const r = recorder();
    const userId = uuidv7();
    await postgresTx(await r.connect()).anonymiseUser(userId);
    expect(r.queries.map((q) => q.text)).toEqual([
      db.ERASE_REVIEWS_SQL,
      db.ERASE_REFS_SQL,
      // The photos of messages still in the chargeback window are kept before the words go.
      db.RETAIN_EVIDENCE_SQL,
      db.ERASE_MESSAGES_SQL,
      db.ERASE_DISPUTES_SQL,
      db.ERASE_CHARGEBACKS_SQL,
      db.ERASE_KEYED_SQL,
      db.ERASE_OUTBOX_SQL,
    ]);
    expect(r.queries.every((q) => q.values[0] === userId)).toBe(true);
    expect(db.ERASE_DISPUTES_SQL).not.toMatch(/outcome|refund_cents|liable/);
  });

  it("a second review or dispute for the same ref, raced past the check, is CONFLICT", async () => {
    const unique = (text: string) => ({
      query: (sql: string) =>
        sql === text
          ? Promise.reject(Object.assign(new Error("dup"), { code: "23505" }))
          : Promise.resolve({ rows: [] }),
    });
    const at = new Date();
    const id = uuidv7();
    await expect(
      postgresTx(unique(db.DISPUTE_INSERT_SQL)).insertDispute({
        id,
        refType: "order",
        refId: id,
        userId: id,
        vendorId: id,
        reason: "missing",
        evidenceKeys: [],
        status: "awaiting_vendor",
        vendorDueAt: at,
        slaDueAt: at,
        createdAt: at,
        updatedAt: at,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      postgresTx(unique(db.REVIEW_INSERT_SQL)).insertReview({
        id,
        refType: "order",
        refId: id,
        ref: "D12345",
        userId: id,
        vendorId: id,
        rating: 5,
        status: "published",
        vendorReplyHeld: false,
        createdAt: at,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("an unreadable hold check fails closed (held)", async () => {
    const r = recorder();
    expect(await postgresTx(await r.connect()).userHeld(uuidv7())).toBe(true);
  });
});

describe("the Hyperdrive client's error listener", () => {
  const capture = () => {
    const lines: string[] = [];
    const log = createLogger({
      service: "reviews-disputes-service",
      correlationId: uuidv7(),
      sink: (line) => lines.push(line),
    });
    return { lines, log };
  };

  it("warns with the SQLSTATE and the error's type only, never its message", () => {
    const { lines, log } = capture();
    const onError = db.clientErrorListener(log, () => false);
    onError(
      Object.assign(new Error("password authentication failed for svc_x at 10.0.0.1"), {
        code: "28P01",
      }),
    );
    onError(new TypeError("connection to 10.0.0.1 lost: select * from reviews.disputes"));
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      level: "warn",
      message: "db_client_error",
      sqlState: "28P01",
      errorType: "Error",
    });
    expect(JSON.parse(lines[1] ?? "{}")).toMatchObject({ errorType: "TypeError" });
    onError(Object.assign(new Error("x"), { name: "Error at 10.0.0.1: role svc_x" }));
    expect(JSON.parse(lines[2] ?? "{}")).toMatchObject({ errorType: "unknown" });
    onError(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    expect(JSON.parse(lines[3] ?? "{}")).not.toHaveProperty("sqlState");
    expect(lines.join("\n")).not.toMatch(/password|10\.0\.0\.1|select/);
  });

  it("stays quiet once the client was ended (pg-cloudflare reports the closed socket)", () => {
    const { lines, log } = capture();
    db.clientErrorListener(log, () => true)(new TypeError("This socket has been closed."));
    expect(lines).toEqual([]);
  });
});
