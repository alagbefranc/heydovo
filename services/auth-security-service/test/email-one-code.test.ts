import { authSecurityMethods, notificationMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";
import { createFake, fakeError } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import {
  EMAIL_CODE_HANDOVER_GAP_SECONDS,
  EMAIL_CODE_HANDOVERS,
  EMAIL_CODE_MINUTES,
} from "../src/email-codes";
import type { EmailCodeMessage } from "../src/email-codes";
import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { emailCodeSenderFrom } from "../src/notification-service";
import { otpHasherFrom } from "../src/otp";
import { confirmedEmail, voidEmailCodes } from "./email-helpers";
import { addLink, meta, NOW, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";
import { enrol, softwarePasskey } from "./passkey-helpers";

/**
 * One emailed code per tap (the owner, 2026-12-24, item 31 (d); D-241, D-251): `startEmailCode` with
 * an `idempotencyKey`. The same key while the link has a live code answers that code's `expiresAt`
 * and makes and counts nothing; its email goes out again only if it was never handed over; once no
 * code is live on the link, the tap is a new one. Without a key every tap sends, as before
 * (test/email-codes.test.ts).
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
/** A code's second try waits this long from its start, its third twice this (the review's burst). */
const GAP = 15_000;
const method = authSecurityMethods.startEmailCode;
const noRef = { refType: undefined, refId: undefined, amountCents: undefined };

/** notification-service as its contract says: one email per key, whatever is asked again. */
function mailbox() {
  const box = {
    /** What it was asked, once for each handover (the sdk asks again by itself after UNAVAILABLE). */
    asked: [] as EmailCodeMessage[],
    /** The emails that went out. */
    emails: [] as EmailCodeMessage[],
    /** `refuse`: Email Service took nothing. `lose`: the email goes out and the answer is lost. */
    mode: "send" as "send" | "refuse" | "lose",
    /** While set, it answers only once this resolves. */
    gate: undefined as Promise<void> | undefined,
  };
  const seen = new Set<string>();
  const fake = createFake(notificationMethods, {
    sendSecurityCode: async (input, { correlationId }) => {
      if (!seen.has(correlationId)) box.asked.push(input);
      seen.add(correlationId);
      if (box.gate !== undefined) await box.gate;
      if (box.mode === "refuse") throw fakeError("UNAVAILABLE");
      if (!box.emails.some((m) => m.idempotencyKey === input.idempotencyKey)) {
        box.emails.push(input);
      }
      if (box.mode === "lose") throw fakeError("INTERNAL_ERROR");
      return { sent: true as const };
    },
  });
  return Object.assign(box, { sender: emailCodeSenderFrom(fake.stub) });
}

type Deps = TestDeps & { box: ReturnType<typeof mailbox> };

async function deps(): Promise<Deps> {
  const d = await testDeps({
    profile: { locale: "fr", firstName: undefined, phoneE164: "+14165550123" },
  });
  const box = mailbox();
  d.emailSender = box.sender;
  return Object.assign(d, { box });
}

const linkFor = (d: TestDeps, userId: string, purpose: "pin_reset" | "unfreeze" = "pin_reset") =>
  addLink(d.store, {
    userId,
    purpose,
    ...noRef,
    // Longer than a real link, so a code's 10 minutes and the lock's hours can pass in one test.
    expiresAt: new Date(d.clock.now() + 48 * HOUR),
  });

/** A person with a confirmed email that counts, and a link. */
async function person(d: TestDeps, email = true) {
  const userId = uuidv7();
  if (email) confirmedEmail(d.emails, userId);
  const { token, link } = await linkFor(d, userId);
  return { userId, token, link };
}

const newKey = () => `tap-${uuidv7()}`;

/**
 * One tap as the page makes it, through the sdk client api-gateway calls with: a refusal the
 * contract does not declare for this method fails the test, and the answer is checked against the
 * contract's output. The work after the answer (`waitUntil`) is awaited here.
 */
async function tap(d: TestDeps, token: string, idempotencyKey?: string) {
  const later: Promise<void>[] = [];
  const handlers = createHandlers(d);
  const stub: RpcStub = {
    startEmailCode: (input, m) =>
      handlers.startEmailCode(input, m, (work) => {
        later.push(work);
      }),
  };
  const client = createRpcClient(authSecurityMethods, stub, {
    caller: "api-gateway",
    methods: ["startEmailCode"],
  });
  try {
    const out = await client.startEmailCode(
      { token, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) },
      meta(),
    );
    return { expiresAt: out.expiresAt };
  } catch (error) {
    const { code } = error as { code: string };
    expect(method.errors as readonly string[], `startEmailCode does not declare ${code}`).toContain(
      code,
    );
    return { code };
  } finally {
    await Promise.all(later);
  }
}

const finish = (d: TestDeps, token: string, code: string) =>
  createHandlers(d).finishEmailCode({ token, code }, meta());
const wrongOf = (code: string) => (code === "000000" ? "000001" : "000000");
const in10 = (d: TestDeps) => new Date(d.clock.now() + EMAIL_CODE_MINUTES * MIN).toISOString();

describe("one tap, one code (D-251)", () => {
  it("the same key again answers the same and makes, sends and counts nothing", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    const first = await tap(d, token, key);
    expect(first).toEqual({ expiresAt: in10(d) });
    d.clock.advance(2 * MIN);
    for (let i = 0; i < 5; i += 1) await expect(tap(d, token, key)).resolves.toEqual(first);
    expect(d.emails.challenges).toHaveLength(1);
    // notification-service is not even asked again.
    expect(d.box.asked).toHaveLength(1);
    // Two of the three sends are left.
    await expect(tap(d, token, newKey())).resolves.toHaveProperty("expiresAt");
    await expect(tap(d, token, newKey())).resolves.toHaveProperty("expiresAt");
    await expect(tap(d, token, newKey())).resolves.toEqual({ code: "OTP_SEND_LIMIT" });
  });

  it("two taps at once: one code, one count, one email, the same answer", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    const [a, b] = await Promise.all([tap(d, token, key), tap(d, token, key)]);
    expect(a).toEqual({ expiresAt: in10(d) });
    expect(b).toEqual(a);
    expect(d.emails.challenges).toHaveLength(1);
    expect(d.box.emails).toHaveLength(1);
    await expect(finish(d, token, d.box.emails[0]?.code ?? "")).resolves.toHaveProperty(
      "emailPass",
    );
  });

  it("the third send's own repeat is answered, not refused by the limit it reached", async () => {
    const d = await deps();
    const { token } = await person(d);
    await tap(d, token, newKey());
    await tap(d, token, newKey());
    const key = newKey();
    const third = await tap(d, token, key);
    await expect(tap(d, token, key)).resolves.toEqual(third);
    await expect(tap(d, token, newKey())).resolves.toEqual({ code: "OTP_SEND_LIMIT" });
  });

  it("a key is its link's alone: on another link, or another person's, it is that link's own tap", async () => {
    const d = await deps();
    const mine = await person(d);
    const theirs = await person(d);
    const other = await linkFor(d, mine.userId, "unfreeze");
    const key = newKey();
    await tap(d, mine.token, key);
    d.clock.advance(MIN);
    await expect(tap(d, other.token, key)).resolves.toEqual({ expiresAt: in10(d) });
    await expect(tap(d, theirs.token, key)).resolves.toEqual({ expiresAt: in10(d) });
    expect(d.box.emails.map((m) => [m.userId, m.purpose])).toEqual([
      [mine.userId, "pin_reset"],
      [mine.userId, "unfreeze"],
      [theirs.userId, "pin_reset"],
    ]);
    // Nothing of the first link moved: its own code still passes there, and only there.
    const code = d.box.emails[0]?.code ?? "";
    await expect(finish(d, mine.token, code)).resolves.toHaveProperty("emailPass");
    expect(d.emails.challenges.filter((c) => c.linkId === other.link.id)).toHaveLength(1);
  });

  it("without a key every tap is a new code, kept with no key and never handed over again", async () => {
    const d = await deps();
    const { token } = await person(d);
    d.box.mode = "refuse";
    await tap(d, token);
    await tap(d, token);
    expect(d.emails.challenges.map((c) => [c.idempotencyKey, c.handovers])).toEqual([
      [undefined, 0],
      [undefined, 0],
    ]);
    expect(d.box.asked).toHaveLength(2);
    expect(new Set(d.box.asked.map((m) => m.idempotencyKey)).size).toBe(2);
  });

  it("neither the code nor its key is in a log, and the code is never kept", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    await tap(d, token, key);
    await tap(d, token, key);
    const code = d.box.emails[0]?.code ?? "x";
    expect(code).toMatch(/^\d{6}$/);
    expect(d.logs.join("\n")).not.toContain(code);
    expect(d.logs.join("\n")).not.toContain(key);
    expect(JSON.stringify(d.emails.challenges)).not.toContain(`"${code}"`);
  });
});

