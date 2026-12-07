import { describe, expect, it } from "vitest";

import { Config } from "../src/config";
import { checkEnv } from "../src/lib/env";
import {
  FAKE_OPT_OUT_HASH_KEY,
  FAKE_OUR_NUMBER,
  FAKE_PROFILE_ID,
  FAKE_TELNYX_API_KEY,
  FAKE_TELNYX_PUBLIC_KEY,
} from "./fake-keys";

const GOOD = {
  SERVICE_NAME: "messaging-gateway",
  ENVIRONMENT: "local",
  LOG_LEVEL: "info",
  TELNYX_PUBLIC_KEY: FAKE_TELNYX_PUBLIC_KEY,
  OPT_OUT_HASH_KEY: FAKE_OPT_OUT_HASH_KEY,
  TELNYX_API_KEY: FAKE_TELNYX_API_KEY,
  HEYDOVO_NUMBER_E164: FAKE_OUR_NUMBER,
  TELNYX_MESSAGING_PROFILE_ID: FAKE_PROFILE_ID,
};

const problem = (env: Record<string, unknown>) => {
  try {
    checkEnv(Config, env);
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};

describe("Config (docs/ENV.md)", () => {
  it("accepts the keys' shapes", () => {
    expect(checkEnv(Config, GOOD).TELNYX_PUBLIC_KEY).toBe(FAKE_TELNYX_PUBLIC_KEY);
  });

  it("refuses a missing or malformed key, naming it and never its value", () => {
    expect(problem({ ...GOOD, TELNYX_PUBLIC_KEY: undefined })).toBe(
      "Environment is not valid: TELNYX_PUBLIC_KEY: missing",
    );
    for (const bad of ["", "fake_public_key", "AAAA", `${FAKE_TELNYX_PUBLIC_KEY}A`]) {
      expect(problem({ ...GOOD, TELNYX_PUBLIC_KEY: bad })).toBe(
        "Environment is not valid: TELNYX_PUBLIC_KEY: invalid",
      );
    }
    for (const bad of ["short", "a".repeat(31), `${"a".repeat(20)} ${"a".repeat(20)}`]) {
      const message = problem({ ...GOOD, OPT_OUT_HASH_KEY: bad });
      expect(message).toBe("Environment is not valid: OPT_OUT_HASH_KEY: invalid");
      expect(message).not.toContain(bad);
    }
  });

  it("slice 2: the RCS agent is optional, WhatsApp templates are checked JSON", () => {
    const config = checkEnv(Config, GOOD);
    expect(config.TELNYX_RCS_AGENT_ID).toBe("");
    expect(config.WHATSAPP_TEMPLATES).toEqual({});
    const templates = { "order.ready_pickup": { en: { name: "order_ready_pickup", vars: ["a"] } } };
    expect(
      checkEnv(Config, { ...GOOD, WHATSAPP_TEMPLATES: JSON.stringify(templates) })
        .WHATSAPP_TEMPLATES,
    ).toEqual(templates);
    for (const bad of ["{", "[]", '{"Bad Key":{}}', '{"a.b":{"en":{"name":"x y","vars":[]}}}']) {
      expect(problem({ ...GOOD, WHATSAPP_TEMPLATES: bad })).toBe(
        "Environment is not valid: WHATSAPP_TEMPLATES: invalid",
      );
    }
    expect(problem({ ...GOOD, TELNYX_API_KEY: undefined })).toBe(
      "Environment is not valid: TELNYX_API_KEY: missing",
    );
    expect(problem({ ...GOOD, HEYDOVO_NUMBER_E164: "2045550100" })).toBe(
      "Environment is not valid: HEYDOVO_NUMBER_E164: invalid",
    );
  });

  it("D-162: iMessage is off by default and needs nothing; on, it needs the line's key, secret and channel", () => {
    expect(checkEnv(Config, GOOD).IMESSAGE_ENABLED).toBe("false");
    const on = {
      ...GOOD,
      IMESSAGE_ENABLED: "true",
      BLOOIO_LINE_API_KEY: "fake-blooio-line-key-0000000000",
      BLOOIO_WEBHOOK_SECRET: "whsec_fakefakefakefakefakefakefake0000",
      BLOOIO_CHANNEL_ID: "ch_test0000line",
    };
    expect(checkEnv(Config, on).BLOOIO_CHANNEL_ID).toBe("ch_test0000line");
    for (const name of ["BLOOIO_LINE_API_KEY", "BLOOIO_WEBHOOK_SECRET", "BLOOIO_CHANNEL_ID"]) {
      expect(problem({ ...on, [name]: undefined })).toBe(
        `Environment is not valid: ${name}: missing`,
      );
    }
    // An empty value is unset (a placeholder never stops the Worker): fine off, missing on.
    for (const name of ["BLOOIO_LINE_API_KEY", "BLOOIO_WEBHOOK_SECRET", "BLOOIO_CHANNEL_ID"]) {
      expect(
        checkEnv(Config, { ...GOOD, [name]: "" })[name as "BLOOIO_CHANNEL_ID"],
      ).toBeUndefined();
      expect(problem({ ...on, [name]: "" })).toBe(`Environment is not valid: ${name}: invalid`);
    }
    // Off, the secret alone may be set (the route then verifies and takes nothing).
    expect(
      checkEnv(Config, { ...GOOD, BLOOIO_WEBHOOK_SECRET: on.BLOOIO_WEBHOOK_SECRET })
        .BLOOIO_WEBHOOK_SECRET,
    ).toBe(on.BLOOIO_WEBHOOK_SECRET);
    const malformed: [string, string][] = [
      ["IMESSAGE_ENABLED", "yes"],
      ["BLOOIO_CHANNEL_ID", "+12045550199"],
      ["BLOOIO_WEBHOOK_SECRET", "short"],
      ["BLOOIO_LINE_API_KEY", "has a space in it 000000"],
    ];
    for (const [name, bad] of malformed) {
      expect(problem({ ...on, [name]: bad })).toBe(`Environment is not valid: ${name}: invalid`);
    }
  });
});
