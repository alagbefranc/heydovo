import { RPC, webInput } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import {
  earnedText,
  earningsHref,
  hasEarnings,
  heldCall,
  isQuiet,
  lifetime,
  monthPeriod,
  monthText,
  monthTitle,
  monthsOf,
  payoutsCall,
  payoutLine,
  periodText,
  readFile,
  readMoney,
  readPayouts,
  readStatement,
  readTimezone,
  statementCall,
} from "../src/lib/earnings";
import { EARNINGS_TEXT } from "../src/lib/earnings-i18n";
import type { VendorStatus } from "../src/lib/vendor";

/** Toronto keeps the same offsets in every release of the time zone data (test/home.test.ts). */
const TORONTO = "America/Toronto";
/** Wednesday 23 December 2026, 14:00 in Toronto. */
const NOW = Date.parse("2026-12-23T19:00:00Z");
const ID = "0190c5a0-0000-7000-8000-000000000001";
const NBSP = "\u00a0";

/** The method's own input, as the gateway checks it (the actor is the gateway's to add). */
const METHODS = RPC["wallet-payments-service"];
const accepted = (method: keyof typeof METHODS, body: unknown): unknown =>
  webInput(METHODS[method]).parse(body);

const LINE = {
  period: { from: "2026-12-01", to: "2026-12-23" },
  salesCents: 128_460,
  commissionCents: 6_423,
  refundsCents: 1_250,
  taxCollectedCents: 15_415,
  paidCents: 0,
  status: "pending",
};
const statement = (over: object = {}) => ({
  format: "json",
  lines: [{ ...LINE, ...over }],
  totalPaidCents: 0,
});

describe("the months a store can look at", () => {
  it("runs from this month back to the one it applied in, on the store's own calendar", () => {
    expect(monthsOf("2026-10-14T15:00:00Z", TORONTO, NOW)).toEqual([
      "2026-12",
      "2026-11",
      "2026-10",
    ]);
    // 00:30 UTC on 1 December is still 30 November in Toronto, at both ends.
    expect(monthsOf("2026-12-01T00:30:00Z", TORONTO, NOW)).toEqual(["2026-12", "2026-11"]);
    expect(monthsOf("2026-11-02T00:00:00Z", TORONTO, Date.parse("2026-12-01T00:30:00Z"))).toEqual([
      "2026-11",
    ]);
  });

  it("crosses the new year", () => {
    expect(monthsOf("2025-11-20T15:00:00Z", TORONTO, Date.parse("2026-02-03T15:00:00Z"))).toEqual([
      "2026-02",
      "2026-01",
      "2025-12",
      "2025-11",
    ]);
  });

  it("is the last twelve when the store's first day is unknown, and never empty", () => {
    const months = monthsOf(undefined, TORONTO, NOW);
    expect(months).toHaveLength(12);
    expect(months[0]).toBe("2026-12");
    expect(months.at(-1)).toBe("2026-01");
    expect(monthsOf("2027-03-01T00:00:00Z", TORONTO, NOW)).toEqual(["2026-12"]);
  });
});

