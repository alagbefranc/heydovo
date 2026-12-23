import { describe, expect, it } from "vitest";

import monitor from "../../../db/tests/01_roles_and_schemas.sql?raw";
import {
  ALLOWED_EXTENSIONS,
  backupProblems,
  type Catalog,
  type Fetch,
  isHealthy,
  type Mailer,
  REQUIRED_EXTENSIONS,
  runBackupCheck,
  runDbCheck,
  runUptime,
  sendAlerts,
  sendWeekly,
  type AlertStore,
  type Store,
} from "../src/checks";

function memoryStore(initial: Record<string, string> = {}): Store & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: (key) => Promise.resolve(data.get(key) ?? null),
    put: (key, value) => {
      data.set(key, value);
      return Promise.resolve();
    },
  };
}

/** The store, but reading any key under `prefix` fails, as when KV has a fault. */
function failingReads<S extends Store>(store: S, prefix: string): S {
  return {
    ...store,
    get: (key) =>
      key.startsWith(prefix) ? Promise.reject(new Error("KV read failed")) : store.get(key),
  };
}

function recordingMailer(): Mailer & { sent: { subject: string; lines: readonly string[] }[] } {
  const sent: { subject: string; lines: readonly string[] }[] = [];
  return {
    sent,
    send: (subject, lines) => {
      sent.push({ subject, lines });
      return Promise.resolve();
    },
  };
}

const answer =
  (status: number, body: unknown): Fetch =>
  () =>
    Promise.resolve(
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
    );
const URL_A = "https://template-staging.heydovo.com/health";
const URL_B = "https://www-staging.heydovo.com/health";
const now = new Date("2026-12-01T10:00:00Z");

describe("isHealthy", () => {
  it("is up only on a 200 that says ok", async () => {
    expect(await isHealthy(answer(200, { status: "ok" }), URL_A)).toBe(true);
    expect(await isHealthy(answer(200, { status: "degraded" }), URL_A)).toBe(false);
    expect(await isHealthy(answer(503, { status: "ok" }), URL_A)).toBe(false);
    expect(await isHealthy(answer(200, "not json"), URL_A)).toBe(false);
    expect(await isHealthy(answer(301, ""), URL_A)).toBe(false);
  });

  it("treats a network error or timeout as down", async () => {
    const failing: Fetch = () => Promise.reject(new DOMException("timed out", "TimeoutError"));
    expect(await isHealthy(failing, URL_A)).toBe(false);
  });
});