describe("a key whose code can no longer be used: the person always goes on (review finding 1)", () => {
  /** Each way a code stops being live, with nothing else live on its link. */
  const spent: Record<string, (d: Deps, s: { userId: string; token: string }) => Promise<void>> = {
    expired: (d) => {
      d.clock.advance(EMAIL_CODE_MINUTES * MIN);
      return Promise.resolve();
    },
    used: async (d, s) => {
      await finish(d, s.token, d.box.emails.at(-1)?.code ?? "");
    },
    "ended by its fifth wrong try": async (d, s) => {
      const code = d.box.emails.at(-1)?.code ?? "";
      for (let i = 0; i < 5; i += 1) {
        await expect(finish(d, s.token, wrongOf(code))).rejects.toMatchObject({
          code: "OTP_INCORRECT",
        });
      }
    },
    "voided by a freeze": (d, s) => {
      voidEmailCodes(d.emails, s.userId, d.clock.now());
      return Promise.resolve();
    },
    "replaced by another tap whose code is spent too": async (d, s) => {
      await tap(d, s.token, newKey());
      await finish(d, s.token, d.box.emails.at(-1)?.code ?? "");
    },
  };

  for (const [name, spend] of Object.entries(spent)) {
    it(`${name}: the same key sends a new code that works, counted as any other`, async () => {
      const d = await deps();
      const s = await person(d);
      const key = newKey();
      await tap(d, s.token, key);
      await spend(d, s);
      const before = d.emails.challenges.length;
      await expect(tap(d, s.token, key)).resolves.toEqual({ expiresAt: in10(d) });
      expect(d.emails.challenges).toHaveLength(before + 1);
      expect(d.box.emails).toHaveLength(before + 1);
      // Two taps on the spent key are still one new code.
      await expect(tap(d, s.token, key)).resolves.toEqual({ expiresAt: in10(d) });
      expect(d.box.emails).toHaveLength(before + 1);
      await expect(finish(d, s.token, d.box.emails.at(-1)?.code ?? "")).resolves.toHaveProperty(
        "emailPass",
      );
    });
  }

  it("a spent key never passes the 3 sends: OTP_SEND_LIMIT, then a code once they are over", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    for (let i = 0; i < 3; i += 1) {
      await tap(d, token, key);
      await finish(d, token, d.box.emails.at(-1)?.code ?? "");
    }
    await expect(tap(d, token, key)).resolves.toEqual({ code: "OTP_SEND_LIMIT" });
    expect(d.box.emails).toHaveLength(3);
    d.clock.advance(15 * MIN);
    await expect(tap(d, token, key)).resolves.toEqual({ expiresAt: in10(d) });
  });

  it("the 24-hour lock comes first, whatever the key", async () => {
    const d = await deps();
    const { userId, token } = await person(d);
    const key = newKey();
    await tap(d, token, key);
    d.emails.failures.push(
      ...Array.from({ length: 10 }, (_, i) => ({ userId, at: new Date(NOW - i * MIN) })),
    );
    await expect(tap(d, token, key)).resolves.toEqual({ code: "RATE_LIMITED" });
    await expect(tap(d, token, newKey())).resolves.toEqual({ code: "RATE_LIMITED" });
    expect(d.box.asked).toHaveLength(1);
  });

  for (const [name, newer] of [
    ["another key", newKey()],
    ["no key (a page open since before)", undefined],
  ] as const) {
    it(`replaced by a tap with ${name}: answers the live code's time and leaves it alone`, async () => {
      const d = await deps();
      const { token } = await person(d);
      const key = newKey();
      await tap(d, token, key);
      d.clock.advance(MIN);
      const live = await tap(d, token, newer);
      d.clock.advance(MIN);
      await expect(tap(d, token, key)).resolves.toEqual(live);
      expect(d.emails.challenges).toHaveLength(2);
      expect(d.box.asked).toHaveLength(2);
      await expect(finish(d, token, d.box.emails.at(-1)?.code ?? "")).resolves.toHaveProperty(
        "emailPass",
      );
    });
  }
});

