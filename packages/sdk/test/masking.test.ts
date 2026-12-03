import { describe, expect, it } from "vitest";

import {
  digitRuns,
  luhn,
  maskSecrets,
  maskTranscript,
  spokenDigitsToText,
  templateFor,
} from "../src";
import type { ExposureCheck, MaskContext } from "../src";

const plain: MaskContext = { openPinLink: false, choosingPin: false };
const approving: MaskContext = { openPinLink: true, choosingPin: false };
const choosing: MaskContext = { openPinLink: true, choosingPin: true };

/** A check that answers from a table and records what it was sent. */
function checker(answers: Record<string, "pin" | "otp" | "none" | "unavailable">) {
  const calls: string[][] = [];
  const check: ExposureCheck = (candidates) => {
    calls.push([...candidates]);
    return Promise.resolve(candidates.map((candidate) => answers[candidate] ?? "none"));
  };
  return { check, calls };
}
const failing: ExposureCheck = () => Promise.reject(new Error("timeout 4821"));

describe("the §15 decision table", () => {
  it("pin: hidden, reported, exposed-warning template", async () => {
    const { check } = checker({ "4821": "pin" });
    const out = await maskSecrets("4821", plain, check);
    expect(out).toMatchObject({
      text: "[REDACTED]",
      redactions: ["pin"],
      exposed: ["pin"],
      checkFailed: false,
      template: "secret.exposed_warning",
    });
  });

  it("otp: hidden, reported, otp-in-chat template", async () => {
    const { check } = checker({ "482193": "otp" });
    const out = await maskSecrets("my code is 482193", plain, check);
    expect(out).toMatchObject({
      text: "my code is [REDACTED]",
      exposed: ["otp"],
      template: "secret.otp_in_chat",
    });
  });

  it("none on an ordinary number (rules a, c, d): left as it is", async () => {
    const { check } = checker({});
    expect((await maskSecrets("4821", plain, check)).text).toBe("4821");
    expect((await maskSecrets("buzzer code 4821", plain, check)).text).toBe("buzzer code 4821");
    expect((await maskSecrets("yes 4821", approving, check)).text).toBe("yes 4821");
  });

  it("none next to a secret word (rule b): hidden anyway, no reset, a reminder", async () => {
    const { check } = checker({});
    const out = await maskSecrets("my pin is 4821", plain, check);
    expect(out).toMatchObject({
      text: "my pin is [REDACTED]",
      redactions: ["other_secret"],
      exposed: [],
      checkFailed: false,
      template: "secret.reminder",
    });
  });

  it("unavailable: an ordinary number is hidden and asked again; next to a secret word, a reminder", async () => {
    const { check } = checker({ "4821": "unavailable" });
    expect(await maskSecrets("4821", plain, check)).toMatchObject({
      text: "[REDACTED]",
      redactions: ["unchecked_number"],
      template: "secret.number_hidden",
    });
    expect(await maskSecrets("4821", choosing, check)).toMatchObject({
      template: "secret.reminder",
    });
    expect(await maskSecrets("nip 4821", plain, check)).toMatchObject({
      redactions: ["other_secret"],
      checkFailed: false,
    });
  });

  it("a failed check hides and warns, never resets, and queues a re-check (D-050)", async () => {
    expect(await maskSecrets("4821", plain, failing)).toMatchObject({
      text: "[REDACTED]",
      redactions: ["unchecked_number"],
      exposed: [],
      checkFailed: true,
      recheckQueued: false,
      template: "secret.number_hidden",
    });
    const queued: string[][] = [];
    const recheck = (candidates: readonly string[]): Promise<void> => {
      queued.push([...candidates]);
      return Promise.resolve();
    };
    expect(await maskSecrets("password 4821", plain, failing, { recheck })).toMatchObject({
      text: "password [REDACTED]",
      redactions: ["other_secret"],
      exposed: [],
      checkFailed: true,
      recheckQueued: true,
      template: "secret.reminder",
    });
    expect(queued).toEqual([["4821"]]);
  });
});

describe("what is a candidate", () => {
  it("leaves refs, quantities, money, times, phone numbers and dates alone", async () => {
    const { check, calls } = checker({});
    for (const text of [
      "D4821",
      "2 bags",
      "500g of rice",
      "my pin is D4821",
      "pin $4821",
      "pin 4821%",
      "call 416-555-0121, pin",
      "pin at 12:30",
      "pin 1,250",
    ]) {
      await maskSecrets(text, plain, check);
    }
    expect(calls).toEqual([]);
  });

  it("a house number is only a candidate under one of the rules", async () => {
    const { check, calls } = checker({});
    expect((await maskSecrets("1250 Main St", plain, check)).text).toBe("1250 Main St");
    expect(calls).toEqual([]);
  });

  it("sends at most 3 candidates; a 4th is hidden unchecked, and 7-8 digits are never sent", async () => {
    const { check, calls } = checker({});
    // Separated by words: four groups split only by spaces would be read as one card number.
    const out = await maskSecrets("pin 1111 or 2222 or 3333 or 4444 or 12345678", plain, check);
    expect(calls).toEqual([["1111", "2222", "3333"]]);
    expect(out.text).toBe("pin [REDACTED] or [REDACTED] or [REDACTED] or [REDACTED] or [REDACTED]");
  });

  it("checks the first run only under an open PIN link (rule d)", async () => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskSecrets("yes 4821 then 5555", approving, check);
    expect(calls).toEqual([["4821"]]);
    expect(out.text).toBe("yes [REDACTED] then 5555");
  });

  it("calls the check once per message, never again on failure", async () => {
    let calls = 0;
    const check: ExposureCheck = () => {
      calls++;
      return Promise.reject(new Error("down"));
    };
    await maskSecrets("pin 4821", plain, check);
    expect(calls).toBe(1);
  });
});

