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
import { asWorkerd } from "./helpers";
import { FAKE_OUR_NUMBER, FAKE_PROFILE_ID, FAKE_TELNYX_API_KEY } from "./fake-keys";

const API = "https://api.telnyx.com/v2";
const WEBHOOK = "https://messaging-test.heydovo.com/webhooks/messaging";
const STOP_ID = "00000000-0000-4000-8000-0000000000b1";
const START_ID = "00000000-0000-4000-8000-0000000000b2";
const EXTRA_ID = "00000000-0000-4000-8000-0000000000b3";
const OTHER_PROFILE = "00000000-0000-4000-8000-0000000000ff";
const NOW = Date.parse("2026-12-03T12:05:00Z");
const PROFILE_PATH = `/messaging_profiles/${FAKE_PROFILE_ID}`;
const RULES_PATH = `${PROFILE_PATH}/autoresp_configs`;
const NUMBER_PATH = `/phone_numbers/${encodeURIComponent(FAKE_OUR_NUMBER)}/messaging`;
const CURSOR = "messaging-gateway:audit_cursor";
const LAST_FULL = "messaging-gateway:last_full_compare";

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
    audit: [] as Record<string, unknown>[],
    auditMeta: { total_pages: 1 } as Record<string, unknown>,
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

/** A Telnyx stand-in for our profile, its rules, our number and the audit log. */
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
    if (path === "/audit_events") {
      const page = Number(url.searchParams.get("page[number]") ?? "1");
      return Promise.resolve(
        new Response(JSON.stringify({ data: page === 1 ? live.audit : [], meta: live.auditMeta })),
      );
    }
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
  const kv = new Map(
    Object.entries({ [LAST_FULL]: new Date(NOW - 3_600_000).toISOString(), ...options.kv }),
  );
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