describe("a code that was never handed over goes out with the next tap (review finding 2)", () => {
  it("the repeat hands over the same code: one count, one email, and it passes", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    d.box.mode = "refuse";
    const first = await tap(d, token, key);
    expect(d.box.emails).toEqual([]);
    d.box.mode = "send";
    d.clock.advance(MIN);
    await expect(tap(d, token, key)).resolves.toEqual(first);
    expect(d.box.emails).toHaveLength(1);
    // The same code, under the same key and with the same time, so notification-service can tell.
    expect(d.box.asked[1]).toEqual(d.box.asked[0]);
    expect(d.emails.challenges).toHaveLength(1);
    // Now handed over: nothing more goes out.
    await tap(d, token, key);
    expect(d.box.asked).toHaveLength(2);
    await expect(finish(d, token, d.box.emails[0]?.code ?? "")).resolves.toHaveProperty(
      "emailPass",
    );
  });

  it("the work after the first answer never ran (the Worker went away): the repeat sends it", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    const claim = d.emails.claimHandover.bind(d.emails);
    d.emails.claimHandover = () => new Promise(() => undefined);
    await createHandlers(d).startEmailCode({ token, idempotencyKey: key }, meta(), () => undefined);
    expect(d.box.asked).toEqual([]);
    d.emails.claimHandover = claim;
    await tap(d, token, key);
    expect(d.box.emails).toHaveLength(1);
  });

  it("an email whose answer was lost is never sent twice: the repeat asks under the same key", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    d.box.mode = "lose";
    await tap(d, token, key);
    d.box.mode = "send";
    d.clock.advance(GAP);
    await tap(d, token, key);
    d.clock.advance(GAP);
    await tap(d, token, key);
    expect(d.box.asked).toHaveLength(2);
    expect(d.box.emails).toHaveLength(1);
    expect(new Set(d.box.asked.map((m) => JSON.stringify(m))).size).toBe(1);
  });

  it("the record of the handover failing is no second email either", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    const mark = d.emails.markHandedOver.bind(d.emails);
    d.emails.markHandedOver = () => Promise.reject(new Error("db down"));
    await tap(d, token, key);
    expect(d.logs.join("\n")).toContain("email_code_handover_unrecorded");
    expect(d.logs.join("\n")).not.toContain("email_code_send_failed");
    d.emails.markHandedOver = mark;
    d.clock.advance(GAP);
    await tap(d, token, key);
    // Asked again under the same key (the sender's fake replays its first answer, as the real one).
    expect(d.emails.challenges[0]).toMatchObject({ handovers: 2 });
    expect(d.emails.challenges[0]?.handedOverAt).toBeDefined();
    expect(d.box.emails).toHaveLength(1);
  });

  it("a sender that keeps failing is asked 3 times for one code, never without end", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    d.box.mode = "refuse";
    const first = await tap(d, token, key);
    for (let i = 0; i < 10; i += 1) {
      d.clock.advance(GAP);
      await expect(tap(d, token, key)).resolves.toEqual(first);
    }
    expect(EMAIL_CODE_HANDOVERS).toBe(3);
    expect(EMAIL_CODE_HANDOVER_GAP_SECONDS).toBe(15);
    expect(d.box.asked).toHaveLength(3);
    // A new key is a new code, as ever.
    d.box.mode = "send";
    await tap(d, token, newKey());
    expect(d.box.emails).toHaveLength(1);
  });

  it("five taps while the first send is on its way take one try: refused, the code still goes out", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    d.box.mode = "refuse";
    let open: () => void = () => undefined;
    d.box.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const burst = Promise.all(Array.from({ length: 5 }, () => tap(d, token, key)));
    await new Promise((resolve) => setTimeout(resolve, 50));
    open();
    const answers = await burst;
    expect(d.box.asked).toHaveLength(1);
    expect(d.emails.challenges.map((c) => c.handovers)).toEqual([1]);

    d.box.gate = undefined;
    d.box.mode = "send";
    d.clock.advance(GAP);
    await expect(tap(d, token, key)).resolves.toEqual(answers[0]);
    expect(d.box.emails).toHaveLength(1);
    expect(d.box.asked[1]).toEqual(d.box.asked[0]);
    await expect(finish(d, token, d.box.emails[0]?.code ?? "")).resolves.toHaveProperty(
      "emailPass",
    );
  });

  it("the tries are spaced from the code's start: at once, from 15 seconds, from 30", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    d.box.mode = "refuse";
    const asked: number[] = [];
    // Milliseconds since the code's start.
    for (const at of [0, 1, GAP - 1, GAP, GAP + 1, 2 * GAP - 1, 2 * GAP, 4 * GAP]) {
      d.clock.advance(NOW + at - d.clock.now());
      await tap(d, token, key);
      asked.push(d.box.asked.length);
    }
    expect(asked).toEqual([1, 1, 1, 2, 2, 2, 3, 3]);
  });

  it("a first try that comes late is not made to wait", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    const claim = d.emails.claimHandover.bind(d.emails);
    d.emails.claimHandover = () => Promise.reject(new Error("db down"));
    await tap(d, token, key);
    d.emails.claimHandover = claim;
    d.clock.advance(1);
    await tap(d, token, key);
    expect(d.box.emails).toHaveLength(1);
  });

  /** What can end a code while its email is being prepared (after it was taken to be sent). */
  const dies: Record<string, (d: Deps, s: { userId: string; token: string }) => Promise<unknown>> =
    {
      used: async (d) => {
        await d.emails.endChallenge(d.emails.challenges[0]?.id ?? "");
      },
      "replaced by a newer code": (d, s) =>
        d.emails.startChallenge(
          {
            id: uuidv7(),
            userId: s.userId,
            linkId: d.emails.challenges[0]?.linkId ?? "",
            codeHash: "0".repeat(64),
            expiresAt: new Date(d.clock.now() + 10 * MIN),
          },
          3,
          new Date(0),
        ),
      "voided by a freeze": (d, s) => {
        voidEmailCodes(d.emails, s.userId, d.clock.now());
        return Promise.resolve();
      },
      expired: (d) => {
        d.clock.advance(EMAIL_CODE_MINUTES * MIN);
        return Promise.resolve();
      },
    };
  for (const [name, die] of Object.entries(dies)) {
    it(`a code ${name} while its email was being prepared is not sent, and that is no error`, async () => {
      const d = await deps();
      const s = await person(d);
      const get = d.profiles.get.bind(d.profiles);
      // The last thing read before the send.
      d.profiles.get = async (...args) => {
        const profile = await get(...args);
        await die(d, s);
        return profile;
      };
      await tap(d, s.token, newKey());
      expect(d.box.asked).toEqual([]);
      expect(d.emails.challenges[0]?.handedOverAt).toBeUndefined();
      expect(d.logs.join("\n")).not.toContain("email_code");
    });
  }

  it("the sender's key never holds the id a code with a key is made from; without a key it is as it was", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    d.box.mode = "refuse";
    await tap(d, token, key);
    d.clock.advance(GAP);
    d.box.mode = "send";
    await tap(d, token, key);
    const id = d.emails.challenges[0]?.id ?? "";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
    const hashed = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(d.box.asked.map((m) => m.idempotencyKey)).toEqual([
      `email-code:${hashed}`,
      `email-code:${hashed}`,
    ]);
    expect(JSON.stringify(d.box.asked)).not.toContain(id);

    await tap(d, token);
    expect(d.box.asked.at(-1)?.idempotencyKey).toBe(
      `email-code:${d.emails.challenges.at(-1)?.id ?? ""}`,
    );
  });

  it("a code is kept as handed over only when its email went out", async () => {
    const d = await deps();
    const [sent, nobody, failed] = [await person(d), await person(d, false), await person(d)];
    await tap(d, sent.token, newKey());
    await tap(d, nobody.token, newKey());
    d.box.mode = "refuse";
    await tap(d, failed.token, newKey());
    expect(d.emails.challenges.map((c) => [c.handovers, c.handedOverAt !== undefined])).toEqual([
      [1, true],
      [1, false],
      [1, false],
    ]);
  });

  it("only to the address that counts now: none when a passkey decides since the first tap", async () => {
    const d = await deps();
    const { userId, token } = await person(d);
    const key = newKey();
    d.box.mode = "refuse";
    await tap(d, token, key);
    d.box.mode = "send";
    enrol(d.passkeys, userId, await softwarePasskey());
    d.clock.advance(GAP);
    await tap(d, token, key);
    expect(d.box.asked).toHaveLength(1);
  });

  it("never a code that can no longer pass: ended, or made with another OTP_PEPPER", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    d.box.mode = "refuse";
    await tap(d, token, key);
    d.box.mode = "send";
    d.clock.advance(GAP);
    // Used up between the repeat's answer and the work after it.
    const claim = d.emails.claimHandover.bind(d.emails);
    d.emails.claimHandover = async (id, ...limits) => {
      await d.emails.endChallenge(id);
      return claim(id, ...limits);
    };
    await tap(d, token, key);
    expect(d.box.asked).toHaveLength(1);
    d.emails.claimHandover = claim;

    const second = newKey();
    d.box.mode = "refuse";
    await tap(d, token, second);
    d.box.mode = "send";
    d.clock.advance(GAP);
    d.otpHasher = otpHasherFrom("another-otp-pepper-not-real-0123456789ab");
    await tap(d, token, second);
    expect(d.box.emails).toEqual([]);
    expect(d.logs.join("\n")).toContain("email_code_send_failed");
  });
});