describe("cards", () => {
  it("hides a card number in groups, by Luhn", async () => {
    const { check, calls } = checker({});
    for (const text of [
      "4111 1111 1111 1111",
      "4111-1111-1111-1111",
      "card 4111111111111111 thanks",
    ]) {
      const out = await maskSecrets(text, plain, check);
      expect(out.redactions).toEqual(["card"]);
      expect(out.exposed).toEqual(["card"]);
      expect(out.text).not.toMatch(/\d{4}/);
    }
    expect(calls).toEqual([]);
  });

  it("leaves a long number that fails Luhn", async () => {
    const { check } = checker({});
    expect((await maskSecrets("ref 4111111111111112", plain, check)).redactions).toEqual([]);
    expect(luhn("4111111111111111")).toBe(true);
  });
});

describe("digits of any script, and hidden characters", () => {
  it("reads fullwidth and Arabic-Indic digits, and removes exactly the original characters", async () => {
    const { check, calls } = checker({ "4821": "pin" });
    expect((await maskSecrets("４８２１", plain, check)).text).toBe("[REDACTED]");
    expect((await maskSecrets("٤٨٢١", plain, check)).text).toBe("[REDACTED]");
    expect(calls).toEqual([["4821"], ["4821"]]);
  });

  it("a zero-width character inside a number does not split it", async () => {
    const { check, calls } = checker({ "4821": "pin" });
    expect((await maskSecrets("48​21", plain, check)).text).toBe("[REDACTED]");
    expect(calls).toEqual([["4821"]]);
    expect(digitRuns("4‍821")[0]?.digits).toBe("4821");
  });
});

describe("the digits never leave the function", () => {
  it("not in the result, and not from a failing check's error", async () => {
    const out = await maskSecrets("my pin is 4821", plain, failing);
    expect(JSON.stringify(out)).not.toContain("4821");
  });

  it("picks the template from the kinds alone", () => {
    expect(templateFor(["card", "otp"], plain)).toBe("secret.exposed_warning");
    expect(templateFor([], plain)).toBeUndefined();
  });
});

describe("spoken digits (§23)", () => {
  it.each([
    ["my pin is four eight two one", "my pin is 4821"],
    ["quatre huit deux un", "4821"],
    ["forty-eight twenty-one", "4821"],
    ["double four two one", "4421"],
    ["four, eight, two, one.", "4821."],
    ["oh four eight two", "0482"],
    ["four thousand eight hundred twenty one", "4821"],
    ["four thousand eight hundred and twenty one", "4821"],
    ["quatre mille huit cent vingt et un", "4821"],
    ["four 8 two 1", "4821"],
    ["forty eight hundred twenty one", "4821"],
    ["four eight. two one", "4821"],
    ["un deux trois quatre", "1234"],
    ["quatre-vingt-dix-sept douze", "9712"],
    ["soixante-dix-huit vingt et un", "7821"],
    ["four oh two one", "4021"],
    ["four for two one", "4421"],
  ])("%j -> %j", (spoken, written) => {
    expect(spokenDigitsToText(spoken)).toBe(written);
  });

  it.each([
    "one bag please",
    "I need four bags for two people",
    "it's new, neuf",
    "for two",
    "trois pommes",
    "oh no",
    "in ten to fifteen minutes",
    "I need ten to twelve wings",
    "in 10 to 15 minutes",
    "five to ten minutes",
    "$20 for 2 bags",
    "4 for 20 dollars",
    "a hundred bags",
  ])("leaves %j alone", (spoken) => {
    expect(spokenDigitsToText(spoken)).toBe(spoken);
  });

  it("feeds masking: a spoken PIN is caught like a typed one", async () => {
    const { check } = checker({ "4821": "pin" });
    const out = await maskSecrets(spokenDigitsToText("my pin is four eight two one"), plain, check);
    expect(out.text).toBe("my pin is [REDACTED]");
  });
});