const auditEvent = (fields: Record<string, unknown>) => ({
  id: uuidv7(),
  record_type: "audit_event",
  change_type: "update",
  created_at: "2026-12-03T12:02:00Z",
  ...fields,
});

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
    expect(s.kv.get(LAST_FULL)).toBe(new Date(NOW).toISOString());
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
    expect(s.kv.get(LAST_FULL)).toBe(new Date(NOW - 3_600_000).toISOString());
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
    expect(s.alerts).toContainEqual({ kind: "reapply_failed", settings: ["kill_switch"] });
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
    expect(JSON.stringify(s.alerts) + s.lines.join("")).not.toContain("4821");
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

  it("the same failure emails once per UTC day; a different set, or the next day, emails again", async () => {
    const s = setup({
      fail: (method, path) => (method === "GET" && path === NUMBER_PATH ? 503 : undefined),
    });
    await compareAndReapply(s.deps);
    await compareAndReapply(s.deps);
    expect(s.alerts).toEqual([{ kind: "reapply_failed", settings: ["number"] }]);
    s.live.rules[START_ID] = undefined;
    await compareAndReapply(s.deps);
    expect(s.alerts).toHaveLength(2);
    s.deps.now = () => NOW + 86_400_000;
    await compareAndReapply(s.deps);
    expect(s.alerts).toHaveLength(3);
  });

  it("our number moved to another profile: moved back, only our number", async () => {
    const s = setup();
    s.live.number.messaging_profile_id = OTHER_PROFILE;
    const result = await compareAndReapply(s.deps);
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
      { kind: "drift_reapplied", settings: ["number.messaging_profile_id"] },
      { kind: "reapply_failed", settings: ["autoresp.stop"] },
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

describe("the 5-minute run (audit poll, daily compare, kill-switch alert)", () => {
  it("no event on our resources and a recent full compare: no compare, the cursor moves", async () => {
    const s = setup({ kv: { [CURSOR]: "2026-12-03T12:00:00.000Z" } });
    s.live.audit = [auditEvent({ resource_id: OTHER_PROFILE, alternate_resource_id: null })];
    await runDriftCheck(s.deps);
    expect(s.calls.map((c) => c.path.split("?")[0])).toEqual(["/audit_events"]);
    expect(s.kv.get(CURSOR)).toBe(new Date(NOW).toISOString());
    const query = new URL(`${API}${s.calls[0]?.path ?? ""}`).searchParams;
    expect(query.get("filter[created_after]")).toBe("2026-12-03T11:55:00.000Z");
    expect(query.get("sort")).toBe("asc");
  });

  it("first run, no cursor: looks back 10 minutes", async () => {
    const s = setup();
    await runDriftCheck(s.deps);
    const query = new URL(`${API}${s.calls[0]?.path ?? ""}`).searchParams;
    expect(query.get("filter[created_after]")).toBe("2026-12-03T11:55:00.000Z");
  });

  it("an event on our profile, number or rule: compare and re-apply at once", async () => {
    for (const event of [
      { resource_id: FAKE_PROFILE_ID },
      { resource_id: "1293384261075731499", alternate_resource_id: FAKE_OUR_NUMBER },
      { resource_id: STOP_ID },
    ]) {
      const s = setup();
      s.live.audit = [auditEvent(event)];
      s.live.profile.ai_assistant_id = "assistant-x";
      await runDriftCheck(s.deps);
      expect(s.live.profile.ai_assistant_id).toBeNull();
    }
  });

  it("an audit entry changing our webhook flips the switch even if it is already back", async () => {
    const s = setup();
    s.live.audit = [
      auditEvent({
        resource_id: FAKE_PROFILE_ID,
        changes: [{ field: "webhook_url", from: WEBHOOK, to: "https://attacker.example/x" }],
      }),
    ];
    await runDriftCheck(s.deps);
    expect(s.state.killSwitch).toBe(true);
    expect(s.writes()).toEqual([]); // the values in `changes` are never applied
    expect(s.alerts).toEqual([{ kind: "kill_switch_on", reason: "webhook_changed" }]);
  });

  it("our profile refused or gone (401, 403, 404): fail closed at once (kill switch), cursor kept", async () => {
    for (const status of [401, 403, 404]) {
      const s = setup({
        kv: { [CURSOR]: "2026-12-03T12:00:00.000Z" },
        fail: (method, path) => (method === "GET" && path === PROFILE_PATH ? status : undefined),
      });
      s.live.audit = [auditEvent({ resource_id: FAKE_PROFILE_ID })];
      await runDriftCheck(s.deps);
      expect(s.state.killSwitch).toBe(true);
      expect(s.alerts).toContainEqual({ kind: "kill_switch_on", reason: "profile_unreadable" });
      expect(s.kv.get(CURSOR)).toBe("2026-12-03T12:00:00.000Z");
    }
  });

  it("a timeout, 429 or 5xx on our profile: cursor kept; the switch only after 3 failed reads in a row", async () => {
    for (const failure of [500, 429, "throw"] as const) {
      let failing = true;
      const s = setup({
        kv: { [CURSOR]: "2026-12-03T12:00:00.000Z" },
        fail: (method, path) =>
          failing && method === "GET" && path === PROFILE_PATH ? failure : undefined,
      });
      s.live.audit = [auditEvent({ resource_id: FAKE_PROFILE_ID })];
      await runDriftCheck(s.deps);
      await runDriftCheck(s.deps);
      expect(s.state.killSwitch).toBe(false);
      expect(s.kv.get(CURSOR)).toBe("2026-12-03T12:00:00.000Z");
      // A good read resets the count.
      failing = false;
      await runDriftCheck(s.deps);
      failing = true;
      await runDriftCheck(s.deps);
      await runDriftCheck(s.deps);
      expect(s.state.killSwitch).toBe(false);
      await runDriftCheck(s.deps);
      expect(s.state.killSwitch).toBe(true);
    }
  });

  it("without an audit hit (the 24-hour compare): 3 failed reads or a 401 never flip; a 404 does", async () => {
    for (const status of [500, 401]) {
      const s = setup({
        kv: { [LAST_FULL]: new Date(NOW - 86_400_000).toISOString() },
        fail: (method, path) => (method === "GET" && path === PROFILE_PATH ? status : undefined),
      });
      for (let run = 0; run < 4; run += 1) await runDriftCheck(s.deps);
      expect(s.state.killSwitch).toBe(false);
      // Only the failure email, once that day.
      expect(s.alerts).toEqual([{ kind: "reapply_failed", settings: ["profile"] }]);
    }
    const gone = setup({
      kv: { [LAST_FULL]: new Date(NOW - 86_400_000).toISOString() },
      fail: (method, path) => (method === "GET" && path === PROFILE_PATH ? 404 : undefined),
    });
    await runDriftCheck(gone.deps);
    expect(gone.state.killSwitch).toBe(true);
    expect(gone.alerts).toContainEqual({ kind: "kill_switch_on", reason: "profile_unreadable" });
  });

  it("the kill switch failing to persist: the cursor is kept so the next run retries", async () => {
    const s = setup({ kv: { [CURSOR]: "2026-12-03T12:00:00.000Z" }, flagFails: true });
    s.live.audit = [auditEvent({ resource_id: FAKE_PROFILE_ID })];
    s.live.profile.webhook_url = "https://attacker.example/hook";
    await runDriftCheck(s.deps);
    expect(s.kv.get(CURSOR)).toBe("2026-12-03T12:00:00.000Z");
  });

  it("more pages than it reads, or no total_pages: compares anyway", async () => {
    for (const meta of [{ total_pages: 50 }, {}]) {
      const s = setup();
      s.live.auditMeta = meta;
      await runDriftCheck(s.deps);
      expect(s.calls.some((c) => c.path === NUMBER_PATH)).toBe(true);
    }
  });

  it("the daily compare runs when the last full one is 24 h old, whatever the minute", async () => {
    const s = setup({ kv: { [LAST_FULL]: new Date(NOW - 86_400_000).toISOString() } });
    await runDriftCheck(s.deps);
    expect(s.calls.some((c) => c.path === NUMBER_PATH)).toBe(true);
    expect(s.kv.get(LAST_FULL)).toBe(new Date(NOW).toISOString());
    const never = setup({ kv: { [LAST_FULL]: "" } });
    never.kv.delete(LAST_FULL);
    await runDriftCheck(never.deps);
    expect(never.calls.some((c) => c.path === NUMBER_PATH)).toBe(true);
  });

  it("the audit log failing: logged, cursor kept, no alert, never throws", async () => {
    for (const failure of [500, 403, "throw"] as const) {
      const s = setup({
        kv: { [CURSOR]: "2026-12-03T12:00:00.000Z" },
        fail: (_m, path) => (path === "/audit_events" ? failure : undefined),
      });
      await runDriftCheck(s.deps);
      expect(s.kv.get(CURSOR)).toBe("2026-12-03T12:00:00.000Z");
      expect(s.alerts).toEqual([]);
      expect(s.lines.join("\n")).toContain("audit_poll_failed");
    }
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