describe("a repeat tells nothing: not an email, not a failed send (no oracle)", () => {
  /** What the caller can see of a repeated tap: both answers, and a wrong try after them. */
  async function seen(arrange: (d: Deps) => Promise<{ token: string }>) {
    const d = await deps();
    const { token } = await arrange(d);
    const key = newKey();
    const works: number[] = [];
    const answers: unknown[] = [];
    for (let i = 0; i < 5; i += 1) {
      const later: Promise<void>[] = [];
      answers.push(
        await createHandlers(d).startEmailCode({ token, idempotencyKey: key }, meta(), (work) =>
          later.push(work),
        ),
      );
      works.push(later.length);
      await Promise.all(later);
      d.clock.advance(GAP);
    }
    const code = d.box.asked[0]?.code ?? "123456";
    const wrong = await finish(d, token, wrongOf(code)).catch(
      (e: unknown) => (e as { code: string }).code,
    );
    return { answers, works, wrong, rows: d.emails.challenges.length };
  }

  it("the same answers, the same work after them, with or without an email or a send that worked", async () => {
    const expected = await seen((d) => person(d));
    expect(expected.wrong).toBe("OTP_INCORRECT");
    expect(expected.works).toEqual([1, 1, 1, 1, 1]);
    expect(expected.rows).toBe(1);
    const others: ((d: Deps) => Promise<{ token: string }>)[] = [
      (d) => person(d, false),
      (d) => {
        d.box.mode = "refuse";
        return person(d);
      },
      (d) => {
        d.box.mode = "lose";
        return person(d);
      },
      async (d) => {
        const s = await person(d);
        enrol(d.passkeys, s.userId, await softwarePasskey());
        return s;
      },
    ];
    for (const other of others) await expect(seen(other)).resolves.toEqual(expected);
  });

  it("the repeat is answered before anything is looked up or sent, as the first tap is", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    d.box.mode = "refuse";
    await tap(d, token, key);
    d.box.mode = "send";
    d.clock.advance(GAP);
    const order: string[] = [];
    const claim = d.emails.claimHandover.bind(d.emails);
    d.emails.claimHandover = async (id, ...limits) => {
      const claimed = await claim(id, ...limits);
      order.push("claimed");
      return claimed;
    };
    let open: () => void = () => undefined;
    d.box.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const later: Promise<void>[] = [];
    await createHandlers(d).startEmailCode({ token, idempotencyKey: key }, meta(), (work) => {
      order.push("answering");
      later.push(work);
    });
    expect(order[0]).toBe("answering");
    expect(d.box.emails).toEqual([]);
    open();
    await Promise.all(later);
    expect(d.box.emails).toHaveLength(1);
  });

  it("the work after a repeat never rejects: a database that fails is logged", async () => {
    const d = await deps();
    const { token } = await person(d);
    const key = newKey();
    const first = await tap(d, token, key);
    d.emails.claimHandover = () => Promise.reject(new Error("db down"));
    await expect(tap(d, token, key)).resolves.toEqual(first);
    expect(d.logs.join("\n")).toContain("email_code_send_failed");
  });
});