describe("security review cases (2026-11-30)", () => {
  it.each([
    "4111  1111 1111 1111",
    "4111\u00A01111\u00A01111\u00A01111",
    "4111\n1111\n1111\n1111",
    "4111\t1111\t1111\t1111",
    "4111.1111.1111.1111",
    "4111/1111/1111/1111",
    "4111 - 1111 - 1111 - 1111",
    "4111\u20131111\u20131111\u20131111",
    "4111\u200B 1111 1111 1111",
    "41111111111111111225",
  ])("hides a card written with other separators: %j", async (text) => {
    const { check } = checker({});
    const out = await maskSecrets(text, plain, check);
    expect(out.redactions).toContain("card");
    expect(out.text).not.toMatch(/\d{4}/);
  });

  it("stays linear on very long inputs", async () => {
    const { check } = checker({});
    // This process's own CPU time, not the wall clock: CI runs every package's tests at once, and
    // their load must not count against this guard (a quadratic pattern would still take minutes).
    const started = process.cpuUsage();
    await maskSecrets(`pin ${"1 ".repeat(100_000)}`, plain, check);
    await maskSecrets("4111 ".repeat(50_000), plain, check);
    const used = process.cpuUsage(started);
    expect((used.user + used.system) / 1000).toBeLessThan(5_000);
    // The guard is the CPU budget above; the wall-clock timeout only stops a hang, so CI's load
    // (which can stretch this past vitest's default 5 s) does not fail it.
  }, 60_000);

  it.each([
    ["pin4821", "pin[REDACTED]"],
    ["my pin's 4821", "my pin's [REDACTED]"],
    ["l'otp 4821", "l'otp [REDACTED]"],
    ["pins 4821", "pins [REDACTED]"],
    ["pin 4821/2", "pin [REDACTED]/2"],
  ])("checks a PIN next to a secret word written any way: %j", async (text, masked) => {
    const { check, calls } = checker({ "4821": "pin" });
    expect((await maskSecrets(text, plain, check)).text).toBe(masked);
    expect(calls).toEqual([["4821"]]);
  });

  it("checks a PIN glued to a reply under an open link", async () => {
    const { check } = checker({ "4821": "pin" });
    expect((await maskSecrets("yes4821", approving, check)).text).toBe("yes[REDACTED]");
  });

  it.each([
    "pin 4 8 2 1",
    "pin 48 21",
    "pin 4-8-2-1",
    "4\uFE0F\u20E38\uFE0F\u20E32\uFE0F\u20E31\uFE0F\u20E3",
    "\u2463\u2467\u2461\u2460",
  ])("reads digits written in pieces or as symbols: %j", async (text) => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskSecrets(text, plain, check);
    expect(calls).toEqual([["4821"]]);
    expect(out.text).not.toMatch(/[0-9\u2460-\u2468]/u);
  });

  it("never checks a piece of a spaced phone number, even under an open link", async () => {
    const { check, calls } = checker({});
    await maskSecrets("call me at 416 555 0121", approving, check);
    expect(calls).toEqual([]);
  });

  it("checks the same number once", async () => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskSecrets("pin 4821 again 4821", plain, check);
    expect(calls).toEqual([["4821"]]);
    expect(out.text).toBe("pin [REDACTED] again [REDACTED]");
  });

  it("a date is a longer number, never a candidate, even next to a secret word (§15)", async () => {
    const { check, calls } = checker({});
    const out = await maskSecrets("pin 2026-11-30", plain, failing);
    expect(out.checkFailed).toBe(false);
    expect(out.text).toBe("pin 2026-11-30");
    await maskSecrets("delivery on 2026-11-30 code 4821", plain, check);
    expect(calls).toEqual([["4821"]]);
  });
});

describe("security re-review cases (2026-11-30)", () => {
  it.each([
    "pin 4821 204-555-0142",
    "my pin is 4821. 204 555 0142 is my cell",
    "pin 4821 2026-12-01",
    "pin 4821 500g",
    "my pin is 4821 2pm delivery",
    "pin 4821 3 times",
    "pin 4821ok",
  ])("a PIN next to another number is still checked: %j", async (text) => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskSecrets(text, plain, check);
    expect(calls[0]).toContain("4821");
    expect(out.exposed).toContain("pin");
    expect(out.text).not.toContain("4821");
  });

  it.each(["yes 4821 647 555 0199", "yes 4821 2 bags", "yes 4821 12", "yes 4821 10 min"])(
    "under an open link the PIN is the number checked: %j",
    async (text) => {
      const { check, calls } = checker({ "4821": "pin" });
      const out = await maskSecrets(text, approving, check);
      expect(calls).toEqual([["4821"]]);
      expect(out.text).not.toContain("4821");
    },
  );

  it("checks the PIN after the bare word code, not a number made from it and its neighbour", async () => {
    const { check, calls } = checker({ "4821": "pin" });
    await maskSecrets("code 4821 2", plain, check);
    expect(calls).toEqual([["4821"]]);
  });

  it("never reads several phone numbers as a card", async () => {
    const { check } = checker({});
    const out = await maskSecrets("416 555 0121 647 555 0199 204 555 0142", plain, check);
    expect(out.redactions).toEqual([]);
    const reply = await maskSecrets("yes 4821 416 555 0121", approving, check);
    expect(reply.redactions).not.toContain("card");
  });

  it("a hyphenated word is not a secret word", async () => {
    const { check, calls } = checker({});
    expect((await maskSecrets("push-pin 1250 Main", plain, check)).text).toBe("push-pin 1250 Main");
    expect(calls).toEqual([]);
  });
});

describe("security re-review follow-ups (2026-11-30)", () => {
  it.each([
    ["pin 4 8 2 1 555 0142", "4821"],
    ["pin 48 21 555-0142", "4821"],
    ["pin 48 21 416 555 0121", "4821"],
  ])("a PIN in pieces right before a phone number is still checked: %j", async (text, pin) => {
    const { check, calls } = checker({ [pin]: "pin" });
    const out = await maskSecrets(text, plain, check);
    expect(calls[0]).toContain(pin);
    expect(out.exposed).toContain("pin");
  });

  it.each(["call (416) 555-0121", "call 416.555.0121", "call +1 416 555 0121"])(
    "the end of a phone number is not checked under an open link: %j",
    async (text) => {
      const { check, calls } = checker({});
      const out = await maskSecrets(text, approving, check);
      expect(calls).toEqual([]);
      expect(out.text).toBe(text);
    },
  );

  it.each(["yes it is 1 250 $ right", "yes 2500 % sure", "yes 25 % off 4821"])(
    "money and percentages written the French way are not PINs: %j",
    async (text) => {
      const { check, calls } = checker({ "4821": "pin" });
      await maskSecrets(text, approving, check);
      expect(calls.flat()).not.toContain("1250");
      expect(calls.flat()).not.toContain("2500");
    },
  );

  it("a number before a dollar amount is still a candidate", async () => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskSecrets("my pin is 4821 $50 top up", plain, check);
    expect(calls[0]).toContain("4821");
    expect(out.text).not.toContain("4821");
  });

  it.each([
    ["four eight two oh", "4820"],
    ["four eight two for", "4824"],
    ["quatre mille quatre cent vingt et un", "4421"],
    ["mille quatre cents", "1400"],
    ["deux mille cent", "2100"],
  ])("spoken %j -> %j", (text, digits) => {
    expect(spokenDigitsToText(text)).toBe(digits);
  });

  it.each(["fifty cents", "twenty five cents", "fifty cent", "two to twenty"])(
    "spoken %j stays words",
    (text) => {
      expect(spokenDigitsToText(text)).toBe(text);
    },
  );
});

