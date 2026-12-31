import { describe, expect, it } from "vitest";

import type { Answer, Ask } from "../src/lib/client";
import { checkCode, pausedText } from "../src/lib/step-up";

/**
 * How a fresh code ends (D-249), for every answer the Worker can give or lose. The session's tokens
 * are renewed first, so what the browser holds is never more than one behind what Supabase gave:
 * two behind would sign the person out. An answer that never came is settled by asking when the
 * newest code was accepted.
 */

const ok = (body: unknown = { ok: true }): Answer => ({ ok: true, status: 200, body });
const no = (status: number, code: string): Answer => ({ ok: false, status, code });
const at = (twoFactorAt: number): Answer => ok({ ok: true, twoFactorAt });
const lost = no(0, "UNAVAILABLE");

async function run(...answers: Answer[]): Promise<{ result: unknown; asked: unknown[] }> {
  const asked: unknown[] = [];
  const ask: Ask = (path, body) => {
    asked.push(body === undefined ? path : [path, body]);
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`nothing more should be asked, not ${path}`);
    return Promise.resolve(answer);
  };
  const result = await checkCode(ask, "123456");
  expect(answers).toEqual([]);
  return { result, asked };
}

const CODE = ["/auth/step-up", { code: "123456" }];

describe("a fresh code", () => {
  it("is done once the Worker says so, sent once", async () => {
    expect(await run(at(100), ok())).toEqual({ result: "done", asked: ["/auth/refresh", CODE] });
  });

  it("is not sent when the session's tokens cannot be renewed first", async () => {
    expect((await run(no(401, "SESSION_INVALID"))).result).toBe("ended");
    expect((await run(no(429, "RATE_LIMITED"))).result).toBe("limited");
    for (const answer of [lost, no(503, "UNAVAILABLE"), no(403, "FORBIDDEN"), ok(null), ok({})]) {
      expect(await run(answer)).toEqual({ result: "failed", asked: ["/auth/refresh"] });
    }
  });

  it("is wrong, or one too many, by the Worker's own word, and nothing more is asked", async () => {
    expect((await run(at(100), no(400, "CODE_INVALID"))).result).toBe("wrong");
    expect((await run(at(100), no(429, "RATE_LIMITED"))).result).toBe("limited");
  });

  it("is one of too many in an hour by the Worker's own word, with the time left (D-257)", async () => {
    const paused: Answer = { ok: false, status: 429, code: "TOO_MANY_CODES", retryAfterS: 1_500 };
    expect(await run(at(100), paused)).toEqual({
      result: { pausedS: 1_500 },
      asked: ["/auth/refresh", CODE],
    });
    // Without the time, the longest it can be.
    expect((await run(at(100), no(429, "TOO_MANY_CODES"))).result).toEqual({ pausedS: 3_600 });
  });

  it("whose answer was lost was accepted when the newest code is now a newer one", async () => {
    const asked = ["/auth/refresh", CODE, "/auth/refresh"];
    expect(await run(at(100), lost, at(160))).toEqual({ result: "done", asked });
    expect((await run(at(100), no(503, "UNAVAILABLE"), at(160))).result).toBe("done");
  });

  it("whose answer was lost and which was not accepted can be tried again", async () => {
    for (const answer of [lost, no(503, "UNAVAILABLE"), no(403, "TWO_FACTOR_REQUIRED")]) {
      expect((await run(at(100), answer, at(100))).result).toBe("failed");
    }
    for (const unknown of [lost, no(503, "UNAVAILABLE"), no(429, "RATE_LIMITED"), ok({})]) {
      expect((await run(at(100), lost, unknown)).result).toBe("failed");
    }
  });

  it("never says the session is over but on the word of the session itself", async () => {
    expect((await run(at(100), no(401, "SESSION_INVALID"), at(100))).result).toBe("failed");
    expect(
      (await run(at(100), no(401, "SESSION_INVALID"), no(401, "SESSION_INVALID"))).result,
    ).toBe("ended");
  });
});

describe("what too many wrong codes say (D-257)", () => {
  // The device's own zone: the time is built from its clock, as the page reads it.
  const at = (hour: number, minute: number, second = 0): number =>
    new Date(2026, 11, 25, hour, minute, second).getTime();

  it("names the minute from which a code is taken again, never a minute early", () => {
    expect(pausedText("en", 3_600, at(14, 12))).toBe(
      "Too many wrong codes. You're still signed in, and after 3:12\u00a0p.m. you can try again.",
    );
    expect(pausedText("en", 3_600, at(14, 12, 1))).toContain("after 3:13\u00a0p.m. you");
    expect(pausedText("en", 1, at(23, 59, 30))).toContain("after 12:00\u00a0a.m. you");
    expect(pausedText("fr", 3_600, at(14, 12))).toBe(
      "Trop de codes erronés. Vous êtes toujours connecté, et après 15\u00a0h\u00a012 vous pourrez réessayer.",
    );
  });
});
