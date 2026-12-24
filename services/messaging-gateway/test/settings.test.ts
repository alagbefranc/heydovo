import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import wranglerJsonc from "../wrangler.jsonc?raw";
import type { Alert } from "../src/alerts";
import { ALERT_PREFIX, KILL_ALERTED_KEY, kvAlerter } from "../src/alerts";
import { createLogger } from "../src/lib/logger";
import { uuidv7 } from "../src/lib/ids";
import {
  compareAndReapply,
  DESIRED,
  desiredFor,
  driftDue,
  runDriftCheck,
  START_KEYWORDS,
  START_TEXT,
  STOP_KEYWORDS,
  STOP_TEXT,
} from "../src/settings";
import type { DriftDeps } from "../src/settings";
import type { Fetch } from "../src/telnyx-send";
import { asWorkerd, withoutIds } from "./helpers";
import { FAKE_OUR_NUMBER, FAKE_PROFILE_ID, FAKE_TELNYX_API_KEY } from "./fake-keys";

const WEBHOOK = "https://messaging-test.heydovo.com/webhooks/messaging";
const STOP_ID = "00000000-0000-4000-8000-0000000000b1";
const START_ID = "00000000-0000-4000-8000-0000000000b2";
const EXTRA_ID = "00000000-0000-4000-8000-0000000000b3";
const OTHER_PROFILE = "00000000-0000-4000-8000-0000000000ff";
const NOW = Date.parse("2026-12-03T12:05:00Z");
const PENDING_FLIP_KEY = "messaging-gateway:pending_flip";
const PROFILE_PATH = `/messaging_profiles/${FAKE_PROFILE_ID}`;
const RULES_PATH = `${PROFILE_PATH}/autoresp_configs`;
const NUMBER_PATH = `/phone_numbers/${encodeURIComponent(FAKE_OUR_NUMBER)}/messaging`;

/** Telnyx's live state for our resources, as the tests set it. */
function liveState() {
  return {
    profile: {
      id: FAKE_PROFILE_ID,
      webhook_url: WEBHOOK as string | null,
      webhook_failover_url: "" as string | null,
      webhook_api_version: "2",
      ai_assistant_id: null as string | null,
      features: {
        ai_opt_out_detection_enabled: false,
        auto_chunk_long_messages: true,
      } as Record<string, unknown>,
    },
    rules: {
      [STOP_ID]: {
        id: STOP_ID,
        op: "stop",
        country_code: "CA",
        keywords: [...STOP_KEYWORDS].reverse().map((k) => ` ${k.toLowerCase()}`),
        // Telnyx may hand back decomposed accents (NFD) and a trailing space: the same text.
        resp_text: `${STOP_TEXT.normalize("NFD")} `,
      },
      [START_ID]: {
        id: START_ID,
        op: "start",
        country_code: "CA",
        keywords: [...START_KEYWORDS],
        resp_text: START_TEXT,
      },
    } as Record<string, Record<string, unknown> | undefined>,
    number: {
      phone_number: FAKE_OUR_NUMBER,
      messaging_profile_id: FAKE_PROFILE_ID as string | null,
    },
    /** Telnyx answers 200 to a write but keeps the old values. */
    ignoreWrites: false,
  };
}

type Live = ReturnType<typeof liveState>;
type Failure = number | "throw" | undefined;
interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  auth: string | null;
  host: string;
  redirect: RequestInit["redirect"];
}

/** A Telnyx stand-in for our profile, its rules and our number. */
function telnyx(live: Live, fail: (method: string, path: string) => Failure) {
  const calls: Call[] = [];
  const fetcher: Fetch = (input, init) => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/v2/, "");
    const method = init.method ?? "GET";
    const body =
      typeof init.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    calls.push({
      method,
      path: path + url.search,
      ...(body ? { body } : {}),
      auth: new Headers(init.headers).get("authorization"),
      host: url.host,
      redirect: init.redirect,
    });
    const failure = fail(method, path);
    if (failure === "throw") return Promise.reject(new TypeError("network"));
    const answer = (status: number, data?: unknown) =>
      Promise.resolve(new Response(JSON.stringify(data === undefined ? {} : { data }), { status }));
    if (failure !== undefined) return answer(failure);
    const write = method !== "GET" && !live.ignoreWrites;
    if (path === PROFILE_PATH) {
      if (write) Object.assign(live.profile, body);
      return answer(200, live.profile);
    }
    if (path === RULES_PATH) return answer(200, Object.values(live.rules).filter(Boolean));
    const rule = /^\/messaging_profiles\/([^/]+)\/autoresp_configs\/([^/]+)$/.exec(path);
    if (rule?.[1] === FAKE_PROFILE_ID) {
      const id = rule[2] ?? "";
      if (live.rules[id] === undefined) return answer(404);
      if (write && method === "PUT") live.rules[id] = { id, ...body };
      if (write && method === "DELETE") {
        const gone = live.rules[id];
        live.rules[id] = undefined;
        return answer(200, gone);
      }
      return answer(200, live.rules[id]);
    }
    if (path === NUMBER_PATH) {
      if (write) Object.assign(live.number, body);
      return answer(200, live.number);
    }
    return answer(404);
  };
  return { calls, fetcher: asWorkerd(fetcher) };
}