describe("third security review cases (2026-11-30)", () => {
  it.each([
    ["my pin-code is 4821", "4821"],
    ["pin-code 4821", "4821"],
    ["code-pin 4821", "4821"],
    ["mot-de-passe 4821", "4821"],
    ["verification-code 482913", "482913"],
    ["security-code: 482913", "482913"],
    ["one-time-password 482913", "482913"],
  ])("a hyphenated secret word counts: %j", async (text, secret) => {
    const { check, calls } = checker({ "4821": "pin", "482913": "otp" });
    const out = await maskSecrets(text, plain, check);
    expect(calls[0]).toContain(secret);
    expect(out.text).not.toContain(secret);
  });

  it.each(["pin 2045550142 4821", "otp 482913 4821", "code 482913 4821"])(
    "a long number right before a PIN does not make it part of a phone number: %j",
    async (text) => {
      const { check, calls } = checker({ "4821": "pin" });
      const out = await maskSecrets(text, plain, check);
      expect(calls[0]).toContain("4821");
      expect(out.text).not.toMatch(/(^|\D)4821(\D|$)/);
    },
  );

  it.each([
    ["yes 4821 i said 4821", "yes [REDACTED] i said [REDACTED]", approving],
    ["4821 4821", "[REDACTED] [REDACTED]", approving],
    ["pin: 4821 order D4821", "pin: [REDACTED] order D[REDACTED]", plain],
  ])("a confirmed PIN is hidden everywhere in the message: %j", async (text, masked, context) => {
    const { check } = checker({ "4821": "pin" });
    expect((await maskSecrets(text, context, check)).text).toBe(masked);
  });

  it.each(["my pin is 4,8,2,1", "pin 4, 8, 2, 1", "pin 4 - 8 - 2 - 1", "pin 4/8/2/1"])(
    "next to a secret word, pieces may be split by commas, slashes or spaced dashes: %j",
    async (text) => {
      const { check, calls } = checker({ "4821": "pin" });
      const out = await maskSecrets(text, plain, check);
      expect(calls[0]).toContain("4821");
      expect(out.text).not.toMatch(/[0-9]/);
    },
  );

  it.each([
    "41111111 11111111",
    "411111 1111111111",
    "4111 1111 1111 11 11",
    "4 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1",
    "4111,1111,1111,1111",
  ])("hides a card in any shape but a phone number's: %j", async (text) => {
    const { check } = checker({});
    const out = await maskSecrets(text, plain, check);
    expect(out.redactions).toContain("card");
    expect(out.text).not.toMatch(/[0-9]/);
  });

  it.each([
    ["yes 4 8 2 1 2 bags", approving],
    ["yes 2 48 21", approving],
    ["pin 4 8 2 1 2 bags", plain],
  ])("a stray piece next to a PIN in pieces does not hide it: %j", async (text, context) => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskSecrets(text, context, check);
    expect(calls[0]).toContain("4821");
    expect(out.exposed).toContain("pin");
  });

  it("an OTP split in two groups is read whole next to a secret word, and alone", async () => {
    const { check } = checker({ "482913": "otp" });
    expect((await maskSecrets("otp 4829 13", plain, check)).exposed).toEqual(["otp"]);
    expect((await maskSecrets("4829 13", plain, check)).text).toBe("[REDACTED]");
  });

  it.each(["yes, 12.50 is fine", "ok deliver at 1030 pm", "12.50", "12:30"])(
    "a price or a time is not a candidate: %j",
    async (text) => {
      const { check, calls } = checker({});
      const out = await maskSecrets(text, approving, check);
      expect(calls).toEqual([]);
      expect(out.text).toBe(text);
    },
  );

  it.each([
    ["four eight um two one", "4821"],
    ["four eight, uh, two one", "4821"],
    ["four eight\u2026 two one", "4821"],
    ["four; eight; two; one", "4821"],
    ["double oh seven one", "0071"],
    ["triple oh one", "0001"],
    ["nought four eight two", "0482"],
    ["for eight two one", "4821"],
    ["my pin is 4,821", "my pin is 4821"],
    ["mille cent", "1100"],
  ])("spoken %j -> %j", (text, digits) => {
    expect(spokenDigitsToText(text)).toBe(digits);
  });

  it.each(["Thousand Island dressing", "mille mercis", "um four"])(
    "spoken %j stays words",
    (text) => {
      expect(spokenDigitsToText(text)).toBe(text);
    },
  );
});

describe("voice transcripts (maskTranscript)", () => {
  it.each([
    ["my pin is four eight two one", "my pin is [REDACTED]"],
    ["my pin is for eight two one", "my pin is [REDACTED]"],
    ["my pin is 4,821", "my pin is [REDACTED]"],
    ["my pin is four eight um two one thanks", "my pin is [REDACTED] thanks"],
  ])("hides a spoken PIN in the transcript's own words: %j", async (text, masked) => {
    const { check } = checker({ "4821": "pin" });
    expect((await maskTranscript(text, plain, check)).text).toBe(masked);
  });

  it("keeps spoken numbers that are not hidden as they were said", async () => {
    const { check, calls } = checker({});
    const text = "I work nine to five, five days a week";
    expect((await maskTranscript(text, approving, check)).text).toBe(text);
    expect(calls).toEqual([["9255"]]);
  });

  it("maps every hidden span back to the transcript, around converted words", async () => {
    const { check } = checker({ "4821": "pin" });
    const out = await maskTranscript(
      "pin four eight two one, card 4111 1111 1111 1111, again four eight two one",
      plain,
      check,
    );
    expect(out.text).toBe("pin [REDACTED], card [REDACTED_CARD], again [REDACTED]");
  });
});

