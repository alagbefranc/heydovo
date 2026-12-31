import { beforeEach, describe, expect, it } from "vitest";

import type { Answer, SignOut } from "../src/lib/client";
import { type Desk, StaffDesk } from "../src/lib/desk";

/**
 * What the signed-in page shows and when it asks: the staff check on opening, the 30 minutes, and
 * signing out. Time is the test's own, and so are the Worker's answers.
 */

const MIN = 60_000;
const START = 1_800_000_000_000;

let now: number;
let asked: number;
let answers: (Answer | undefined)[];
let outs: { reason: string | undefined; at: number }[];
let outAnswers: SignOut[];
let gone: string[];
let told: number;
let desk: StaffDesk;
let shown: Desk;

const yes: Answer = {
  ok: true,
  status: 200,
  body: { ok: true, email: "ada@heydovo.example", idleInS: 1_800 },
};
const no = (code: string): Answer => ({ ok: false, status: 400, code, requestId: "r-1" });

beforeEach(() => {
  now = START;
  asked = 0;
  answers = [];
  outs = [];
  outAnswers = [];
  gone = [];
  told = 0;
  desk = new StaffDesk({
    ask: () => {
      asked += 1;
      return Promise.resolve(answers.length === 0 ? yes : answers.shift());
    },
    signOut: (reason) => {
      outs.push({ reason, at: now });
      return Promise.resolve(outAnswers.shift() ?? { ended: true });
    },
    now: () => now,
    go: (path) => gone.push(path),
    tell: () => (told += 1),
    changed: (next) => (shown = next),
  });
  shown = desk.now;
});

const open = async (): Promise<void> => {
  await desk.open();
};
const at = async (minutes: number): Promise<void> => {
  now = START + minutes * MIN;
  await desk.tick();
};

describe("opening the page: the staff check", () => {
  it("shows nothing of the portal until the gateway let the person in", async () => {
    expect(shown).toMatchObject({ view: "checking", email: undefined });
    await open();
    expect(shown).toMatchObject({ view: "in", email: "ada@heydovo.example", signingOut: "no" });
    expect(asked).toBe(1);
  });

  it("shows a refusal by its code and id, and asks again only when told to", async () => {
    answers = [no("FORBIDDEN")];
    await open();
    expect(shown).toMatchObject({
      view: "refused",
      refusal: { code: "FORBIDDEN", requestId: "r-1" },
    });
    await at(5);
    await desk.acted();
    expect(asked).toBe(1);
    await open();
    expect(shown.view).toBe("in");
  });

  it("takes no answer without the person's email for a yes", async () => {
    answers = [{ ok: true, status: 200, body: { ok: true } }];
    await open();
    expect(shown).toMatchObject({ view: "refused", refusal: { code: "LOST" } });
  });

  it("goes to sign-in when the session is over", async () => {
    answers = [no("SESSION_INVALID")];
    await open();
    expect(gone).toEqual(["/sign-in"]);
  });
});