function setup(
  options: {
    fail?: (method: string, path: string) => Failure;
    kv?: Record<string, string>;
    killSwitchOn?: boolean;
    flagFails?: boolean;
    alertFails?: boolean;
  } = {},
) {
  const live = liveState();
  const t = telnyx(live, options.fail ?? (() => undefined));
  const alerts: Alert[] = [];
  const lines: string[] = [];
  const kv = new Map(Object.entries(options.kv ?? {}));
  const state = { killSwitch: options.killSwitchOn ?? false, flagCalls: 0 };
  const deps: DriftDeps = {
    apiKey: FAKE_TELNYX_API_KEY,
    fetch: t.fetcher,
    now: () => NOW,
    log: createLogger({
      service: "messaging-gateway",
      correlationId: uuidv7(),
      sink: (l) => lines.push(l),
    }),
    desired: {
      profileId: FAKE_PROFILE_ID,
      numberE164: FAKE_OUR_NUMBER,
      webhookUrl: WEBHOOK,
      stopRuleId: STOP_ID,
      startRuleId: START_ID,
    },
    state: {
      get: (key) => Promise.resolve(kv.get(key) ?? null),
      put: (key, value) => {
        kv.set(key, value);
        return Promise.resolve();
      },
      delete: (key) => {
        kv.delete(key);
        return Promise.resolve();
      },
    },
    killSwitchOn: () => Promise.resolve(state.killSwitch),
    flagKillSwitch: () => {
      state.flagCalls += 1;
      if (options.flagFails) return Promise.reject(new Error("db down"));
      if (state.killSwitch) return Promise.resolve(false);
      state.killSwitch = true;
      return Promise.resolve(true);
    },
    alert: (alert) => {
      if (options.alertFails) return Promise.resolve(false);
      alerts.push(alert);
      if (alert.kind === "kill_switch_on") kv.set(KILL_ALERTED_KEY, "1");
      return Promise.resolve(true);
    },
  };
  const writes = () => t.calls.filter((c) => c.method !== "GET");
  return { deps, live, calls: t.calls, writes, alerts, lines, state, kv };
}

describe("the desired Telnyx state (in the repository)", () => {
  it("staging: our profile, number, the Worker's own route as webhook, and the two rules' ids", () => {
    expect(DESIRED.staging).toEqual({
      profileId: "4001a234-63ae-4013-bba4-0ed6ff2d871c",
      numberE164: "+14375633122",
      webhookUrl: "https://messaging-staging.heydovo.com/webhooks/messaging",
      stopRuleId: "d1f99eab-5d85-4089-ab6b-87dc4fdf41d0",
      startRuleId: "e4d1abb9-ac18-4aed-8097-0aeaa66a2cba",
    });
    expect(wranglerJsonc).toContain('"pattern": "messaging-staging.heydovo.com"');
    expect(wranglerJsonc).toContain(
      '"TELNYX_MESSAGING_PROFILE_ID": "4001a234-63ae-4013-bba4-0ed6ff2d871c"',
    );
    expect(wranglerJsonc).toContain('"HEYDOVO_NUMBER_E164": "+14375633122"');
  });

  it("refuses to run when the vars differ from the pinned profile or number; off locally", () => {
    const staging = DESIRED.staging;
    if (!staging) throw new Error("staging");
    expect(desiredFor("staging", staging.profileId, staging.numberE164)).toEqual(staging);
    expect(desiredFor("staging", OTHER_PROFILE, staging.numberE164)).toBe("mismatch");
    expect(desiredFor("staging", staging.profileId, "+12045550199")).toBe("mismatch");
    expect(desiredFor("local", FAKE_PROFILE_ID, FAKE_OUR_NUMBER)).toBe("off");
    expect(desiredFor("prod", FAKE_PROFILE_ID, FAKE_OUR_NUMBER)).toBe("missing");
  });

  it("the STOP rule: Telnyx's 11 defaults and the 4 French words; START and UNSTOP only (D-114)", () => {
    expect(STOP_KEYWORDS).toHaveLength(15);
    for (const word of ["STOP", "OPT-OUT", "ARRET", "ARRÊT", "ARRETER", "ARRÊTER"])
      expect(STOP_KEYWORDS).toContain(word);
    expect(START_KEYWORDS).toEqual(["START", "UNSTOP"]);
    expect(STOP_TEXT).toContain("heydovo.com/stop");
    expect(STOP_TEXT).toContain("Répondez START pour reprendre.");
    expect(STOP_TEXT).not.toContain("REPRENDRE");
    expect(START_TEXT).toBe(
      "Dovo: You're back! Text us anytime. Reply STOP to unsubscribe. / Dovo : Vous êtes de retour! Écrivez-nous en tout temps. Répondez ARRÊT pour vous désabonner.",
    );
  });

  it("runs every 5 minutes", () => {
    expect(driftDue(Date.parse("2026-12-03T12:05:00Z"))).toBe(true);
    expect(driftDue(Date.parse("2026-12-03T12:06:00Z"))).toBe(false);
  });
});