describe("fourth security review cases (2026-11-30)", () => {
  it("stays linear on one long run of letters", async () => {
    const { check } = checker({});
    const started = Date.now();
    await maskSecrets("a".repeat(400_000), plain, check);
    await maskSecrets(`${"x".repeat(400_000)}-pi`, plain, check);
    await maskTranscript("a".repeat(400_000), plain, check);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it.each([
    ["mon nip est 4821 s'il vous pla\u00eet", plain],
    ["oui 4821 s'il vous pla\u00eet", approving],
    ["nip 4821 l'adresse est 12 rue X", plain],
    ["my pin is 4821 am i doing this right", plain],
    ["pin 4821 e-transfer please", plain],
    ["pin 4821 re my order", plain],
    ["pin 4821\ns'il vous plait", plain],
  ])("a word after a space is not a unit: %j", async (text, context) => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskSecrets(text, context, check);
    expect(calls[0]).toContain("4821");
    expect(out.text).not.toContain("4821");
  });

  it.each([
    ["otp 48-29-13", "482913"],
    ["otp 48.29.13", "482913"],
    ["code 48 29 13", "482913"],
    ["pin 12-34-56", "123456"],
    ["pin 4821.11.30", "4821"],
  ])("a code typed in pairs is not a date: %j", async (text, secret) => {
    const { check, calls } = checker({});
    await maskSecrets(text, plain, check);
    expect(calls.flat()).toContain(secret);
  });

  it.each([
    ["yes four eight two one, two bags of rice", approving],
    ["oh four eight two one", approving],
    ["four eight two one four eight two one", approving],
    ["pin four eight two one four eight two one", plain],
  ])("a spoken PIN next to other number words is still checked: %j", async (text, context) => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskTranscript(text, context, check);
    expect(calls[0]).toContain("4821");
    expect(out.exposed).toContain("pin");
    expect(out.text).not.toMatch(/four eight two one/);
  });

  it.each(["wallet-pin 4821", "my-pin is 4821", "debit-pin: 4821", "new-pin 4821", "e-pin 4821"])(
    "any hyphenated pin but an object counts: %j",
    async (text) => {
      const { check, calls } = checker({ "4821": "pin" });
      await maskSecrets(text, plain, check);
      expect(calls[0]).toContain("4821");
    },
  );

  it.each(["push-pin 1250 Main", "safety pin 1250 Main", "a rolling pin for 1250"])(
    "a pin that is an object is not a secret word: %j",
    async (text) => {
      const { check, calls } = checker({});
      expect((await maskSecrets(text, plain, check)).text).toBe(text);
      expect(calls).toEqual([]);
    },
  );

  it("one number costs one comparison unless a single stray digit sits beside it", async () => {
    const { check, calls } = checker({});
    await maskSecrets("code 12 34 56", plain, check);
    await maskSecrets("yes 12 34 56", approving, check);
    await maskSecrets("code 12.50 2 bags", plain, check);
    expect(calls).toEqual([["123456"], ["123456"]]);
  });

  it("a list of numbers next to a secret word is not one number", async () => {
    const out = await maskSecrets("my pin: 2, 12, 30 bags", plain, failing);
    expect(out.text).toBe("my pin: 2, 12, 30 bags");
    expect(out.checkFailed).toBe(false);
  });

  it.each(["call 4165550121 1207 main st", "pin 1250 2040 3311 4 8 2 1"])(
    "numbers that only add up to 13-19 digits are not a card unless printed like one: %j",
    async (text) => {
      const { check } = checker({});
      expect((await maskSecrets(text, plain, check)).redactions).not.toContain("card");
    },
  );

  it("a long tracking number is rarely a card; a card with its expiry glued on is", async () => {
    const { check } = checker({});
    let flagged = 0;
    let seed = 7;
    for (let index = 0; index < 500; index++) {
      let digits = "";
      for (let digit = 0; digit < 22; digit++) {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        digits += String(seed % 10);
      }
      if ((await maskSecrets(`tracking ${digits}`, plain, check)).redactions.includes("card")) {
        flagged += 1;
      }
    }
    expect(flagged).toBeLessThan(25);
    expect((await maskSecrets("41111111111111111225", plain, check)).redactions).toEqual(["card"]);
  });

  it("check slots go in text order", async () => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskSecrets("pin 4 8 2 1 then 1250 main apt 2040 buzzer 3311", plain, check);
    expect(calls[0]?.[0]).toBe("4821");
    expect(out.exposed).toContain("pin");
  });
});