describe("the days the wallet is asked for (the store's own, D-220)", () => {
  it("is the whole of a past month, leap years included", () => {
    expect(monthPeriod("2026-11", TORONTO, NOW)).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(monthPeriod("2024-02", TORONTO, NOW)).toEqual({ from: "2024-02-01", to: "2024-02-29" });
    expect(monthPeriod("2025-12", TORONTO, NOW)).toEqual({ from: "2025-12-01", to: "2025-12-31" });
  });

  it("stops at the store's today in the month still running, also late in its evening", () => {
    const upTo = (iso: string) => monthPeriod("2026-12", TORONTO, Date.parse(iso)).to;
    expect(monthPeriod("2026-12", TORONTO, NOW)).toEqual({ from: "2026-12-01", to: "2026-12-23" });
    // 23:59 in Toronto on the 23rd, already the 24th in UTC; then its midnight.
    expect(upTo("2026-12-24T04:59:00Z")).toBe("2026-12-23");
    expect(upTo("2026-12-24T05:00:00Z")).toBe("2026-12-24");
  });

  it("keeps a month's last evening in that month, until midnight on the store's clock", () => {
    const evening = Date.parse("2026-12-01T04:59:00Z");
    expect(monthsOf("2026-10-14T15:00:00Z", TORONTO, evening)[0]).toBe("2026-11");
    expect(monthPeriod("2026-11", TORONTO, evening)).toEqual({
      from: "2026-11-01",
      to: "2026-11-30",
    });
    const midnight = Date.parse("2026-12-01T05:00:00Z");
    expect(monthsOf("2026-10-14T15:00:00Z", TORONTO, midnight)[0]).toBe("2026-12");
    expect(monthPeriod("2026-12", TORONTO, midnight)).toEqual({
      from: "2026-12-01",
      to: "2026-12-01",
    });
  });

  it("puts every day in exactly one month: each one starts the day after the last ended", () => {
    const months = monthsOf("2025-01-15T15:00:00Z", TORONTO, NOW).reverse();
    const periods = months.map((m) => monthPeriod(m, TORONTO, NOW));
    for (const [i, period] of periods.entries()) {
      const next = periods[i + 1];
      if (next === undefined) continue;
      expect(Date.parse(next.from) - Date.parse(period.to)).toBe(86_400_000);
    }
  });

  it("never starts after it ends, whatever the hour the month turns, in any zone", () => {
    const turn = Date.parse("2027-01-01T00:00:00Z");
    for (const zone of ["America/St_Johns", TORONTO, "America/Vancouver", "UTC", "Asia/Tokyo"]) {
      for (let hour = -12; hour <= 12; hour++) {
        const now = turn + hour * 3_600_000;
        const { from, to } = monthPeriod(monthsOf(undefined, zone, now)[0] ?? "", zone, now);
        expect(from <= to, `${zone} ${String(hour)}: ${from} to ${to}`).toBe(true);
      }
    }
  });

  it("covers the store's whole life for 'no sales yet'", () => {
    expect(lifetime(["2026-12", "2026-11", "2026-10"], TORONTO, NOW)).toEqual({
      from: "2026-10-01",
      to: "2026-12-23",
    });
  });
});

describe("the timezone the wallet cut the days in", () => {
  it("is the answer's own, and none when it is missing or no timezone", () => {
    expect(readTimezone({ ...statement(), timezone: TORONTO })).toBe(TORONTO);
    expect(readTimezone(statement())).toBeUndefined();
    for (const timezone of ["", "Toronto time", 5, null]) {
      expect(readTimezone({ timezone }), String(timezone)).toBeUndefined();
    }
    expect(readTimezone(null)).toBeUndefined();
  });
});

describe("the dates, as the store reads them", () => {
  it("names a month in both languages, with a capital only at the start of a line", () => {
    expect(monthText("2026-12", "en")).toBe(`December${NBSP}2026`);
    expect(monthText("2026-08", "fr")).toBe(`août${NBSP}2026`);
    expect(monthTitle("2026-12", "en")).toBe(`December${NBSP}2026`);
    expect(monthTitle("2026-12", "fr")).toBe(`Décembre${NBSP}2026`);
  });

  it("writes a payout's days as one range", () => {
    const week = { from: "2026-12-07", to: "2026-12-13" };
    expect(periodText(week, "en")).toBe(`Dec${NBSP}7–13,${NBSP}2026`);
    expect(periodText(week, "fr")).toBe(`7–13${NBSP}déc.${NBSP}2026`);
    const turn = { from: "2026-12-28", to: "2027-01-03" };
    expect(periodText(turn, "en")).toContain("2027");
    expect(periodText(turn, "en")).toContain("2026");
    expect(periodText({ from: "2026-12-07", to: "2026-12-07" }, "en")).toBe(
      `Dec${NBSP}7,${NBSP}2026`,
    );
  });
});