describe("compare and re-apply", () => {
  it("nothing drifted (NFC and spaces ignored): reads only our resources, writes nothing", async () => {
    const s = setup();
    expect(await compareAndReapply(s.deps)).toEqual({ drifted: [], failed: [], ok: true });
    expect(s.writes()).toEqual([]);
    expect(s.alerts).toEqual([]);
    expect([...new Set(s.calls.map((c) => c.path))].sort()).toEqual(
      [
        PROFILE_PATH,
        RULES_PATH,
        `${RULES_PATH}/${STOP_ID}`,
        `${RULES_PATH}/${START_ID}`,
        NUMBER_PATH,
      ].sort(),
    );
    for (const call of s.calls) expect(call.auth).toBe(`Bearer ${FAKE_TELNYX_API_KEY}`);
  });

  it("an attached assistant and AI opt-out detection on: detached and off, verified, one alert", async () => {
    const s = setup();
    s.live.profile.ai_assistant_id = "assistant-someone-attached";
    s.live.profile.features = {
      ai_opt_out_detection_enabled: true,
      auto_chunk_long_messages: true,
    };
    const result = await compareAndReapply(s.deps);
    expect(result.drifted).toEqual(["profile.ai_assistant_id", "profile.ai_opt_out_detection"]);
    expect(s.writes()).toEqual([expect.objectContaining({ method: "PATCH", path: PROFILE_PATH })]);
    expect(s.live.profile.ai_assistant_id).toBeNull();
    expect(s.live.profile.features).toEqual({
      ai_opt_out_detection_enabled: false,
      auto_chunk_long_messages: true,
    });
    expect(s.state.flagCalls).toBe(0);
    expect(s.alerts).toEqual([
      {
        kind: "drift_reapplied",
        settings: ["profile.ai_assistant_id", "profile.ai_opt_out_detection"],
      },
    ]);
  });

  it("a write Telnyx answers 200 but does not apply is 'reapply_failed', not 'put back'", async () => {
    const s = setup();
    s.live.ignoreWrites = true;
    s.live.profile.ai_assistant_id = "assistant-x";
    const result = await compareAndReapply(s.deps);
    expect(result).toMatchObject({ failed: ["profile.ai_assistant_id"], ok: false });
    expect(s.alerts).toEqual([{ kind: "reapply_failed", settings: ["profile.ai_assistant_id"] }]);
  });

  it("a changed webhook URL: the kill switch flips BEFORE the write, then the URL is put back, one switch alert", async () => {
    const s = setup();
    let switchAtWrite: boolean | undefined;
    const fetcher = s.deps.fetch;
    s.deps.fetch = (url, init) => {
      if (init.method === "PATCH") switchAtWrite = s.state.killSwitch;
      return fetcher(url, init);
    };
    s.live.profile.webhook_url = "https://attacker.example/hook";
    await compareAndReapply(s.deps);
    expect(switchAtWrite).toBe(true);
    expect(s.live.profile.webhook_url).toBe(WEBHOOK);
    expect(s.alerts).toEqual([
      { kind: "kill_switch_on", reason: "webhook_changed" },
      { kind: "drift_reapplied", settings: ["profile.webhook_url"] },
    ]);
    s.live.profile.webhook_url = "https://attacker.example/again";
    await compareAndReapply(s.deps);
    expect(s.alerts.filter((a) => a.kind === "kill_switch_on")).toHaveLength(1);
  });

  it("a failover URL appearing, or the URL removed, flips it too", async () => {
    for (const change of [
      (l: Live) => (l.profile.webhook_failover_url = "https://attacker.example/f"),
      (l: Live) => (l.profile.webhook_url = null),
    ]) {
      const s = setup();
      change(s.live);
      await compareAndReapply(s.deps);
      expect(s.state.killSwitch).toBe(true);
      expect(s.live.profile.webhook_url).toBe(WEBHOOK);
      expect([null, ""]).toContain(s.live.profile.webhook_failover_url);
    }
  });

  it("the kill switch failing to persist: reported, the compare is not ok (retried next run)", async () => {
    const s = setup({ flagFails: true });
    s.live.profile.webhook_url = "https://attacker.example/hook";
    const result = await compareAndReapply(s.deps);
    expect(result.ok).toBe(false);
    expect(result.failed).toContain("kill_switch");
    expect(s.alerts).toContainEqual({
      kind: "reapply_failed",
      settings: ["kill_switch"],
    });
  });

  it("a failed flip still puts the setting back at once, and the next run flips from a pending marker (D-078 rule 4)", async () => {
    for (const [moved, reason] of [
      [false, "webhook_changed"],
      [true, "number_moved"],
    ] as const) {
      const options = { flagFails: true };
      const s = setup(options);
      if (moved) s.live.number.messaging_profile_id = OTHER_PROFILE;
      else s.live.profile.webhook_url = "https://attacker.example/hook";
      await compareAndReapply(s.deps);
      expect(s.state.killSwitch).toBe(false);
      // Put back at once, without waiting for the switch (D-075).
      expect(s.live.profile.webhook_url).toBe(WEBHOOK);
      expect(s.live.number.messaging_profile_id).toBe(FAKE_PROFILE_ID);
      expect(s.kv.get(PENDING_FLIP_KEY)).toBe(reason);
      options.flagFails = false;
      await compareAndReapply(s.deps);
      expect(s.state.killSwitch).toBe(true);
      expect(s.alerts).toContainEqual({ kind: "kill_switch_on", reason });
      expect(s.kv.has(PENDING_FLIP_KEY)).toBe(false);
    }
  });

  it("a changed rule text or keywords: PUT back on our rule's own id, verified", async () => {
    const s = setup();
    const stop = s.live.rules[STOP_ID];
    const start = s.live.rules[START_ID];
    if (!stop || !start) throw new Error("setup");
    stop["resp_text"] = "changed";
    start["keywords"] = ["START", "UNSTOP", "REPRENDRE"];
    const result = await compareAndReapply(s.deps);
    expect(result.drifted).toEqual(["autoresp.stop", "autoresp.start"]);
    expect(s.writes().map((w) => `${w.method} ${w.path}`)).toEqual([
      `PUT ${RULES_PATH}/${STOP_ID}`,
      `PUT ${RULES_PATH}/${START_ID}`,
    ]);
    expect(s.writes()[0]?.body).toEqual({
      op: "stop",
      country_code: "CA",
      keywords: [...STOP_KEYWORDS],
      resp_text: STOP_TEXT,
    });
    expect(result.failed).toEqual([]);
  });

  it("another rule on our profile: deleted (D-118 item 3), named by op and country only (never its text)", async () => {
    const s = setup();
    s.live.rules[EXTRA_ID] = {
      id: EXTRA_ID,
      op: "start",
      country_code: "*",
      keywords: ["REPRENDRE"],
      resp_text: "secret-looking text 4821",
    };
    const result = await compareAndReapply(s.deps);
    expect(result.drifted).toEqual(["autoresp_unexpected.start_any"]);
    expect(s.writes()).toEqual([
      expect.objectContaining({ method: "DELETE", path: `${RULES_PATH}/${EXTRA_ID}` }),
    ]);
    expect(s.live.rules[EXTRA_ID]).toBeUndefined();
    expect(s.alerts).toEqual([
      { kind: "drift_reapplied", settings: ["autoresp_unexpected.start_any"] },
    ]);
    expect(withoutIds([s.alerts, s.lines])).not.toContain("4821");
  });

  it("the profile PATCH sends only the drifted fields", async () => {
    const s = setup();
    s.live.profile.ai_assistant_id = "assistant-x";
    await compareAndReapply(s.deps);
    expect(s.writes()[0]?.body).toEqual({ ai_assistant_id: null });
    const t = setup();
    t.live.profile.features = {
      ai_opt_out_detection_enabled: true,
      auto_chunk_long_messages: true,
    };
    t.live.profile.webhook_failover_url = "https://attacker.example/f";
    await compareAndReapply(t.deps);
    expect(t.writes()[0]?.body).toEqual({
      webhook_failover_url: null,
      features: { ai_opt_out_detection_enabled: false, auto_chunk_long_messages: true },
    });
  });

  it("a setting that cannot be put back: emailed at once, at most once per UTC day whatever the settings; the next day emails again", async () => {
    const s = setup();
    s.live.rules[STOP_ID] = undefined;
    await compareAndReapply(s.deps);
    expect(s.alerts).toEqual([{ kind: "reapply_failed", settings: ["autoresp.stop"] }]);
    s.live.rules[START_ID] = undefined;
    await compareAndReapply(s.deps);
    expect(s.alerts).toHaveLength(1);
    s.deps.now = () => NOW + 86_400_000;
    await compareAndReapply(s.deps);
    expect(s.alerts).toHaveLength(2);
  });

  it("a pending flip with a value we did not write still flips, as unknown", async () => {
    const s = setup({ kv: { [PENDING_FLIP_KEY]: "Bad Value!" } });
    await compareAndReapply(s.deps);
    expect(s.state.killSwitch).toBe(true);
    expect(s.alerts).toContainEqual({ kind: "kill_switch_on", reason: "unknown" });
    expect(s.kv.has(PENDING_FLIP_KEY)).toBe(false);
  });

  it("a failed kill switch has its own daily email: an earlier failure that day does not silence it", async () => {
    const options = { flagFails: false };
    const s = setup(options);
    s.live.rules[START_ID] = undefined;
    await compareAndReapply(s.deps);
    expect(s.alerts).toEqual([{ kind: "reapply_failed", settings: ["autoresp.start"] }]);
    options.flagFails = true;
    s.live.profile.webhook_url = "https://attacker.example/hook";
    await compareAndReapply(s.deps);
    await compareAndReapply(s.deps);
    const failures = s.alerts.filter((a) => a.kind === "reapply_failed");
    expect(failures).toHaveLength(2);
    expect((failures[1] as { settings: string[] }).settings).toContain("kill_switch");
    expect(s.live.profile.webhook_url).toBe(WEBHOOK);
  });

  it("our number moved to another profile: the kill switch flips BEFORE it is moved back, only our number", async () => {
    const s = setup();
    let switchAtWrite: boolean | undefined;
    const fetcher = s.deps.fetch;
    s.deps.fetch = (url, init) => {
      if (init.method === "PATCH") switchAtWrite = s.state.killSwitch;
      return fetcher(url, init);
    };
    s.live.number.messaging_profile_id = OTHER_PROFILE;
    const result = await compareAndReapply(s.deps);
    expect(switchAtWrite).toBe(true);
    expect(s.alerts[0]).toEqual({ kind: "kill_switch_on", reason: "number_moved" });
    expect(result.drifted).toEqual(["number.messaging_profile_id"]);
    expect(s.writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: NUMBER_PATH,
        body: { messaging_profile_id: FAKE_PROFILE_ID },
      }),
    ]);
  });

  it("Telnyx errors: 'reapply_failed', never throws, never touches another resource", async () => {
    for (const failure of [500, 401, "throw"] as const) {
      const s = setup({ fail: (method) => (method === "GET" ? undefined : failure) });
      s.live.profile.webhook_url = "https://attacker.example/hook";
      const result = await compareAndReapply(s.deps);
      expect(result.failed).toEqual(["profile.webhook_url"]);
      expect(s.state.killSwitch).toBe(true);
      expect(s.alerts).toEqual([
        { kind: "kill_switch_on", reason: "webhook_changed" },
        { kind: "reapply_failed", settings: ["profile.webhook_url"] },
      ]);
      for (const call of s.calls)
        expect(call.path.startsWith(PROFILE_PATH) || call.path === NUMBER_PATH).toBe(true);
    }
  });

  it("a 301 is never followed: the call failed, every request to api.telnyx.com with redirect manual", async () => {
    const s = setup({ fail: () => 301 });
    const result = await compareAndReapply(s.deps);
    expect(result.failed).toContain("profile");
    expect(s.calls.length).toBeGreaterThan(0);
    for (const call of s.calls) {
      expect(call.host).toBe("api.telnyx.com");
      expect(call.redirect).toBe("manual");
    }
    expect(s.writes()).toEqual([]);
  });

  it("a read that fails is reported by setting, and the rest is still checked", async () => {
    const s = setup({
      fail: (method, path) => (method === "GET" && path.endsWith(STOP_ID) ? 503 : undefined),
    });
    s.live.number.messaging_profile_id = OTHER_PROFILE;
    const result = await compareAndReapply(s.deps);
    expect(result.failed).toEqual(["autoresp.stop"]);
    expect(s.alerts).toEqual([
      { kind: "kill_switch_on", reason: "number_moved" },
      { kind: "drift_reapplied", settings: ["number.messaging_profile_id"] },
    ]);
  });

  it("a deleted rule (404) is not re-created: re-apply failed", async () => {
    const s = setup();
    s.live.rules[START_ID] = undefined;
    const result = await compareAndReapply(s.deps);
    expect(result).toEqual({ drifted: ["autoresp.start"], failed: ["autoresp.start"], ok: false });
    expect(s.writes().every((w) => w.method === "PUT" && w.path.endsWith(START_ID))).toBe(true);
  });

  it("at most 3 re-applies per setting per UTC day; then one 'not converging' alert and no more writes", async () => {
    const s = setup();
    for (let run = 1; run <= 6; run += 1) {
      s.live.profile.ai_assistant_id = `assistant-${String(run)}`;
      await compareAndReapply(s.deps);
    }
    expect(s.writes()).toHaveLength(3);
    expect(s.alerts.filter((a) => a.kind === "not_converging")).toEqual([
      { kind: "not_converging", settings: ["profile.ai_assistant_id"] },
    ]);
    expect(s.alerts.filter((a) => a.kind === "drift_reapplied")).toHaveLength(3);
    // The next UTC day writes again.
    s.deps.now = () => NOW + 86_400_000;
    await compareAndReapply(s.deps);
    expect(s.writes()).toHaveLength(4);
  });

  it("logs name settings and outcomes only: never the key, a URL or a number", async () => {
    const s = setup();
    s.live.profile.webhook_url = "https://attacker.example/hook";
    s.live.number.messaging_profile_id = OTHER_PROFILE;
    await compareAndReapply(s.deps);
    const all = s.lines.join("\n");
    expect(all).toContain("telnyx_drift");
    for (const secret of [FAKE_TELNYX_API_KEY, "attacker.example", FAKE_OUR_NUMBER, WEBHOOK])
      expect(all).not.toContain(secret);
  });
});