describe("fifth security review cases (2026-11-30)", () => {
  it.each([
    "my card is forty one eleven eleven eleven eleven eleven eleven eleven",
    "card four one one one double one double one double one double one double one double one",
    "card number four one one one, eleven eleven, one one one one, one one one one",
  ])("a card said in any groups is hidden: %j", async (text) => {
    const { check } = checker({});
    const out = await maskTranscript(text, plain, check);
    expect(out.redactions).toContain("card");
    expect(out.text).not.toMatch(/eleven|one one/);
  });

  it.each([
    "41111111111111114111111111111111",
    "4111111111111111122027123",
    "3056 9309 0259 04",
    "4222 2222 22222",
  ])("hides a card written any way people write one: %j", async (text) => {
    const { check } = checker({});
    const out = await maskSecrets(text, plain, check);
    expect(out.redactions).toEqual(["card"]);
    expect(out.text).not.toMatch(/[0-9]/);
  });

  it("three numbers and four digits are not a card", async () => {
    const { check } = checker({});
    expect((await maskSecrets("4250 2040 3311 4 8 2 5", plain, check)).redactions).not.toContain(
      "card",
    );
  });

  it.each(["yes 4 8 2 1 12 eggs", "yes 12 4 8 2 1", "yes 4 8 2 1 4 8 2 1 then 1250 main"])(
    "a PIN in pieces is checked beside another number or given twice: %j",
    async (text) => {
      const { check, calls } = checker({ "4821": "pin" });
      const out = await maskSecrets(text, approving, check);
      expect(calls[0]).toContain("4821");
      expect(out.text).not.toMatch(/4 8 2 1/);
    },
  );

  it.each([
    "yes four eight two one twelve eggs please",
    "yes four eight two one four eight two one deliver to 1250 main",
  ])("the same in voice: %j", async (text) => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskTranscript(text, approving, check);
    expect(calls[0]).toContain("4821");
    expect(out.text).not.toMatch(/four eight two one/);
  });

  it.each(["ok on my hat. pin 4821", "it's Bobby, pin 4821"])(
    "an object word counts only right before pin: %j",
    async (text) => {
      const { check, calls } = checker({ "4821": "pin" });
      await maskSecrets(text, plain, check);
      expect(calls[0]).toContain("4821");
    },
  );

  it.each(["my pin is 4821 pm me when done", "pin 4821 min", "nip 4821 g"])(
    "next to a secret word a unit after a space does not exempt the number: %j",
    async (text) => {
      const { check, calls } = checker({ "4821": "pin" });
      await maskSecrets(text, plain, check);
      expect(calls[0]).toContain("4821");
    },
  );

  it.each([
    ["code 48.29.13", plain, "482913"],
    ["yes 48.29.13", approving, "482913"],
    ["otp 12-11-30", plain, "121130"],
    ["otp 10.12.25", plain, "101225"],
    ["pin 4-8-21", plain, "4821"],
  ])("a code in pairs is checked next to a code word: %j", async (text, context, secret) => {
    const { check, calls } = checker({});
    await maskSecrets(text, context, check);
    expect(calls.flat()).toContain(secret);
  });

  it("a 6-digit number in single digits costs one comparison, typed or spoken", async () => {
    const { check, calls } = checker({});
    await maskSecrets("code 1 2 3 4 5 6", plain, check);
    await maskSecrets("ok 1 2 3 4 5 6", approving, check);
    await maskTranscript("code one two three four five six", plain, check);
    expect(calls).toEqual([["123456"], ["123456"], ["123456"]]);
  });

  it("a reading of the first number gets a slot before later numbers", async () => {
    const { check, calls } = checker({ "4821": "pin" });
    await maskSecrets("pin 4 8 2 1 2 then 1250 apt 2040 buzzer 3311", plain, check);
    expect(calls[0]).toContain("4821");
  });
});

describe("sixth security review cases (2026-11-30)", () => {
  it("a card half typed and half spoken is hidden", async () => {
    const { check } = checker({});
    const out = await maskTranscript("my card 4111 1111 1111 one one one one ok", plain, check);
    expect(out.redactions).toContain("card");
    expect(out.text).toBe("my card [REDACTED_CARD] ok");
  });

  it("a half-spoken card never takes the check slots from a spoken PIN", async () => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskTranscript(
      "card 4539 1488 0343 six four six seven pin four eight two one",
      plain,
      check,
    );
    expect(calls).toEqual([["4821"]]);
    expect(out.exposed).toEqual(expect.arrayContaining(["pin", "card"]));
    expect(out.text).toBe("card [REDACTED_CARD] pin [REDACTED]");
    const other = await maskTranscript(
      "my code for the card 4539 1488 0343 six four six seven",
      plain,
      check,
    );
    expect(calls).toHaveLength(1);
    expect(other.text).toBe("my code for the card [REDACTED_CARD]");
  });

  it.each(["code 482913 pm me if it fails", "the code is 4821 min"])(
    "next to the word code a unit after a space does not exempt the number: %j",
    async (text) => {
      const { check, calls } = checker({});
      await maskSecrets(text, plain, check);
      expect(calls).toHaveLength(1);
    },
  );
});

describe("final voice review cases (2026-11-30)", () => {
  it.each([
    "my card is forty one eleven eleven eleven eleven eleven eleven eleven, one two three",
    "my card is forty one eleven eleven eleven eleven eleven eleven eleven one two three",
    "pin card forty one eleven eleven eleven eleven eleven eleven eleven forty eight twenty one",
    "card 4111 1111 1111 one one one one, four eight two one",
  ])("a spoken card with more digits after it is hidden: %j", async (text) => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskTranscript(text, plain, check);
    expect(out.redactions).toContain("card");
    expect(out.text).not.toMatch(/eleven|one one one one/);
    expect(calls.flat()).not.toContain("4111");
  });

  it("spoken digits glued to a typed card do not hide it", async () => {
    const { check } = checker({ "4821": "pin" });
    const out = await maskTranscript("4111 1111 1111 1111four eight two one", approving, check);
    expect(out.redactions).toContain("card");
    expect(out.text).not.toMatch(/1111/);
  });
});

describe("voice card readings (2026-11-30)", () => {
  it.each([
    "card forty-one, eleven, eleven, eleven, eleven, eleven, eleven, eleven",
    "card forty-one eleven. eleven eleven eleven eleven eleven eleven",
  ])("a card spoken in pairs with pauses is hidden: %j", async (text) => {
    const { check } = checker({});
    const out = await maskTranscript(text, plain, check);
    expect(out.redactions).toContain("card");
    expect(out.text).not.toMatch(/eleven/);
  });

  it("spoken digits glued through an invisible character do not hide a typed card", async () => {
    const { check } = checker({});
    const out = await maskTranscript("pin four eight two one\u200B4111111111111111", plain, check);
    expect(out.redactions).toContain("card");
    expect(out.text).not.toMatch(/4111/);
  });
});

