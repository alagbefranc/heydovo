import { describe, expect, it } from "vitest";

import { fromTemplate } from "../src/messages";
import { detectLocale, emergencyHazard, redactionReply } from "../src/prechecks";

describe("emergency pre-check", () => {
  it("finds each hazard in English and French", () => {
    expect(emergencyHazard("I smell gas in the kitchen")).toBe("gas");
    expect(emergencyHazard("Ça sent le gaz chez moi")).toBe("gas");
    expect(emergencyHazard("the outlet is SPARKING")).toBe("electrical");
    expect(emergencyHazard("il y a des étincelles")).toBe("electrical");
    expect(emergencyHazard("water on the panel downstairs")).toBe("electrical");
    expect(emergencyHazard("my CO alarm is beeping")).toBe("carbon_monoxide");
    expect(emergencyHazard("la cuisine est en feu")).toBe("fire");
  });

  it("our own safety text sent back is no emergency, whole, quoted or cut; what follows it still is", () => {
    for (const locale of ["en", "fr"] as const) {
      for (const hazard of ["gas", "fire", "electrical", "carbon_monoxide"] as const) {
        const { text } = fromTemplate("emergency.safety_first", locale, { hazard });
        const first = text.split(". ")[0] ?? "";
        for (const back of [text, `You wrote: "${text}"`, `> ${first}.`, text.toUpperCase()]) {
          expect(emergencyHazard(back), back).toBeUndefined();
        }
        expect(emergencyHazard(`${text} There is a gas leak!`)).toBe("gas");
        expect(emergencyHazard(`La cuisine est en feu. ${text}`)).toBe("fire");
      }
    }
  });

  it("leaves ordinary requests alone", () => {
    for (const text of ["need a plumber for a dripping tap", "fireplace cleaning", "gas station"]) {
      expect(emergencyHazard(text), text).toBeUndefined();
    }
  });
});

describe("redaction templates (§15), from the kinds only", () => {
  it("maps each kind to its secret.* template", () => {
    expect(redactionReply(["pin"])).toEqual({
      key: "secret.exposed_warning",
      vars: { kind: "pin" },
    });
    expect(redactionReply(["card"])).toEqual({
      key: "secret.exposed_warning",
      vars: { kind: "card" },
    });
    expect(redactionReply(["otp"])).toEqual({ key: "secret.otp_in_chat", vars: {} });
    expect(redactionReply(["other_secret"])).toEqual({
      key: "secret.reminder",
      vars: { changePinLater: true },
    });
    expect(redactionReply(["unchecked_number"])).toEqual({
      key: "secret.number_hidden",
      vars: { changePinLater: true },
    });
    expect(redactionReply([])).toBeUndefined();
  });
});

describe("language", () => {
  it("switches only on a clear signal", () => {
    expect(detectLocale("Bonjour, j'ai besoin d'un plombier", "en")).toBe("fr");
    expect(detectLocale("hi, I need a plumber", "fr")).toBe("en");
    expect(detectLocale("D4821", "fr")).toBe("fr");
  });
});