describe("the 5-minute run (full compare, kill-switch alert; D-121)", () => {
  const profileFails = (status: Failure) => (method: string, path: string) =>
    method === "GET" && path === PROFILE_PATH ? status : undefined;

  it("a drift is found and put back on the next 5-minute run; no audit call, 5 reads a run", async () => {
    const s = setup();
    await runDriftCheck(s.deps);
    expect(s.calls).toHaveLength(5);
    expect(s.writes()).toEqual([]);
    s.live.profile.features = { ...s.live.profile.features, ai_opt_out_detection_enabled: true };
    await runDriftCheck(s.deps);
    expect(s.live.profile.features["ai_opt_out_detection_enabled"]).toBe(false);
    expect(s.alerts).toEqual([
      { kind: "drift_reapplied", settings: ["profile.ai_opt_out_detection"] },
    ]);
    expect(s.calls.filter((c) => c.path.startsWith("/audit_events"))).toEqual([]);
  });

  it("our profile gone (404): fail closed at once", async () => {
    const s = setup({ fail: profileFails(404) });
    await runDriftCheck(s.deps);
    expect(s.state.killSwitch).toBe(true);
    expect(s.alerts).toContainEqual({ kind: "kill_switch_on", reason: "profile_unreadable" });
  });

  it("a refused read (401, 403): the switch after 3 in a row; a good read resets the count", async () => {
    for (const status of [401, 403]) {
      let failing = true;
      const s = setup({ fail: (m, p) => (failing ? profileFails(status)(m, p) : undefined) });
      await runDriftCheck(s.deps);
      await runDriftCheck(s.deps);
      expect(s.state.killSwitch).toBe(false);
      failing = false;
      await runDriftCheck(s.deps);
      failing = true;
      await runDriftCheck(s.deps);
      await runDriftCheck(s.deps);
      expect(s.state.killSwitch).toBe(false);
      expect(s.alerts).toEqual([]);
      await runDriftCheck(s.deps);
      expect(s.state.killSwitch).toBe(true);
      expect(s.alerts).toEqual([
        { kind: "kill_switch_on", reason: "profile_unreadable" },
        { kind: "reapply_failed", settings: ["profile"], unread: true },
      ]);
    }
  });

  it("a 429, 5xx or timeout on our profile never flips it, however many runs: one failure email a day", async () => {
    for (const failure of [429, 500, 503, "throw"] as const) {
      const s = setup({ fail: profileFails(failure) });
      for (let run = 0; run < 5; run += 1) await runDriftCheck(s.deps);
      expect(s.state.killSwitch).toBe(false);
      expect(s.alerts).toEqual([{ kind: "reapply_failed", settings: ["profile"], unread: true }]);
    }
  });

  it("the refused-read count expires after a day", async () => {
    const s = setup({ fail: profileFails(401) });
    const ttls: (number | undefined)[] = [];
    const { state } = s.deps;
    s.deps.state = {
      ...state,
      put: (key, value, ttl) => {
        if (key === "messaging-gateway:profile_read_misses") ttls.push(ttl);
        return state.put(key, value, ttl);
      },
    };
    await runDriftCheck(s.deps);
    expect(ttls).toEqual([86_400]);
  });

  it("a kill-switch alert that could not be written is written by the next run, once", async () => {
    const s = setup({ killSwitchOn: true });
    await runDriftCheck(s.deps);
    await runDriftCheck(s.deps);
    expect(s.alerts).toEqual([{ kind: "kill_switch_on", reason: "unknown" }]);
    // Cleared by hand: the marker goes, so the next flip alerts again.
    s.state.killSwitch = false;
    await runDriftCheck(s.deps);
    expect(s.kv.has(KILL_ALERTED_KEY)).toBe(false);
  });
});