describe("runUptime", () => {
  it("emails once when a check goes down, not every five minutes, and once when it is back", async () => {
    const store = memoryStore();
    const mailer = recordingMailer();
    const down = answer(503, {});
    await runUptime([URL_A], { fetcher: down, store, mailer, now });
    await runUptime([URL_A], { fetcher: down, store, mailer, now });
    expect(mailer.sent.map((m) => m.subject)).toEqual(["DOWN: template-staging.heydovo.com"]);

    await runUptime([URL_A], { fetcher: answer(200, { status: "ok" }), store, mailer, now });
    expect(mailer.sent.map((m) => m.subject)).toEqual([
      "DOWN: template-staging.heydovo.com",
      "Back up: template-staging.heydovo.com",
    ]);
  });

  it("sends nothing for a check that has always been up", async () => {
    const store = memoryStore();
    const mailer = recordingMailer();
    await runUptime([URL_A], { fetcher: answer(200, { status: "ok" }), store, mailer, now });
    expect(mailer.sent).toEqual([]);
    expect(JSON.parse(store.data.get(`uptime:${URL_A}`) ?? "{}")).toMatchObject({ state: "up" });
  });

  it("a failed email is not lost: the state is saved only once it went out", async () => {
    const store = memoryStore();
    const failing: Mailer = { send: () => Promise.reject(new Error("send failed")) };
    const first = await runUptime([URL_A], {
      fetcher: answer(503, {}),
      store,
      mailer: failing,
      now,
    });
    expect(first.unsent).toBe(1);
    const mailer = recordingMailer();
    await runUptime([URL_A], { fetcher: answer(503, {}), store, mailer, now });
    expect(mailer.sent.map((m) => m.subject)).toEqual(["DOWN: template-staging.heydovo.com"]);
  });

  it("an unreadable stored state counts as unknown, not as a crash", async () => {
    const store = memoryStore({ [`uptime:${URL_A}`]: "{oops" });
    const mailer = recordingMailer();
    await runUptime([URL_A], { fetcher: answer(500, {}), store, mailer, now });
    expect(mailer.sent).toHaveLength(1);
  });

  it("one URL whose stored state cannot be read never stops the others", async () => {
    const store = failingReads(memoryStore(), `uptime:${URL_A}`);
    const mailer = recordingMailer();
    const result = await runUptime([URL_A, URL_B], {
      fetcher: answer(503, {}),
      store,
      mailer,
      now,
    });
    expect(mailer.sent.map((m) => m.subject)).toEqual(["DOWN: www-staging.heydovo.com"]);
    // Both are down; the unread one is left for the next run.
    expect(result).toEqual({ down: [URL_A, URL_B], unsent: 1 });
  });

  it("only a run that handled every URL counts as one, so the weekly report sees a fault that lasts", async () => {
    const earlier = "2026-12-01T08:00:00.000Z";
    const data = {
      [`uptime:${URL_A}`]: JSON.stringify({ state: "up", since: "2026-11-20T00:00:00Z" }),
      [`uptime:${URL_B}`]: JSON.stringify({ state: "up", since: "2026-11-20T00:00:00Z" }),
      "uptime:lastRun": earlier,
      "db:last": JSON.stringify({ ok: true, problems: [], checkedAt: "2026-12-01T03:17:00Z" }),
      ...freshBackups,
    };
    const good = memoryStore(data);
    const mailer = recordingMailer();
    const deps = { fetcher: answer(200, { status: "ok" }), mailer, now };
    await runUptime([URL_A, URL_B], { ...deps, store: failingReads(good, `uptime:${URL_A}`) });
    expect(good.data.get("uptime:lastRun")).toBe(earlier);
    // The reads work again by Monday, but nobody was told in between.
    await sendWeekly([URL_A, URL_B], { store: good, mailer, now });
    expect(mailer.sent.map((m) => m.subject)).toEqual(["Weekly: needs a look"]);
    await runUptime([URL_A, URL_B], { ...deps, store: good });
    expect(good.data.get("uptime:lastRun")).toBe(now.toISOString());
  });
});

function catalog(extensions: string[], objects: string[] = []): Catalog {
  return {
    extensions: () => Promise.resolve(extensions),
    publicObjects: () => Promise.resolve(objects),
  };
}

describe("runDbCheck", () => {
  const clean = [...ALLOWED_EXTENSIONS];

  it("a clean database sends nothing and records the time", async () => {
    const store = memoryStore();
    const mailer = recordingMailer();
    const result = await runDbCheck(catalog(clean), { store, mailer, now });
    expect(result.ok).toBe(true);
    expect(mailer.sent).toEqual([]);
    expect(JSON.parse(store.data.get("db:last") ?? "{}")).toMatchObject({ ok: true });
  });

  it("an extra extension, a missing one and an object in public each alert", async () => {
    const mailer = recordingMailer();
    const result = await runDbCheck(
      catalog([...clean.filter((name) => name !== "vector"), "hstore"], ["anything"]),
      { store: memoryStore(), mailer, now },
    );
    expect(result.problems).toEqual([
      "extension not on the list: hstore",
      "required extension missing: vector",
      "objects in the public schema: anything",
    ]);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.lines.join("\n")).toContain("hstore");
  });

  it("a failure to read is reported as a failed check, not as a change", async () => {
    const mailer = recordingMailer();
    const broken: Catalog = {
      extensions: () => Promise.reject(new Error("connection refused")),
      publicObjects: () => Promise.resolve([]),
    };
    const result = await runDbCheck(broken, { store: memoryStore(), mailer, now });
    expect(result.problems).toEqual([
      "the check could not read the database (connection or query failed)",
    ]);
    expect(mailer.sent[0]?.lines.join("\n")).not.toContain("connection refused");
  });

  it("the allowed list is the one the pgTAP test checks, without pgTAP itself", () => {
    const match = /where extname not in \(([^)]*)\)/.exec(monitor);
    const listed = [...(match?.[1] ?? "").matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
    expect(listed).toEqual([...ALLOWED_EXTENSIONS, "pgtap"].sort());
    for (const name of REQUIRED_EXTENSIONS) expect(ALLOWED_EXTENSIONS).toContain(name);
  });
});