describe("codeFor: the code a challenge always gives", () => {
  const codeFor = (pepper: string) => (id: string) =>
    otpHasherFrom(pepper)?.codeFor(id) ?? Promise.reject(new Error("no pepper"));
  const ours = codeFor("test-otp-pepper-not-real-0123456789abcdef");
  const theirs = codeFor("other-otp-pepper-not-real-0123456789abcde");

  it("is the same for the same id and pepper, and says nothing without the pepper", async () => {
    const id = uuidv7();
    const code = await ours(id);
    expect(code).toMatch(/^\d{6}$/);
    await expect(ours(id)).resolves.toBe(code);
    const ids = Array.from({ length: 20 }, () => uuidv7());
    const codes = await Promise.all(ids.map(ours));
    expect(codes).not.toEqual(await Promise.all(ids.map(theirs)));
    expect(new Set(codes).size).toBeGreaterThan(15);
  });

  it("is spread over all six digits, leading zeros included", async () => {
    const codes = await Promise.all(Array.from({ length: 2000 }, () => ours(uuidv7())));
    expect(codes.every((code) => /^\d{6}$/.test(code))).toBe(true);
    for (let place = 0; place < 6; place += 1) {
      const counts = new Map<string, number>();
      for (const code of codes)
        counts.set(code[place] ?? "", (counts.get(code[place] ?? "") ?? 0) + 1);
      // 200 expected of each; 100 to 300 is over 7 standard deviations either way.
      expect(counts.size).toBe(10);
      for (const n of counts.values()) {
        expect(n).toBeGreaterThan(100);
        expect(n).toBeLessThan(300);
      }
    }
  });
});