/** One bad check in the runs below: the reads that got no answer (a 10 s timeout). */
const EVERY_READ = ["profile", "autoresp.stop", "autoresp.start", "autoresp.list", "number"];
const READ_PATHS: Record<string, string> = {
  profile: PROFILE_PATH,
  "autoresp.stop": `${RULES_PATH}/${STOP_ID}`,
  "autoresp.start": `${RULES_PATH}/${START_ID}`,
  "autoresp.list": RULES_PATH,
  number: NUMBER_PATH,
};

describe("a failed read is emailed after 3 checks in a row (owner, 2026-12-23)", () => {
  /** Runs one check per entry, 5 minutes apart from `from`: the settings whose read fails in it. */
  function checks(from = "2026-12-04T02:41:00Z") {
    const unanswered: { settings: string[]; status: Failure } = { settings: [], status: "throw" };
    const s = setup({
      fail: (method, path) =>
        method === "GET" && unanswered.settings.some((name) => READ_PATHS[name] === path)
          ? unanswered.status
          : undefined,
    });
    let at = Date.parse(from) - 300_000;
    s.deps.now = () => at;
    const run = async (settings: string[], status: Failure = "throw") => {
      at += 300_000;
      Object.assign(unanswered, { settings, status });
      await runDriftCheck(s.deps);
    };
    return { ...s, run };
  }

  it.each([
    ["11 December", "2026-12-11T21:46:00Z", EVERY_READ.slice(0, 4)],
    ["19 December", "2026-12-19T04:46:00Z", ["profile", "autoresp.stop"]],
    ["21 December", "2026-12-21T11:36:00Z", ["profile"]],
  ])("%s: one check without answers, then a clean one: no email", async (_day, from, settings) => {
    const s = checks(from);
    await s.run(settings);
    await s.run([]);
    expect(s.alerts).toEqual([]);
  });

  it("4 December: every read fails in every check: one email, after the third, naming all five", async () => {
    const s = checks();
    await s.run(EVERY_READ);
    await s.run(EVERY_READ);
    expect(s.alerts).toEqual([]);
    await s.run(EVERY_READ);
    const email = { kind: "reapply_failed", settings: EVERY_READ, unread: true };
    expect(s.alerts).toEqual([email]);
    await s.run(EVERY_READ);
    expect(s.alerts).toEqual([email]);
  });

  it("counts checks, not settings: a different read failing each time is emailed too", async () => {
    const s = checks();
    await s.run(["number"]);
    await s.run(["autoresp.stop"]);
    await s.run(["profile"], 503);
    expect(s.alerts).toEqual([{ kind: "reapply_failed", settings: ["profile"], unread: true }]);
  });

  it("a check whose reads were all answered starts the count again", async () => {
    const s = checks();
    await s.run(["profile"]);
    await s.run(["profile"]);
    await s.run([]);
    await s.run(["profile"]);
    await s.run(["profile"]);
    expect(s.alerts).toEqual([]);
    await s.run(["profile"]);
    expect(s.alerts).toHaveLength(1);
  });

  it("the count runs over UTC midnight, and reads still failing the next day are emailed again", async () => {
    const s = checks("2026-12-04T23:50:00Z");
    await s.run(["profile"]);
    await s.run(["profile"]);
    await s.run(["profile"]); // 00:00 on 5 December
    expect(s.alerts).toHaveLength(1);
    s.deps.now = () => Date.parse("2026-12-06T00:00:00Z");
    await runDriftCheck(s.deps);
    expect(s.alerts).toHaveLength(2);
  });

  it("a setting that cannot be put back is emailed at once, without the read that failed beside it", async () => {
    const s = checks();
    s.live.rules[START_ID] = undefined;
    await s.run(["profile"]);
    expect(s.alerts).toEqual([{ kind: "reapply_failed", settings: ["autoresp.start"] }]);
  });

  it("neither email uses up the other's: a failed write after a read email, and failing reads after a write email", async () => {
    const readsFirst = checks();
    for (let n = 0; n < 3; n += 1) await readsFirst.run(["profile"]);
    readsFirst.live.rules[START_ID] = undefined;
    await readsFirst.run([]);
    expect(readsFirst.alerts).toEqual([
      { kind: "reapply_failed", settings: ["profile"], unread: true },
      { kind: "reapply_failed", settings: ["autoresp.start"] },
    ]);
    const writeFirst = checks();
    writeFirst.live.rules[START_ID] = undefined;
    for (let n = 0; n < 3; n += 1) await writeFirst.run(["profile"]);
    expect(writeFirst.alerts).toEqual([
      { kind: "reapply_failed", settings: ["autoresp.start"] },
      { kind: "reapply_failed", settings: ["profile"], unread: true },
    ]);
  });

  it("a 404 is an answer (the setting is gone), not a failed read: emailed at once", async () => {
    for (const [setting, alerts] of [
      ["profile", [{ kind: "kill_switch_on", reason: "profile_unreadable" }]],
      ["autoresp.list", []],
      ["number", []],
    ] as const) {
      const s = checks();
      await s.run([setting], 404);
      expect(s.alerts).toEqual([...alerts, { kind: "reapply_failed", settings: [setting] }]);
    }
  });

  it.each(["get", "put"] as const)(
    "OPS_KV failing on the count's %s: the first failed read is emailed, never silence",
    async (operation) => {
      const s = checks();
      const { state } = s.deps;
      const broken = (key: string) => key === "messaging-gateway:read_failures";
      s.deps.state = {
        ...state,
        [operation]: (key: string, value: string, ttl?: number) =>
          broken(key)
            ? Promise.reject(new Error("kv down"))
            : operation === "get"
              ? state.get(key)
              : state.put(key, value, ttl),
      };
      await s.run(["profile"]);
      expect(s.alerts).toEqual([{ kind: "reapply_failed", settings: ["profile"], unread: true }]);
    },
  );

  it.each(["oops", "-1000", "0.5", "Infinity"])(
    "a count that is not a whole number of checks (%s) is emailed rather than trusted",
    async (stored) => {
      const s = checks();
      s.kv.set("messaging-gateway:read_failures", stored);
      await s.run(["profile"]);
      expect(s.alerts).toHaveLength(1);
    },
  );

  it("the count expires after a day, so an old one never lingers", async () => {
    const s = checks();
    const ttls: (number | undefined)[] = [];
    const { state } = s.deps;
    s.deps.state = {
      ...state,
      put: (key, value, ttl) => {
        if (key === "messaging-gateway:read_failures") ttls.push(ttl);
        return state.put(key, value, ttl);
      },
    };
    await s.run(["number"]);
    expect(ttls).toEqual([86_400]);
  });
});