describe("the statement", () => {
  it("reads sales, tax, our fee and refunds, and works out what the store earned, tax included", () => {
    expect(readStatement(statement())).toEqual({
      salesCents: 128_460,
      feeCents: 6_423,
      refundsCents: 1_250,
      taxCents: 15_415,
      earnedCents: 136_202,
    });
  });

  it("adds the lines up when the wallet splits the period", () => {
    const two = { format: "json", lines: [LINE, { ...LINE, salesCents: 40, commissionCents: 2 }] };
    expect(readStatement(two)).toMatchObject({
      salesCents: 128_500,
      feeCents: 6_425,
      refundsCents: 2_500,
      taxCents: 30_830,
      earnedCents: 150_405,
    });
  });

  it("comes to nothing when a taxed sale is refunded in full: a refund holds its tax (D-220)", () => {
    const refunded = { salesCents: 4_000, commissionCents: 200, taxCollectedCents: 520 };
    expect(readStatement(statement({ ...refunded, refundsCents: 4_320 }))?.earnedCents).toBe(0);
  });

  it("keeps the minus in a month with a refund of an earlier sale, and says why", () => {
    const month = { salesCents: 0, commissionCents: 0, taxCollectedCents: 0, refundsCents: 4_320 };
    const read = readStatement(statement(month));
    if (read === undefined) throw new Error("unreadable");
    expect(read.earnedCents).toBe(-4_320);
    expect(isQuiet(read)).toBe(false);
    for (const lang of ["en", "fr"] as const) {
      const t = EARNINGS_TEXT[lang];
      expect(earnedText(read, true, lang)).toBe(t.refundedMore);
      expect(earnedText(read, false, lang)).toBe(t.refundedMore);
      expect(earnedText({ ...read, earnedCents: 0 }, true, lang)).toBe(t.earnedSoFar);
      expect(earnedText({ ...read, earnedCents: 1 }, false, lang)).toBe(t.earned);
    }
  });

  it("is unreadable, never a wrong figure, when an amount is not whole cents", () => {
    for (const bad of [
      statement({ salesCents: 12.5 }),
      statement({ salesCents: "128460" }),
      statement({ commissionCents: -1 }),
      statement({ taxCollectedCents: undefined }),
      statement({ refundsCents: Number.NaN }),
      { format: "json" },
      { format: "json", lines: [null] },
      { format: "csv", filename: "a.csv", csv: "" },
      null,
      "x",
    ]) {
      expect(readStatement(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("is quiet only when nothing at all happened", () => {
    const zero = statement({
      salesCents: 0,
      commissionCents: 0,
      refundsCents: 0,
      taxCollectedCents: 0,
    });
    const read = (answer: unknown) => {
      const s = readStatement(answer);
      if (s === undefined) throw new Error("unreadable");
      return s;
    };
    expect(isQuiet(read(zero))).toBe(true);
    expect(isQuiet(read({ format: "json", lines: [] }))).toBe(true);
    for (const one of ["salesCents", "commissionCents", "refundsCents", "taxCollectedCents"]) {
      const answer = { format: "json", lines: [{ ...zero.lines[0], [one]: 1 }] };
      expect(isQuiet(read(answer)), one).toBe(false);
    }
  });

  it("asks as the contract does, for the page and for the file", () => {
    const period = { from: "2026-12-01", to: "2026-12-23" };
    expect(accepted("getVendorStatement", statementCall(period).body)).toEqual({
      period,
      format: "json",
    });
    expect(accepted("getVendorStatement", statementCall(period, "csv").body)).toEqual({
      period,
      format: "csv",
    });
    expect(statementCall(period).path).toBe("/api/wallet-payments-service/getVendorStatement");
  });

  it("takes the file only under a plain name of its own", () => {
    const file = { format: "csv", filename: "hey-dovo-statement-2026-12.csv", csv: "a,b\r\n" };
    expect(readFile(file)).toEqual({ filename: file.filename, csv: file.csv });
    for (const filename of ["../a.csv", "a.exe", "a.csv.html", "", 7]) {
      expect(readFile({ ...file, filename }), String(filename)).toBeUndefined();
    }
    expect(readFile({ ...file, csv: "" })).toBeUndefined();
    expect(readFile(statement())).toBeUndefined();
  });
});

describe("what is not paid out yet", () => {
  it("reads the balance and what a dispute holds, whatever the period", () => {
    const answer = { ...LINE, heldCents: 137_402, inDisputeCents: 2_000 };
    expect(readMoney(answer)).toEqual({ heldCents: 137_402, disputeCents: 2_000 });
    expect(readMoney({ ...answer, heldCents: 1.5 })).toBeUndefined();
    expect(readMoney({ heldCents: 5 })).toBeUndefined();
    expect(readMoney(null)).toBeUndefined();
  });

  it("asks for one day: the balance does not depend on it", () => {
    const call = heldCall(TORONTO, NOW);
    expect(call.path).toBe("/api/wallet-payments-service/getVendorEarnings");
    expect(accepted("getVendorEarnings", call.body)).toEqual({
      period: { from: "2026-12-23", to: "2026-12-23" },
    });
  });
});

describe("the payouts", () => {
  const PAYOUT = {
    payoutId: ID,
    period: { from: "2026-12-07", to: "2026-12-13" },
    amountCents: 137_402,
    status: "sent",
    sentAt: "2026-12-14T15:00:00.000Z",
  };

  it("reads a page of them and where the next one starts", () => {
    expect(readPayouts({ items: [PAYOUT], nextCursor: ID })).toEqual({
      items: [
        {
          id: ID,
          period: PAYOUT.period,
          amountCents: 137_402,
          status: "sent",
          sentAt: PAYOUT.sentAt,
        },
      ],
      nextCursor: ID,
    });
    expect(readPayouts({ items: [] })).toEqual({ items: [], nextCursor: undefined });
  });

  it("never drops a payout it cannot read: the whole answer is unreadable", () => {
    for (const bad of [
      { ...PAYOUT, amountCents: 1.5 },
      { ...PAYOUT, status: "lost" },
      { ...PAYOUT, period: { from: "2026-12-07" } },
      { ...PAYOUT, period: { from: "7 Dec", to: "2026-12-13" } },
      { ...PAYOUT, payoutId: "" },
      { ...PAYOUT, sentAt: "yesterday" },
      null,
    ]) {
      expect(readPayouts({ items: [PAYOUT, bad] }), JSON.stringify(bad)).toBeUndefined();
    }
    expect(readPayouts({})).toBeUndefined();
  });

  it("asks as the contract does, first page and next", () => {
    expect(payoutsCall().path).toBe("/api/wallet-payments-service/listVendorPayouts");
    expect(accepted("listVendorPayouts", payoutsCall().body)).toEqual({ page: { limit: 8 } });
    expect(accepted("listVendorPayouts", payoutsCall(ID).body)).toEqual({
      page: { limit: 8, cursor: ID },
    });
  });

  const line = (over: object, lang: "en" | "fr" = "en") => {
    const read = readPayouts({ items: [{ ...PAYOUT, ...over }] })?.items[0];
    if (read === undefined) throw new Error("unreadable");
    return payoutLine(read, TORONTO, lang);
  };

  it("heads a sent one with the day it left, on the store's calendar, over the days it covers", () => {
    expect(line({})).toEqual({
      label: `Sent Dec${NBSP}14,${NBSP}2026`,
      note: `For Dec${NBSP}7–13,${NBSP}2026`,
    });
    expect(line({}, "fr")).toEqual({
      label: `Envoyé${NBSP}: 14${NBSP}déc.${NBSP}2026`,
      note: `Période${NBSP}: 7–13${NBSP}déc.${NBSP}2026`,
    });
    // 02:00 UTC on the 14th is the evening of the 13th in Toronto.
    expect(line({ sentAt: "2026-12-14T02:00:00.000Z" }).label).toBe(
      `Sent Dec${NBSP}13,${NBSP}2026`,
    );
  });

  it("says of one that never left that its money is in 'Not paid out yet', not on top of it", () => {
    // Only a sent payout leaves the wallet's balance (wallet-payments-service, vendors.ts).
    const note = `For Dec${NBSP}7–13,${NBSP}2026. Still counted in “${"Not paid out yet".replaceAll(" ", NBSP)}”.`;
    expect(line({ status: "pending", sentAt: undefined })).toEqual({ label: "Not sent yet", note });
    expect(line({ status: "failed", sentAt: undefined })).toEqual({
      label: "Didn't go through",
      note,
    });
    expect(EARNINGS_TEXT.en.held).toContain("Not paid out yet");
    expect(line({ status: "failed", sentAt: undefined }, "fr").note).toBe(
      `Période${NBSP}: 7–13${NBSP}déc.${NBSP}2026. Toujours compté dans «${NBSP}Pas${NBSP}encore${NBSP}versé${NBSP}».`,
    );
    expect(EARNINGS_TEXT.fr.held).toContain("Pas encore versé");
    // Sent with no date from the wallet: still said to be sent.
    expect(line({ sentAt: undefined }).label).toBe(EARNINGS_TEXT.en.payout_sent);
  });
});

describe("the menu item (behind its flag)", () => {
  const mine = (status: VendorStatus) => ({ status, isOwner: true });

  it("leads the owner to the page for a store that sells or sold: approved, paused or closed", () => {
    expect(earningsHref("en", mine("approved"), true)).toBe("/en/earnings");
    expect(earningsHref("fr", mine("paused"), true)).toBe("/fr/earnings");
    expect(earningsHref("en", mine("closed"), true)).toBe("/en/earnings");
  });

  it("is absent before approval, while no store is read, and with the flag off", () => {
    for (const status of ["applied", "under_review", "rejected"] as const) {
      expect(earningsHref("en", mine(status), true)).toBeUndefined();
      expect(hasEarnings(status)).toBe(false);
    }
    expect(earningsHref("en", undefined, true)).toBeUndefined();
    expect(earningsHref("en", mine("approved"), false)).toBeUndefined();
    // The unit tests build without the flag.
    expect(earningsHref("en", mine("approved"))).toBeUndefined();
  });

  it("is absent for a manager and for staff, though the store has earnings (D-167 Q3)", () => {
    expect(earningsHref("en", { status: "approved", isOwner: false }, true)).toBeUndefined();
    expect(hasEarnings("approved")).toBe(true);
  });
});

describe("the words", () => {
  it("calls the sum what it is: the tax is in it, on the page as in the balance", () => {
    const { en, fr } = EARNINGS_TEXT;
    for (const key of ["earned", "earnedSoFar", "refundedMore", "held"] as const) {
      expect(en[key], key).toMatch(/, tax included$/);
      expect(fr[key], key).toMatch(/, taxes comprises$/);
    }
    // A refund counts when it was made (D-220), and no month ends before its midnight any more.
    expect(Object.values(en).join("\n")).not.toMatch(/month of its sale|last day/i);
    expect(Object.values(fr).join("\n")).not.toMatch(/mois de sa vente|dernier jour/i);
  });

  it("has every key and the same blanks in both languages", () => {
    const { en, fr } = EARNINGS_TEXT;
    expect(Object.keys(fr).sort()).toEqual(Object.keys(en).sort());
    const blanks = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(en) as (keyof typeof en)[])
      expect(blanks(fr[key]), key).toEqual(blanks(en[key]));
  });

  it("promises nothing the wallet does not do: no payout day, no second try, no bank's delay", () => {
    // runPayouts has no schedule, and its next payout is what is due then, not the one that failed.
    const { en, fr } = EARNINGS_TEXT;
    expect(Object.values(en).join("\n")).not.toMatch(/every week|weekly|next payout|few days/i);
    expect(Object.values(fr).join("\n")).not.toMatch(/chaque semaine|réessaierons|quelques jours/i);
  });

  it("French puts a hard space before ? ! : ;", () => {
    for (const [key, text] of Object.entries(EARNINGS_TEXT.fr)) {
      expect(text, key).not.toMatch(/ [?!:;»]/);
      expect(text, key).not.toMatch(/[^\u00a0][?!:;]/);
    }
  });
});