const freshBackups = {
  "backup:docs": JSON.stringify({ lastCompleteAt: "2026-12-01T02:40:00Z", lastFailures: 0 }),
  "backup:evidence": JSON.stringify({ lastCompleteAt: "2026-12-01T02:40:00Z", lastFailures: 0 }),
};

describe("backups", () => {
  it("are fine with a recent complete pass and no failures", async () => {
    expect(await backupProblems(memoryStore(freshBackups), now)).toEqual([]);
  });

  it("report a pass that has not completed in two days, or one with failures, by email", async () => {
    const mailer = recordingMailer();
    const problems = await runBackupCheck({
      store: memoryStore({
        "backup:docs": JSON.stringify({ lastCompleteAt: "2026-11-28T02:40:00Z", lastFailures: 0 }),
        "backup:evidence": JSON.stringify({
          lastCompleteAt: "2026-12-01T02:40:00Z",
          lastFailures: 3,
        }),
      }),
      mailer,
      now,
    });
    expect(problems).toEqual([
      "backup of docs: no complete pass in the last two days",
      "backup of evidence: 3 object(s) failed to copy in the last pass",
    ]);
    expect(mailer.sent).toHaveLength(1);
  });

  it("report backups that never ran", async () => {
    expect(await backupProblems(memoryStore(), now)).toHaveLength(2);
  });

  it("one bucket whose result cannot be read is reported, and never hides the other's", async () => {
    const store = failingReads(
      memoryStore({
        ...freshBackups,
        "backup:evidence": JSON.stringify({
          lastCompleteAt: "2026-12-01T02:40:00Z",
          lastFailures: 3,
        }),
      }),
      "backup:docs",
    );
    expect(await backupProblems(store, now)).toEqual([
      "backup of docs: the monitor could not read the last result (see its own logs)",
      "backup of evidence: 3 object(s) failed to copy in the last pass",
    ]);
  });
});

describe("sendWeekly", () => {
  it("says all clear when every check is up and ran recently, and the database and backups are fine", async () => {
    const store = memoryStore({
      [`uptime:${URL_A}`]: JSON.stringify({ state: "up", since: "2026-11-20T00:00:00Z" }),
      "uptime:lastRun": "2026-12-01T09:55:00Z",
      "db:last": JSON.stringify({ ok: true, problems: [], checkedAt: "2026-12-01T03:17:00Z" }),
      ...freshBackups,
    });
    const mailer = recordingMailer();
    await sendWeekly([URL_A], { store, mailer, now });
    expect(mailer.sent[0]?.subject).toBe("Weekly: all clear");
  });

  it("asks for a look when something is down or the database check stopped running", async () => {
    const mailer = recordingMailer();
    await sendWeekly([URL_A], {
      store: memoryStore({
        [`uptime:${URL_A}`]: JSON.stringify({ state: "down", since: "2026-11-30T00:00:00Z" }),
      }),
      mailer,
      now,
    });
    await sendWeekly([], {
      store: memoryStore({
        "db:last": JSON.stringify({ ok: true, problems: [], checkedAt: "2026-11-20T03:17:00Z" }),
      }),
      mailer,
      now,
    });
    expect(mailer.sent.map((m) => m.subject)).toEqual([
      "Weekly: needs a look",
      "Weekly: needs a look",
    ]);
    expect(mailer.sent[1]?.lines.join("\n")).toContain("not running");
  });

  it("asks for a look when the uptime checks stopped, or a URL was never checked", async () => {
    const mailer = recordingMailer();
    const base = {
      "db:last": JSON.stringify({ ok: true, problems: [], checkedAt: "2026-12-01T03:17:00Z" }),
      ...freshBackups,
    };
    await sendWeekly([URL_A], {
      store: memoryStore({
        ...base,
        [`uptime:${URL_A}`]: JSON.stringify({ state: "up", since: "2026-11-20T00:00:00Z" }),
        "uptime:lastRun": "2026-11-25T00:00:00Z",
      }),
      mailer,
      now,
    });
    await sendWeekly([URL_A], { store: memoryStore(base), mailer, now });
    expect(mailer.sent.map((m) => m.subject)).toEqual([
      "Weekly: needs a look",
      "Weekly: needs a look",
    ]);
  });
});