describe("voice card readings, last review (2026-11-30)", () => {
  it.each([
    "my card four eight two one 4\u200B111 1111 1111 1111",
    "pin four eight two one 4\uFE0F\u20E3111111111111111",
    "my card is two, forty-one, eleven, eleven, eleven, eleven, eleven, eleven, eleven",
    "pin four eight two one, forty-one, eleven, eleven, eleven, eleven, eleven, eleven, eleven, on my card",
    "pin four eight two one forty-one eleven eleven eleven eleven eleven eleven eleven on my visa",
  ])("a card next to spoken digits is hidden: %j", async (text) => {
    const { check, calls } = checker({});
    const out = await maskTranscript(text, plain, check);
    expect(out.redactions).toContain("card");
    expect(out.text).not.toMatch(/1111|eleven/);
    expect(calls.flat().some((digits) => digits.includes("111"))).toBe(false);
  });
});

describe("voice cards said digit by digit (2026-11-30)", () => {
  it.each([
    "pin card four one one one one one one one one one one one one one one one four eight two one",
    "four eight two one four one one one one one one one one one one one one one one one my card",
    "pin forty-eight twenty-one forty-one eleven eleven eleven eleven eleven eleven eleven card",
    "debit four one one one eleven eleven eleven eleven eleven eleven one two three four",
  ])("a card said in one breath with other digits is hidden: %j", async (text) => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskTranscript(text, approving, check);
    expect(out.redactions).toContain("card");
    expect(out.text).not.toMatch(/one one one one|eleven/);
    expect(calls.flat().some((digits) => digits.includes("111"))).toBe(false);
  });

  it("a first ASCII digit then other digits stays one typed number", async () => {
    const { check } = checker({});
    const out = await maskTranscript(
      "pin four eight two one 4\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11",
      plain,
      check,
    );
    expect(out.redactions).toContain("card");
  });
});

describe("owner decisions on masking (D-050)", () => {
  it("a re-check that fails to queue is swallowed and leaks nothing", async () => {
    const out = await maskSecrets("pin 4821", plain, failing, {
      recheck: () => Promise.reject(new Error("queue down 4821")),
    });
    expect(out).toMatchObject({ checkFailed: true, recheckQueued: false, exposed: [] });
    expect(JSON.stringify(out)).not.toContain("4821");
  });

  it.each([
    "drop a pin at 1250 Main",
    "I dropped the pin at 4821",
    "pin at 4821 please",
    "pin location 4821",
    "the map pin is 4821",
  ])("a map pin is not a PIN: %j", async (text) => {
    const out = await maskSecrets(text, plain, failing);
    expect(out.text).toBe(text);
    expect(out.checkFailed).toBe(false);
  });

  it("in a shared location's label, pin is a map pin", async () => {
    const { check, calls } = checker({});
    const out = await maskSecrets("Pin 4821", { ...plain, location: true }, check);
    expect(out.text).toBe("Pin 4821");
    expect(calls).toEqual([]);
  });

  it.each([
    "pin 4821, deliver to 1250 Main St",
    "nip 4821 au 1250, rue Sainte-Catherine",
    "pin 4821 then 1250 boul. Saint-Laurent",
  ])("a house number before a street word is not a candidate: %j", async (text) => {
    const { check, calls } = checker({});
    await maskSecrets(text, plain, check);
    expect(calls).toEqual([["4821"]]);
  });

  it.each(["yes 1250 Main", "code 1250 rue Sainte-Catherine", "1250 Main St"])(
    "an address is never checked: %j",
    async (text) => {
      const { check, calls } = checker({});
      const out = await maskSecrets(text, approving, check);
      expect(calls).toEqual([]);
      expect(out.text).toBe(text);
    },
  );

  it("split groups next to a code word join and are checked, a house number after them is not", async () => {
    const { check, calls } = checker({ "482913": "otp" });
    await maskSecrets("pin 482 913", plain, check);
    const out = await maskSecrets("the code is 482 913 1250 main", plain, check);
    expect(calls).toEqual([["482913"], ["482913"]]);
    expect(out.text).toBe("the code is [REDACTED] 1250 main");
  });

  it.each(["yes 4821", "my pin is 4821", "4821"])(
    "while a PIN is being chosen nothing is checked and the digits are hidden: %j",
    async (text) => {
      const { check, calls } = checker({ "4821": "pin" });
      const out = await maskSecrets(text, choosing, check);
      expect(calls).toEqual([]);
      expect(out).toMatchObject({
        redactions: ["other_secret"],
        exposed: [],
        checkFailed: false,
        template: "secret.reminder",
      });
      expect(out.text).not.toContain("4821");
    },
  );

  it("voice without card words: a run longer than a card is never read as one", async () => {
    const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
    const { check } = checker({});
    let seed = 5;
    let cards = 0;
    for (let index = 0; index < 200; index++) {
      const spoken = Array.from({ length: 20 }, () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return words[seed % 10];
      }).join(" ");
      if ((await maskTranscript(`call ${spoken}`, plain, check)).redactions.includes("card")) {
        cards += 1;
      }
    }
    expect(cards).toBe(0);
    const pinThenCard =
      "four eight two one four one one one one one one one one one one one one one one one";
    expect((await maskTranscript(pinThenCard, plain, check)).redactions).not.toContain("card");
  });

  it("voice: a card said whole is hidden without card words, and a phone number never is", async () => {
    const { check } = checker({});
    const card = await maskTranscript(
      "it is four one one one one one one one one one one one one one one one",
      plain,
      check,
    );
    expect(card.redactions).toContain("card");
    const phone = await maskTranscript(
      "call four one six five five five oh one two one",
      plain,
      check,
    );
    expect(phone.redactions).not.toContain("card");
  });
});