describe("the last clean check's time (OPS_KV, read by ops-monitor)", () => {
  const KEY = "messaging-gateway:last_clean_check";

  it("saved by a check that found every setting right", async () => {
    const s = setup();
    await runDriftCheck(s.deps);
    expect(s.kv.get(KEY)).toBe("2026-12-03T12:05:00.000Z");
  });

  it("is when the check started: what it read is no newer than that", async () => {
    const s = setup();
    let at = NOW;
    s.deps.now = () => (at += 1000);
    await runDriftCheck(s.deps);
    expect(s.kv.get(KEY)).toBe("2026-12-03T12:05:01.000Z");
  });

  it("kept as it was by a failed read, a setting put back, one that could not be, and writes held for the day", async () => {
    const before = "2026-12-03T12:00:00.000Z";
    const day = "messaging-gateway:writes:2026-12-03:autoresp.stop";
    for (const [change, options] of [
      [() => undefined, { fail: () => 503 }],
      [(l: Live) => (l.profile.ai_assistant_id = "assistant-x"), {}],
      [(l: Live) => (l.rules[START_ID] = undefined), {}],
      [(l: Live) => Object.assign(l.rules[STOP_ID] ?? {}, { op: "info" }), { kv: { [day]: "4" } }],
    ] as [(live: Live) => unknown, Parameters<typeof setup>[0]][]) {
      const s = setup(options);
      s.kv.set(KEY, before);
      change(s.live);
      await runDriftCheck(s.deps);
      expect(s.kv.get(KEY)).toBe(before);
    }
  });

  it("OPS_KV down (no time saved, no count reset) does not fail a clean check", async () => {
    const s = setup();
    const down = () => Promise.reject(new Error("kv down"));
    s.deps.state = { ...s.deps.state, put: down, delete: down };
    expect(await compareAndReapply(s.deps)).toEqual({ drifted: [], failed: [], ok: true });
  });
});