describe("sendWeekly with a record that cannot be read", () => {
  const clean = {
    [`uptime:${URL_A}`]: JSON.stringify({ state: "up", since: "2026-11-20T00:00:00Z" }),
    "uptime:lastRun": "2026-12-01T09:55:00Z",
    "db:last": JSON.stringify({ ok: true, problems: [], checkedAt: "2026-12-01T03:17:00Z" }),
    ...freshBackups,
  };

  it.each([
    [`uptime:${URL_A}`, `- ${URL_A}: could not be read`],
    [
      "uptime:lastRun",
      "- uptime checks: last complete run could not be read (they should run every 5 minutes)",
    ],
    [
      "backup:docs",
      "- backup of docs: the monitor could not read the last result (see its own logs)",
    ],
    ["db:last", "- database check: could not be read"],
  ])("still goes out, asks for a look and says so: %s", async (key, line) => {
    const mailer = recordingMailer();
    await sendWeekly([URL_A], { store: failingReads(memoryStore(clean), key), mailer, now });
    expect(mailer.sent.map((m) => m.subject)).toEqual(["Weekly: needs a look"]);
    expect(mailer.sent[0]?.lines).toContain(line);
  });
});

/** The memory store with KV's list and delete, for messaging-gateway's alert records. */
function alertStore(
  initial: Record<string, string> = {},
): AlertStore & { data: Map<string, string> } {
  const base = memoryStore(initial);
  return {
    ...base,
    list: (prefix) => Promise.resolve([...base.data.keys()].filter((k) => k.startsWith(prefix))),
    delete: (key) => {
      base.data.delete(key);
      return Promise.resolve();
    },
  };
}

const record = (fields: Record<string, unknown>) =>
  JSON.stringify({ source: "messaging-gateway", at: "2026-12-01T09:55:00.000Z", ...fields });