describe("D-050 review cases (2026-11-30)", () => {
  it.each([
    "pin 4821 main",
    "my pin is 4821 main account",
    "my pin is 4821 dr smith told me",
    "pin 4821 drive safe",
    "password 4821 main",
    "otp 482913 main",
    "pin 4821\nMain St",
  ])(
    "next to a secret word a number before a street word is hidden, never checked: %j",
    async (text) => {
      const { check, calls } = checker({ "4821": "pin", "482913": "otp" });
      const out = await maskSecrets(text, plain, check);
      expect(calls).toEqual([]);
      expect(out.text).not.toMatch(/4821|482913/);
      expect(out.exposed).toEqual([]);
    },
  );

  it("a PIN and an address in one message: the PIN is checked, the address stays", async () => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskSecrets("my pin is 4821, deliver to 1250 Main St", plain, check);
    expect(calls).toEqual([["4821"]]);
    expect(out.text).toBe("my pin is [REDACTED], deliver to 1250 Main St");
  });

  it.each([
    "is my pin at risk? it is 4821",
    "my pin at the bank is 4821",
    "I dropped my pin 4821",
    "my pin, at last: 4821",
  ])("only a real map pin is exempt: %j", async (text) => {
    const { check, calls } = checker({ "4821": "pin" });
    const out = await maskSecrets(text, plain, check);
    expect(calls[0]).toContain("4821");
    expect(out.text).not.toContain("4821");
  });

  it("a word that starts like a street word is not one", async () => {
    const { check, calls } = checker({ "4821": "pin" });
    await maskSecrets(`pin 4821${" ".repeat(6)}mainly`, plain, check);
    expect(calls).toEqual([["4821"]]);
  });

  it.each([
    ["4821 or 9173", "[REDACTED] or [REDACTED]"],
    [
      "use 4821 and 482913 and 9173 and 7777",
      "use [REDACTED] and [REDACTED] and [REDACTED] and [REDACTED]",
    ],
    ["4821 main", "[REDACTED] main"],
    ["4821s", "[REDACTED]s"],
  ])("while a PIN is being chosen every number is hidden: %j", async (text, masked) => {
    const { check, calls } = checker({});
    const out = await maskSecrets(text, choosing, check);
    expect(out.text).toBe(masked);
    expect(calls).toEqual([]);
    expect(out.template).toBe("secret.reminder");
  });

  it("card words said earlier in the call count, and possessives are read", async () => {
    const { check } = checker({});
    const run =
      "four eight two one four one one one one one one one one one one one one one one one";
    expect((await maskTranscript(run, plain, check)).redactions).not.toContain("card");
    const earlier = await maskTranscript(run, { ...plain, cardWordsInCall: true }, check);
    expect(earlier.redactions).toContain("card");
    expect((await maskTranscript(`my card's number is ${run}`, plain, check)).redactions).toContain(
      "card",
    );
  });

  it("a re-check hook that never answers does not hold masking up", async () => {
    const started = Date.now();
    const out = await maskSecrets("pin 4821", plain, failing, {
      recheck: () => new Promise<void>(() => undefined),
    });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(out).toMatchObject({ checkFailed: true, recheckQueued: false });
  });
});

describe("prices while a PIN is being chosen (D-050)", () => {
  it.each(["yes, 12.50 is fine", "12.50", "12:30"])(
    "a price or a time with a point stays: %j",
    async (text) => {
      const { check } = checker({});
      expect((await maskSecrets(text, choosing, check)).text).toBe(text);
    },
  );
});

describe("D-050 re-review cases (2026-11-30)", () => {
  it.each([
    ["my pin is 4821, drop it at 1250 Main", "my pin is [REDACTED], drop it at 1250 Main"],
    ["pin 4821 1250 Main St", "pin [REDACTED] 1250 Main St"],
  ])("a delivery address after a PIN stays: %j", async (text, masked) => {
    const { check } = checker({ "4821": "pin" });
    expect((await maskSecrets(text, plain, check)).text).toBe(masked);
  });

  it.each(["pin 416 555 0121 main", "code 416 555 1212 main", "code 204 555 0142 main st"])(
    "a phone number before a street word is still a phone number: %j",
    async (text) => {
      const { check, calls } = checker({});
      const out = await maskSecrets(text, plain, check);
      expect(calls).toEqual([]);
      expect(out.text).toBe(text);
    },
  );
});

describe("D-050 final review cases (2026-11-30)", () => {
  it.each([
    "unit 12, pin 4821 main",
    "2 bags please, my pin is 4821 st",
    "call 416 555 0121, pin 4821 main",
    "1 pin 4821 main",
    "pin 0 4821 main",
    "1250 Main St, my pin is 4821 main account",
  ])("a PIN before a street word is hidden even after another number: %j", async (text) => {
    const { check } = checker({ "4821": "pin" });
    expect((await maskSecrets(text, plain, check)).text).not.toMatch(/(^|\D)4821(\D|$)/);
  });

  it.each([
    ["1250 Main St, my pin is 4821 main account", "1250 Main St"],
    ["1250 Main, pin 4821", "1250 Main"],
  ])("an address before the secret word stays: %j", async (text, kept) => {
    const { check } = checker({ "4821": "pin" });
    expect((await maskSecrets(text, plain, check)).text).toContain(kept);
  });

  it("a toll-free number before a street word stays a phone number", async () => {
    const { check, calls } = checker({});
    const out = await maskSecrets("pin 800 555 1250 main st", plain, check);
    expect(calls).toEqual([]);
    expect(out.text).toBe("pin 800 555 1250 main st");
  });
});