describe("alert records (OPS_KV, read by ops-monitor)", () => {
  const kv = (env as unknown as { OPS_KV: KVNamespace }).OPS_KV;
  const logger = (lines: string[]) =>
    createLogger({
      service: "messaging-gateway",
      correlationId: uuidv7(),
      sink: (l) => lines.push(l),
    });

  it("one record per alert under the agreed prefix, no number, key or text; a switch alert marks itself", async () => {
    const alert = kvAlerter(kv, () => NOW, logger([]));
    expect(await alert({ kind: "kill_switch_on", reason: "webhook_changed" })).toBe(true);
    await alert({ kind: "drift_reapplied", settings: ["profile.webhook_url"] });
    const { keys } = await kv.list({ prefix: ALERT_PREFIX });
    expect(ALERT_PREFIX).toBe("alert:");
    expect(keys).toHaveLength(2);
    for (const { name } of keys) expect(name).toMatch(/^alert:messaging-gateway:[0-9a-f-]{36}$/);
    const records = (await Promise.all(keys.map(({ name }) => kv.get(name)))).map(
      (v) => JSON.parse(v ?? "{}") as Record<string, unknown>,
    );
    expect(records).toContainEqual({
      source: "messaging-gateway",
      kind: "kill_switch_on",
      reason: "webhook_changed",
      at: new Date(NOW).toISOString(),
    });
    expect(await kv.get(KILL_ALERTED_KEY)).not.toBeNull();
  });

  it("reads that kept failing: the count, the record and its `unread` mark through the real KV", async () => {
    const s = setup({ fail: (method) => (method === "GET" ? 503 : undefined) });
    const before = new Set((await kv.list({ prefix: ALERT_PREFIX })).keys.map((k) => k.name));
    s.deps.state = {
      get: (key) => kv.get(key),
      put: (key, value, ttl) => kv.put(key, value, ttl === undefined ? {} : { expirationTtl: ttl }),
      delete: (key) => kv.delete(key),
    };
    s.deps.alert = kvAlerter(kv, () => NOW, logger([]));
    const written = async () =>
      (await kv.list({ prefix: ALERT_PREFIX })).keys
        .map((k) => k.name)
        .filter((n) => !before.has(n));
    await compareAndReapply(s.deps);
    await compareAndReapply(s.deps);
    expect(await written()).toEqual([]);
    await compareAndReapply(s.deps);
    const names = await written();
    expect(names).toHaveLength(1);
    expect(JSON.parse((await kv.get(names[0] ?? "")) ?? "{}")).toEqual({
      source: "messaging-gateway",
      kind: "reapply_failed",
      settings: EVERY_READ,
      unread: true,
      at: "2026-12-03T12:05:00.000Z",
    });
  });

  it("a KV failure is logged and reported, never thrown", async () => {
    const lines: string[] = [];
    const broken = { put: () => Promise.reject(new Error("kv down")) } as unknown as KVNamespace;
    expect(
      await kvAlerter(
        broken,
        () => NOW,
        logger(lines),
      )({ kind: "reapply_failed", settings: ["profile"] }),
    ).toBe(false);
    expect(lines.join("\n")).toContain("alert_write_failed");
  });
});