describe("sendAlerts (messaging-gateway's records, D-118 item 2)", () => {
  const environment = "staging";

  it("emails each record once with wording per outcome, then marks it sent and removes it", async () => {
    const store = alertStore({
      "alert:messaging-gateway:0001": record({ kind: "kill_switch_on", reason: "webhook_changed" }),
      "alert:messaging-gateway:0002": record({
        kind: "drift_reapplied",
        settings: ["profile.webhook_url", "autoresp_unexpected.start_any"],
      }),
      "alert:messaging-gateway:0003": record({ kind: "reapply_failed", settings: ["number"] }),
      "alert:messaging-gateway:0004": record({
        kind: "not_converging",
        settings: ["profile.ai_assistant_id"],
      }),
      "alert:messaging-gateway:0005": record({ kind: "kill_switch_on", reason: "unknown" }),
      "uptime:lastRun": "x",
    });
    const mailer = recordingMailer();
    expect(await sendAlerts({ store, mailer, now, environment })).toEqual({ sent: 5, unsent: 0 });
    expect(mailer.sent.map((m) => m.subject)).toEqual([
      "Kill switch ON (webhook changed)",
      "Telnyx settings drifted and were put back",
      "Telnyx settings could not be put back: act now",
      "Telnyx settings keep changing: stopped putting them back today: act now",
      "Kill switch ON (reason not recorded)",
    ]);
    expect(mailer.sent[1]?.lines).toContain("- profile.webhook_url");
    expect(mailer.sent[1]?.lines.join(" ")).toContain("heydovo-staging");
    expect(mailer.sent[2]?.lines.join(" ")).toMatch(/act now/i);
    // D-121: tries, not confirmed writes; no pointer to the audit log as the place to look.
    expect(mailer.sent[3]?.lines.join(" ")).toContain("tries, not all confirmed");
    expect(mailer.sent.map((m) => m.lines.join(" ")).join(" ")).not.toContain(
      "Account > Audit logs",
    );
    expect([...store.data.keys()].filter((k) => k.startsWith("alert:"))).toEqual([]);
    expect(store.data.has("alert-sent:messaging-gateway:0001")).toBe(true);
    await sendAlerts({ store, mailer, now, environment });
    expect(mailer.sent).toHaveLength(5);
  });

  it("names a number moved to another profile (D-121)", async () => {
    const store = alertStore({
      "alert:messaging-gateway:0001": record({ kind: "kill_switch_on", reason: "number_moved" }),
    });
    const mailer = recordingMailer();
    await sendAlerts({ store, mailer, now, environment });
    expect(mailer.sent[0]?.subject).toBe("Kill switch ON (number moved to another profile)");
    expect(mailer.sent[0]?.lines.join(" ")).not.toMatch(/could not be read/i);
  });

  it("names the environment it runs in", async () => {
    const store = alertStore({
      "alert:messaging-gateway:0001": record({ kind: "reapply_failed", settings: ["profile"] }),
    });
    const mailer = recordingMailer();
    await sendAlerts({ store, mailer, now, environment: "prod" });
    const text = mailer.sent[0]?.lines.join(" ") ?? "";
    expect(text).toContain("heydovo-prod");
    expect(text).not.toContain("staging");
  });

  it("never twice: a record still listed after it was sent (KV is eventually consistent) is only removed", async () => {
    const store = alertStore({
      "alert:messaging-gateway:0001": record({ kind: "kill_switch_on", reason: "global_ceiling" }),
      "alert-sent:messaging-gateway:0001": now.toISOString(),
    });
    const mailer = recordingMailer();
    expect(await sendAlerts({ store, mailer, now, environment })).toEqual({ sent: 0, unsent: 0 });
    expect(mailer.sent).toEqual([]);
    expect(store.data.has("alert:messaging-gateway:0001")).toBe(false);
  });

  it("a sent marker that cannot be written still removes the record, so it is not sent again", async () => {
    const store = alertStore({
      "alert:messaging-gateway:0001": record({ kind: "kill_switch_on", reason: "global_ceiling" }),
    });
    store.put = (key, value) => {
      if (key.startsWith("alert-sent:")) return Promise.reject(new Error("kv"));
      store.data.set(key, value);
      return Promise.resolve();
    };
    const mailer = recordingMailer();
    await sendAlerts({ store, mailer, now, environment });
    await sendAlerts({ store, mailer, now, environment });
    expect(mailer.sent).toHaveLength(1);
    expect(store.data.has("alert:messaging-gateway:0001")).toBe(false);
  });

  it("a failed email keeps the record for the next run", async () => {
    const store = alertStore({
      "alert:messaging-gateway:0001": record({ kind: "kill_switch_on", reason: "global_ceiling" }),
    });
    const failing: Mailer = { send: () => Promise.reject(new Error("send failed")) };
    expect(await sendAlerts({ store, mailer: failing, now, environment })).toEqual({
      sent: 0,
      unsent: 1,
    });
    expect(store.data.has("alert:messaging-gateway:0001")).toBe(true);
    const mailer = recordingMailer();
    await sendAlerts({ store, mailer, now, environment });
    expect(mailer.sent.map((m) => m.subject)).toEqual(["Kill switch ON (second budget ceiling)"]);
  });

  it("an unreadable or unexpected record is reported as such, never its raw content", async () => {
    const store = alertStore({
      "alert:messaging-gateway:0001": "{oops",
      "alert:messaging-gateway:0002": record({
        kind: "drift_reapplied",
        settings: ["+12045550100"],
      }),
      "alert:messaging-gateway:0003": record({
        kind: "kill_switch_on",
        reason: "Bcc: x@example.com",
      }),
    });
    const mailer = recordingMailer();
    await sendAlerts({ store, mailer, now, environment });
    expect(mailer.sent.map((m) => m.subject)).toEqual([
      "An alert could not be read",
      "An alert could not be read",
      "An alert could not be read",
    ]);
    const all = JSON.stringify(mailer.sent);
    expect(all).not.toContain("+12045550100");
    expect(all).not.toContain("example.com");
    expect(all).not.toContain("oops");
  });
});