describe("30 minutes without use", () => {
  beforeEach(open);

  it("asks nothing by itself: a check counts as use, so only the person's own acts make one", async () => {
    for (let m = 1; m < 28; m += 1) await at(m);
    expect(asked).toBe(1);
    expect(outs).toEqual([]);
  });

  it("starts again when the person does something, asked once a minute at most", async () => {
    now = START + 0.5 * MIN;
    await desk.acted();
    expect(asked).toBe(1);
    now = START + 20 * MIN;
    await Promise.all([desk.acted(), desk.acted()]);
    now += 1_000;
    await desk.acted();
    expect(asked).toBe(2);
    await at(49);
    expect(outs).toEqual([]);
    await at(50);
    expect(outs).toEqual([{ reason: "idle", at: START + 50 * MIN }]);
  });

  it("warns in the last two minutes, and one press keeps the person in", async () => {
    await at(27.9);
    expect(shown.soon).toBe("no");
    await at(28);
    expect(shown.soon).toBe("yes");
    await desk.stay();
    expect(shown).toMatchObject({ view: "in", soon: "no" });
    await at(57);
    expect(outs).toEqual([]);
  });

  it("says so when that press did not get through", async () => {
    await at(28.5);
    answers = [no("UNAVAILABLE")];
    await desk.stay();
    expect(shown).toMatchObject({ view: "in", soon: "failed" });
    await at(28.6);
    expect(shown.soon).toBe("failed");
    await desk.stay();
    expect(shown.soon).toBe("no");
  });

  it("says so too when it was any other act that did not get through, but only then", async () => {
    now = START + 27 * MIN;
    answers = [no("LOST")];
    await desk.acted();
    expect(shown.soon).toBe("no");
    await at(28.5);
    answers = [no("LOST")];
    await desk.acted();
    expect(shown).toMatchObject({ view: "in", soon: "failed" });
  });

  it("signs out when they are over, with the page's content already gone", async () => {
    now = START + 30 * MIN;
    const done = desk.tick();
    const during = shown;
    await done;
    expect(during).toMatchObject({ view: "away", signingOut: "busy" });
    expect(gone).toEqual(["/sign-in"]);
    expect(told).toBe(1);
    await at(31);
    expect(outs).toHaveLength(1);
  });

  it("stays when another tab was in use meanwhile, for as long as the Worker says", async () => {
    outAnswers = [{ ended: false, idleInS: 600 }];
    await at(30);
    expect(shown).toMatchObject({ view: "in", signingOut: "no", soon: "no" });
    expect(gone).toEqual([]);
    await at(39);
    expect(outs).toHaveLength(1);
    await at(40);
    expect(outs).toHaveLength(2);
  });

  it("shows neither the page nor a sign-out when that did not work, and offers it again", async () => {
    outAnswers = [{ ended: false }];
    await at(30);
    expect(shown).toMatchObject({ view: "away", signingOut: "failed" });
    expect([gone, told]).toEqual([[], 0]);
    await at(35);
    await desk.acted();
    expect(outs).toHaveLength(1);
    await desk.leave();
    expect(outs[1]?.reason).toBe("idle");
    expect(gone).toEqual(["/sign-in"]);
  });

  it("tries that sign-out again by itself once the connection is back, and nothing else", async () => {
    await desk.online();
    expect(outs).toEqual([]);
    outAnswers = [{ ended: false }];
    await at(30);
    await desk.online();
    expect(outs).toHaveLength(2);
    expect(gone).toEqual(["/sign-in"]);
  });

  it("is kept when a check fails for a moment, and ends the page when access was taken away", async () => {
    now = START + 5 * MIN;
    for (const code of ["UNAVAILABLE", "RATE_LIMITED", "LOST", "INTERNAL_ERROR"]) {
      answers = [no(code)];
      now += MIN;
      await desk.acted();
      expect(shown.view, code).toBe("in");
    }
    for (const code of ["UNAUTHENTICATED", "FORBIDDEN", "TWO_FACTOR_REQUIRED"]) {
      now += MIN;
      answers = [no(code)];
      await desk.acted();
      expect(shown, code).toMatchObject({ view: "refused", refusal: { code } });
      await open();
    }
    now += MIN;
    answers = [no("SESSION_INVALID")];
    await desk.acted();
    expect(gone).toEqual(["/sign-in"]);
  });
});

describe("signing out (finding 1)", () => {
  beforeEach(open);

  it("leaves for sign-in, and tells the other tabs, only once the Worker said it is done", async () => {
    const left = desk.leave();
    expect(shown.signingOut).toBe("busy");
    expect([gone, told]).toEqual([[], 0]);
    await left;
    expect(outs).toEqual([{ reason: undefined, at: START }]);
    expect([gone, told]).toEqual([["/sign-in"], 1]);
  });

  it("stays on the page and says it did not work when nothing confirmed it, then tries again", async () => {
    outAnswers = [{ ended: false }];
    await desk.leave();
    expect(shown).toMatchObject({ view: "in", signingOut: "failed" });
    expect([gone, told]).toEqual([[], 0]);
    await desk.leave();
    expect([gone, told]).toEqual([["/sign-in"], 1]);
  });

  it("sends one call however often it is pressed", async () => {
    await Promise.all([desk.leave(), desk.leave(), desk.leave()]);
    expect(outs).toHaveLength(1);
  });

  it("checks again when it dropped the page's first check and then did not work", async () => {
    let answer: (a: Answer | undefined) => void = () => undefined;
    const slow = new StaffDesk({
      ask: () => {
        asked += 1;
        return asked === 2 ? new Promise((resolve) => (answer = resolve)) : Promise.resolve(yes);
      },
      signOut: () => {
        answer(undefined);
        return Promise.resolve({ ended: false });
      },
      now: () => now,
      go: (path) => gone.push(path),
      tell: () => (told += 1),
      changed: (next) => (shown = next),
    });
    void slow.open();
    await slow.leave();
    expect(shown).toMatchObject({ view: "in", signingOut: "failed" });
  });

  it("follows a sign-out in another tab to the sign-in page, where the Worker decides", async () => {
    desk.heard();
    expect(gone).toEqual(["/sign-in"]);
    expect(told).toBe(0);
    await desk.acted();
    await at(31);
    expect([asked, outs.length]).toEqual([1, 0]);
  });
});
