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
/** What src/outbox.ts reports for the weekly email while nothing is stuck. */
const outboxes = { clean: true, lines: ["- internal messages: none stuck"] };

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
    await sendWeekly([URL_A, URL_B], { store: good, mailer, now, outboxes });
    expect(mailer.sent.map((m) => m.subject)).toEqual(["Weekly: needs a look"]);
    await runUptime([URL_A, URL_B], { ...deps, store: good });
    expect(good.data.get("uptime:lastRun")).toBe(now.toISOString());
  });
});

/** The store, but writing any key under `prefix` fails, as when KV refuses writes. */
function failingWrites<S extends Store>(store: S, prefix: string): S {
  return {
    ...store,
    put: (key, value, ttlSeconds) =>
      key.startsWith(prefix)
        ? Promise.reject(new Error("KV write failed"))
        : store.put(key, value, ttlSeconds),
  };
}

/** The 5-minute runs from `now` on, as the cron makes them. */
const runs = (count: number): Date[] =>
  Array.from({ length: count }, (_, i) => new Date(now.getTime() + i * 5 * 60_000));

describe("an email whose going out cannot be remembered", () => {
  const fetcher = answer(503, {});

  it("a state that cannot be saved: one email, however long it lasts, and every run says so", async () => {
    const store = failingWrites(memoryStore(), "uptime:");
    const mailer = recordingMailer();
    const results = [];
    for (const at of runs(24)) {
      results.push(await runUptime([URL_A], { fetcher, store, mailer, now: at }));
    }
    expect(mailer.sent).toHaveLength(1);
    expect(results.every((r) => r.unsent === 1)).toBe(true);
  });

  it("a state that could not be saved once is saved on the next run, without a second email", async () => {
    const kept = memoryStore();
    const mailer = recordingMailer();
    const [first, second] = runs(2) as [Date, Date];
    await runUptime([URL_A], {
      fetcher,
      store: failingWrites(kept, "uptime:"),
      mailer,
      now: first,
    });
    const healed = await runUptime([URL_A], { fetcher, store: kept, mailer, now: second });
    expect(healed.unsent).toBe(0);
    expect(mailer.sent).toHaveLength(1);
    expect(JSON.parse(kept.data.get(`uptime:${URL_A}`) ?? "{}")).toMatchObject({ state: "down" });
  });

  it("a store that takes no write at all: told within 15 minutes, then four times an hour at most", async () => {
    const store = failingWrites(memoryStore(), "");
    const mailer = recordingMailer();
    const told: string[] = [];
    // Down from 10:05 on.
    for (const at of runs(25).slice(1)) {
      const before = mailer.sent.length;
      await runUptime([URL_A], { fetcher, store, mailer, now: at });
      if (mailer.sent.length > before) told.push(at.toISOString().slice(11, 16));
    }
    expect(told).toEqual(["10:15", "10:30", "10:45", "11:00", "11:15", "11:30", "11:45", "12:00"]);
  });

  it("noted, but nothing says whether it went out (the Worker died): sent 15 minutes later", async () => {
    const store = memoryStore({ [`mailing:${URL_A}:down:first`]: now.toISOString() });
    const mailer = recordingMailer();
    const told: number[] = [];
    for (const at of runs(6).slice(1)) {
      await runUptime([URL_A], { fetcher, store, mailer, now: at });
      told.push(mailer.sent.length);
    }
    expect(told).toEqual([0, 0, 1, 1, 1]);
  });

  it("a note from the future holds nothing back", async () => {
    const store = memoryStore({ [`mailing:${URL_A}:down:first`]: "2030-01-01T00:00:00.000Z" });
    const mailer = recordingMailer();
    await runUptime([URL_A], { fetcher, store, mailer, now });
    expect(mailer.sent).toHaveLength(1);
  });

  it("an email that failed is tried again on the next run, not 15 minutes later", async () => {
    // KV takes one write a second to a key: here, one a run.
    const kept = memoryStore();
    const written = new Set<string>();
    const store: Store = {
      ...kept,
      put: (key, value) => {
        if (written.has(key)) return Promise.reject(new Error("429 Too Many Requests"));
        written.add(key);
        return kept.put(key, value);
      },
    };
    const [first, second] = runs(2) as [Date, Date];
    const failing: Mailer = { send: () => Promise.reject(new Error("send failed")) };
    await runUptime([URL_A], { fetcher, store, mailer: failing, now: first });
    written.clear();
    const mailer = recordingMailer();
    await runUptime([URL_A], { fetcher, store, mailer, now: second });
    expect(mailer.sent).toHaveLength(1);
  });

  it("down, back and down again within the hour are three emails", async () => {
    const store = memoryStore();
    const mailer = recordingMailer();
    const up = answer(200, { status: "ok" });
    for (const [i, at] of runs(3).entries()) {
      await runUptime([URL_A], { fetcher: i === 1 ? up : fetcher, store, mailer, now: at });
    }
    expect(mailer.sent.map((m) => m.subject.split(":")[0])).toEqual(["DOWN", "Back up", "DOWN"]);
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
    await sendWeekly([URL_A], { store, mailer, now, outboxes });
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
      outboxes,
    });
    await sendWeekly([], {
      store: memoryStore({
        "db:last": JSON.stringify({ ok: true, problems: [], checkedAt: "2026-11-20T03:17:00Z" }),
      }),
      mailer,
      now,
      outboxes,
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
      outboxes,
    });
    await sendWeekly([URL_A], { store: memoryStore(base), mailer, now, outboxes });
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

  it("all clear with nothing stuck in an outbox; asks for a look when something is (D-240)", async () => {
    const mailer = recordingMailer();
    const deps = { store: memoryStore(clean), mailer, now };
    await sendWeekly([URL_A], { ...deps, outboxes });
    await sendWeekly([URL_A], { ...deps, outboxes: { clean: false, lines: ["- STUCK: 3"] } });
    expect(mailer.sent.map((m) => m.subject)).toEqual([
      "Weekly: all clear",
      "Weekly: needs a look",
    ]);
    expect(mailer.sent[0]?.lines).toContain("- internal messages: none stuck");
    expect(mailer.sent[1]?.lines).toContain("- STUCK: 3");
  });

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
    await sendWeekly([URL_A], {
      store: failingReads(memoryStore(clean), key),
      mailer,
      now,
      outboxes,
    });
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

  it.each([
    ["neither its marker nor its removal can be written: one email", "alert-sent:", 1],
    ["nothing can be written: four an hour at most", "", 8],
  ])("%s, never one every five minutes", async (_, prefix, emails) => {
    const kept = alertStore({
      "alert:messaging-gateway:0001": record({ kind: "kill_switch_on", reason: "global_ceiling" }),
    });
    const store = failingWrites(kept, prefix);
    store.delete = () => Promise.reject(new Error("KV delete failed"));
    const mailer = recordingMailer();
    let counted = 0;
    for (const at of runs(24)) {
      counted += (await sendAlerts({ store, mailer, now: at, environment })).sent;
    }
    expect(mailer.sent).toHaveLength(emails);
    expect(counted).toBe(emails);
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

const CLEAN_KEY = "messaging-gateway:last_clean_check";

/**
 * The emails for these records (kind and fields each), with the last clean check's time if any,
 * under the key `source` writes them at.
 */
async function emailsFor(
  records: Record<string, unknown>[],
  at: Date,
  cleanCheck?: string,
  source = "messaging-gateway",
): Promise<{ subject: string; lines: readonly string[] }[]> {
  const mailer = recordingMailer();
  const store = alertStore({
    ...Object.fromEntries(
      records.map((fields, i) => [`alert:${source}:000${String(i)}`, record(fields)]),
    ),
    ...(cleanCheck === undefined ? {} : { [CLEAN_KEY]: cleanCheck }),
  });
  const result = await sendAlerts({ store, mailer, now: at, environment: "staging" });
  expect(result).toEqual({ sent: records.length, unsent: 0 });
  return mailer.sent;
}

const text = (email: { subject: string; lines: readonly string[] } | undefined): string =>
  [email?.subject, ...(email?.lines ?? [])].join("\n");

describe("a late alert says how old it is", () => {
  const written = Date.parse("2026-12-04T02:41:00.046Z");
  const failure = { kind: "reapply_failed", settings: ["number"], at: "2026-12-04T02:41:00.046Z" };

  it.each([
    [3_600_001, "Late alert, 1 hour old"],
    [23 * 3_600_000, "Late alert, 23 hours old"],
    [25 * 3_600_000, "Late alert, 1 day old"],
    [Date.parse("2026-12-23T19:50:32.000Z") - written, "Late alert, 19 days old"],
  ])("%d ms after it was written: %s, in the subject and the first line", async (age, words) => {
    const [email] = await emailsFor([failure], new Date(written + age));
    expect(email?.subject).toBe(`${words}: Telnyx settings could not be put back: act now`);
    expect(email?.lines[0]).toContain(words);
    expect(email?.lines[0]).toContain("2026-12-04T02:41:00.046Z");
  });

  it("not up to an hour, nor when the record's time is unknown", async () => {
    for (const [fields, at] of [
      [failure, new Date(written + 3_600_000)],
      [{ ...failure, at: "no time" }, new Date(written)],
    ] as const) {
      const [email] = await emailsFor([fields], at);
      expect(email?.subject).toBe("Telnyx settings could not be put back: act now");
      expect(text(email)).not.toContain("Late alert");
    }
  });
});

describe("a failure alert older than the last clean check is cleared", () => {
  const later = new Date("2026-12-01T10:00:32Z");
  const failure = { kind: "reapply_failed", settings: ["profile", "autoresp.stop"] };

  it("says which check found all settings right, and no longer to act now; still sent, naming them", async () => {
    const [email] = await emailsFor([failure], later, "2026-12-01T09:56:00.000Z");
    expect(email?.subject).toBe("Cleared: all Telnyx settings found right");
    expect(email?.lines[0]).toBe(
      "Cleared: the check at 2026-12-01T09:56:00.000Z found all settings right.",
    );
    expect(email?.lines).toContain("- autoresp.stop");
    expect(text(email)).not.toMatch(/act now|may still be wrong/i);
  });

  it("a setting that may have been changed: right again, but still asks who changed it", async () => {
    const [email] = await emailsFor([failure], later, "2026-12-01T09:56:00.000Z");
    expect(text(email)).toContain("Find who changed it");
    expect(text(email)).not.toContain("Nothing to do now");
  });

  it.each([
    ["missing", undefined],
    ["older than the alert", "2026-12-01T09:50:00.000Z"],
    ["the alert's own time", "2026-12-01T09:55:00.000Z"],
    ["not a time", "oops"],
    ["in the future", "2026-12-01T10:05:00.000Z"],
  ])("a clean-check time that is %s: sent as before", async (_what, cleanCheck) => {
    const [email] = await emailsFor([failure], later, cleanCheck);
    expect(email?.subject).toBe("Telnyx settings could not be put back: act now");
    expect(text(email)).toContain("They may still be wrong. Act now");
    expect(text(email)).not.toContain("Cleared");
  });

  it("a clean-check time that cannot be read: sent as before", async () => {
    const store = failingReads(
      alertStore({
        "alert:messaging-gateway:0001": record(failure),
        [CLEAN_KEY]: "2026-12-01T09:56:00.000Z",
      }),
      CLEAN_KEY,
    );
    const mailer = recordingMailer();
    expect(await sendAlerts({ store, mailer, now: later, environment: "staging" })).toEqual({
      sent: 1,
      unsent: 0,
    });
    expect(mailer.sent[0]?.subject).toBe("Telnyx settings could not be put back: act now");
  });

  it("kill-switch, put-back and keep-changing alerts are never cleared: the same words as without a clean check", async () => {
    const records = [
      { kind: "kill_switch_on", reason: "webhook_changed" },
      { kind: "drift_reapplied", settings: ["profile.webhook_url"] },
      { kind: "not_converging", settings: ["profile.webhook_url"] },
      // The switch could not be stored: the settings being right does not turn it on.
      { kind: "reapply_failed", settings: ["kill_switch"] },
    ];
    const cleared = await emailsFor(records, later, "2026-12-01T09:56:00.000Z");
    expect(cleared).toEqual(await emailsFor(records, later));
    expect(cleared.map(text).join("\n")).not.toContain("Cleared");
  });
});

describe("a failure where settings only could not be read (`unread`)", () => {
  const unread = { kind: "reapply_failed", settings: ["profile", "number"], unread: true };

  it("says nothing was found wrong, not that they could not be put back", async () => {
    const [email] = await emailsFor([unread], now);
    expect(email?.subject).toBe("Telnyx settings could not be read");
    expect(email?.lines).toContain("- number");
    expect(text(email)).toContain("Nothing was found wrong");
    expect(text(email)).toContain("While this lasts the settings are not being checked");
    expect(text(email)).toContain("heydovo-staging");
    expect(text(email)).not.toMatch(/put back|act now|may still be wrong/i);
  });

  it("cleared by a later clean check too", async () => {
    const [email] = await emailsFor([unread], now, "2026-12-01T09:56:00.000Z");
    expect(email?.subject).toBe("Cleared: all Telnyx settings found right");
    expect(text(email)).toContain("Nothing to do now");
    expect(text(email)).not.toMatch(/put back|who changed it/i);
  });

  it("anything but `true` keeps the stronger words", async () => {
    for (const mark of [false, "true", 1, null]) {
      const [email] = await emailsFor([{ ...unread, unread: mark }], now);
      expect(email?.subject).toBe("Telnyx settings could not be put back: act now");
    }
  });
});

describe("the five alerts that waited until 2026-12-23 (written before `unread` existed)", () => {
  const sentAt = new Date("2026-12-23T19:50:32.000Z");
  const waiting = [
    {
      kind: "reapply_failed",
      settings: ["profile", "autoresp.stop", "autoresp.start", "autoresp.list", "number"],
      at: "2026-12-04T02:41:00.046Z",
    },
    {
      kind: "drift_reapplied",
      settings: ["profile.ai_opt_out_detection"],
      at: "2026-12-04T07:26:00.986Z",
    },
    { kind: "reapply_failed", settings: ["profile"], at: "2026-12-11T21:46:43.898Z" },
    {
      kind: "reapply_failed",
      settings: ["profile", "autoresp.stop"],
      at: "2026-12-19T04:46:20.369Z",
    },
    { kind: "reapply_failed", settings: ["profile"], at: "2026-12-21T11:36:10.421Z" },
  ];

  it("with a clean check since: each says its age, the failures are cleared, the put-back is told in full", async () => {
    const emails = await emailsFor(waiting, sentAt, "2026-12-23T19:45:59.000Z");
    expect(emails.map((e) => e.subject)).toEqual([
      "Late alert, 19 days old: Cleared: all Telnyx settings found right",
      "Late alert, 19 days old: Telnyx settings drifted and were put back",
      "Late alert, 11 days old: Cleared: all Telnyx settings found right",
      "Late alert, 4 days old: Cleared: all Telnyx settings found right",
      "Late alert, 2 days old: Cleared: all Telnyx settings found right",
    ]);
    expect(emails.map(text).join("\n")).not.toMatch(/act now/i);
    expect(emails[1]?.lines).toContain("- profile.ai_opt_out_detection");
    expect(text(emails[1])).toContain("Find who changed it");
  });

  it("while messaging-gateway does not save its clean checks: each says its age, the rest as before", async () => {
    const emails = await emailsFor(waiting, sentAt);
    expect(emails.map((e) => e.subject)).toEqual([
      "Late alert, 19 days old: Telnyx settings could not be put back: act now",
      "Late alert, 19 days old: Telnyx settings drifted and were put back",
      "Late alert, 11 days old: Telnyx settings could not be put back: act now",
      "Late alert, 4 days old: Telnyx settings could not be put back: act now",
      "Late alert, 2 days old: Telnyx settings could not be put back: act now",
    ]);
  });
});

describe("messaging-gateway's runaway watch", () => {
  const all = [
    { kind: "too_many_texts", count: 412, limit: 300 },
    { kind: "too_many_texts_one_number", count: 55, limit: 40 },
    { kind: "daily_texts_one_number", count: 230, limit: 200, stopped: true },
    { kind: "daily_texts_one_number", count: 230, limit: 200, stopped: false },
    { kind: "too_many_model_turns", count: 350, limit: 300 },
    { kind: "model_spend_fast", count: 62, limit: 50 },
    { kind: "model_budget", percent: 50 },
    { kind: "model_budget", percent: 80 },
  ];

  it("says in the subject what is happening, with the number", async () => {
    expect((await emailsFor(all, now)).map((m) => m.subject)).toEqual([
      "Too many texts: 412 in the last hour",
      "Too many texts to one phone number: 55 in the last hour",
      "Dovo stopped texting one phone number",
      "One phone number got 230 texts in 24 hours",
      "The AI model is very busy: 350 messages in the last hour",
      "The AI model is spending fast: US$0.62 in the last hour",
      "AI model budget: 50% used this month",
      "AI model budget: 80% used this month",
    ]);
  });

  it("each gives the limit, what was or was not stopped, what to do, and how often it comes", async () => {
    const emails = (await emailsFor(all, now)).map(text);
    for (const [n, limit] of [
      "300",
      "40",
      "200",
      "200",
      "300",
      "US$0.50",
      "50%",
      "80%",
    ].entries()) {
      expect(emails[n]).toContain(limit);
      expect(emails[n]).toMatch(/stopped|still working/);
      expect(emails[n]).toContain("What to do:");
      expect(emails[n]).toContain("staging");
      expect(emails[n]).toMatch(/at most one email like this|comes once/i);
    }
    expect(emails[2]).toContain("Codes and security alerts are never stopped.");
  });

  it("a value that is not a whole number in range is reported as unreadable, never repeated", async () => {
    const bad = [
      { kind: "too_many_texts", count: "+12045550100", limit: 300 },
      { kind: "too_many_texts_one_number", count: 55 },
      { kind: "daily_texts_one_number", count: 230, limit: 200, stopped: "yes" },
      { kind: "too_many_model_turns", count: 1.5, limit: 300 },
      { kind: "model_spend_fast", count: -1, limit: 50 },
      { kind: "model_spend_fast", count: 1e12, limit: 50 },
      { kind: "model_budget", percent: 51 },
      { kind: "too_many_texts_x", count: 1, limit: 1 },
    ];
    const emails = await emailsFor(bad, now);
    expect(emails).toHaveLength(bad.length);
    for (const email of emails) {
      expect(email.subject).toBe("An alert could not be read");
      expect(text(email)).not.toContain("2045550");
    }
  });
});

describe("a closed account whose messages could not be erased", () => {
  const eventId = "0198f0c2-7a10-7c3e-9b1d-3f2a5b6c7d8e";
  const gaveUp = { kind: "erasure_gave_up", eventId };

  it("says what was tried, that nothing tries again, and what to do, with the event's id", async () => {
    const [email] = await emailsFor([{ ...gaveUp, at: "2026-12-01T09:55:00.000Z" }], now);
    expect(email?.subject).toBe("A closed account's messages could not be erased");
    expect(text(email)).toContain("closed their account (staging)");
    expect(text(email)).toContain("5 tries");
    // The event may have been a broken one, with nothing kept behind it: never said as a fact.
    expect(text(email)).toContain("Any texts it holds from them are still kept");
    expect(text(email)).toContain("nothing tries again by itself");
    expect(text(email)).toContain("What to do: ask Claude today");
    expect(text(email)).toContain(eventId);
  });

  it("says until when the event is kept, by the alert's own time: also true in a late email", async () => {
    const written = "2026-12-01T09:55:00.000Z";
    for (const days of [0, 6]) {
      const at = new Date(Date.parse(written) + days * 86_400_000);
      const [email] = await emailsFor([{ ...gaveUp, at: written }], at);
      expect(text(email)).toContain("The event is kept until 2026-12-05T09:55:00.000Z.");
    }
    const [untimed] = await emailsFor([{ ...gaveUp, at: "no time" }], now);
    expect(text(untimed)).toContain("The event is kept for 4 days.");
  });

  it.each([
    ["missing", undefined],
    ["a phone number", "+12045550100"],
    ["an id with more behind it", `${eventId} +12045550100`],
    ["not text", { id: eventId }],
  ])("an event id that is %s: still told, without it", async (_what, id) => {
    const [email] = await emailsFor([{ ...gaveUp, eventId: id }], now);
    expect(email?.subject).toBe("A closed account's messages could not be erased");
    expect(text(email)).not.toMatch(/2045550|0198f0c2|object Object|undefined/);
  });

  it("only messaging-gateway says it: another service's is not read as one", async () => {
    const [email] = await emailsFor([gaveUp], now, undefined, "order-booking-service");
    expect(email?.subject).toBe("An alert could not be read");
  });
});

describe("order-booking-service's alerts (D-229)", () => {
  const source = "order-booking-service";
  const refId = "0198f0c2-7a10-7c3e-9b1d-3f2a5b6c7d8e";
  const all = [
    { source, kind: "settlement_stuck", count: 3, refType: "order", refId, step: "refund" },
    { source, kind: "settlement_stuck", count: 1, refType: "booking", refId, step: "capture" },
    { source, kind: "settlement_refused", count: 1, refType: "order", refId, step: "refund" },
    { source, kind: "settlement_refused", count: 2, refType: "order", refId, step: "compensate" },
    { source, kind: "courier_refused", count: 1, refType: "order", refId },
    { source, kind: "courier_refused", count: 4, refType: "order", refId },
    { source, kind: "courier_not_booked", count: 1, refType: "order", refId },
    { source, kind: "courier_not_booked", count: 2, refType: "order", refId },
  ];
  const sent = (records: Record<string, unknown>[]) => emailsFor(records, now, undefined, source);

  it("says in the subject what went wrong and how many", async () => {
    expect((await sent(all)).map((m) => m.subject)).toEqual([
      "3 money steps have been stuck for over an hour",
      "1 money step has been stuck for over an hour",
      "1 money step was refused and will not be tried again: act now",
      "2 money steps were refused and will not be tried again: act now",
      "Uber keeps refusing a courier for 1 order",
      "Uber keeps refusing a courier for 4 orders",
      "No courier for over an hour for 1 order",
      "No courier for over an hour for 2 orders",
    ]);
  });

  it("names the step in plain words and the order to look at, and says what to do", async () => {
    const emails = (await sent(all)).map(text);
    expect(emails[0]).toContain("giving a customer their money back");
    expect(emails[1]).toContain("charging a customer");
    expect(emails[1]).toContain(`booking ${refId}`);
    expect(emails[2]).toContain("The customer has not got that money");
    expect(emails[3]).toContain("paying a store for a cancelled order");
    for (const email of emails) {
      expect(email).toContain(refId);
      expect(email).toContain("What to do:");
      expect(email).toContain("staging");
    }
  });

  it("says whether it is still being tried", async () => {
    const emails = (await sent(all)).map(text);
    expect(emails[0]).toContain("still trying");
    expect(emails[2]).not.toContain("still trying");
    expect(emails[4]).toContain("still trying");
    expect(emails[6]).toContain("still trying");
    expect(emails[6]).not.toContain("Uber said no");
  });

  it("any value we do not expect is unreadable, named after its service, never repeated", async () => {
    const good = { source, kind: "settlement_stuck", count: 1, refType: "order", refId };
    const bad = [
      { ...good, step: "refund", refId: "+12045550100" },
      { ...good, step: "refund", refType: "customer" },
      { ...good, step: "2045550100" },
      { ...good },
      { ...good, step: "refund", count: 0 },
      { ...good, step: "refund", count: "3" },
      { ...good, step: "toString" },
      { ...good, step: "refund", kind: "settlement_x" },
    ];
    const emails = await sent(bad);
    expect(emails).toHaveLength(bad.length);
    for (const email of emails) {
      expect(email.subject).toBe("An alert could not be read");
      expect(text(email)).not.toContain("2045550");
      expect(text(email)).toContain("heydovo-order-booking-service-staging");
    }
  });

  it("who wrote it is read from its key, never from the record", async () => {
    const record = { kind: "settlement_stuck", count: 1, refType: "order", refId, step: "refund" };
    const stuck = "1 money step has been stuck for over an hour";
    expect((await sent([record]))[0]?.subject).toBe(stuck);
    expect((await sent([{ ...record, source: "messaging-gateway" }]))[0]?.subject).toBe(stuck);
    // Another service's key: its record is never one of these, whatever it calls itself.
    const [gateway] = await emailsFor([{ ...record, source }], now);
    expect(text(gateway)).toContain("heydovo-messaging-gateway-staging");
    const [other] = await emailsFor([{ ...record, source }], now, undefined, "someone-else");
    expect(other?.subject).toBe("An alert could not be read");
    expect(text(other)).toContain("a service this monitor does not know");
    expect(text(other)).not.toContain("someone-else");
  });
});
