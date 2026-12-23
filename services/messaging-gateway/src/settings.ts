import { TEMPLATES } from "@heydovo/contracts";

import { KILL_ALERTED_KEY } from "./alerts";
import type { Alert, Alerter, KillReason } from "./alerts";
import type { Logger } from "./lib/logger";
import { TELNYX_API } from "./telnyx-send";
import type { Fetch } from "./telnyx-send";

/**
 * Hey Dovo's Telnyx settings from the repository, and the drift check (D-075, D-078 rules 4 and 6,
 * D-109 item 2, D-118; design sections 3.2 and 3.3). Fetch only (no SDK). Endpoints from Telnyx's
 * OpenAPI spec (team-telnyx/openapi spec3.json) and the skills telnyx-messaging-profiles-javascript,
 * telnyx-numbers-config-javascript and telnyx-messaging-javascript (autoresp_configs); no
 * team-telnyx/telnyx-code-examples sample covers drift.
 *
 * The account is shared (D-072, D-073 item 4): only our profile, its auto-response rules and our
 * number are ever read or written, all pinned below and checked against the Worker's vars.
 *
 * Every 5 minutes (D-121; Telnyx's audit log does not show API changes, so it is not read),
 * `runDriftCheck`: a kill switch found on with no alert written for it gets one (a failed write is
 * retried); then the full compare (5 reads).
 * The compare: a webhook URL changed (or any failover URL), or our number on another profile, flips
 * the persisted kill switch BEFORE the write (D-078 rule 4; D-121); our profile gone (404), or
 * refused (401, 403) 3 runs in a row, also flips it (fail closed); a 429, 5xx or timeout never does.
 * The PATCH carries only the drifted fields. Each drifted setting is written back (PATCH profile,
 * which also detaches any assistant; PUT rule; DELETE any other rule on our profile, D-118 item 3;
 * PATCH number) and the answer verified against the repository: only a verified write is "put back".
 * A setting that could not be put back is emailed at once, at most once per UTC day; a read that
 * failed (nothing found wrong) only when 3 checks in a row had one, with its own email a day
 * (D-218). The compare still retries each run, and a clean one saves its time for
 * ops-monitor. At most 3 writes per target a UTC day; past that, one `not_converging` alert and no
 * more writes until the next day. A deleted rule is
 * not re-created (a new id would not be the repository's). Telnyx errors fail that setting; nothing
 * throws. Logs name settings and outcomes only, never the key, a URL, a number or a text.
 */

/** Per environment: our profile and number (also in wrangler.jsonc), webhook and rule ids. */
export interface Desired {
  profileId: string;
  numberE164: string;
  webhookUrl: string;
  stopRuleId: string;
  startRuleId: string;
}

/**
 * heydovo-staging (D-072). The webhook is wrangler.jsonc's staging route (a test keeps them equal);
 * the rules were created 2026-12-03 (D-111, D-113, D-114; docs/PENDING.md). Production has no
 * profile yet; local has none, so the check is off there.
 */
export const DESIRED: Partial<Record<"local" | "staging" | "prod", Desired>> = {
  staging: {
    profileId: "4001a234-63ae-4013-bba4-0ed6ff2d871c",
    numberE164: "+14375633122",
    webhookUrl: "https://messaging-staging.heydovo.com/webhooks/messaging",
    stopRuleId: "d1f99eab-5d85-4089-ab6b-87dc4fdf41d0",
    startRuleId: "e4d1abb9-ac18-4aed-8097-0aeaa66a2cba",
  },
};

/** The desired state for this Worker, or why the check does not run. */
export function desiredFor(
  environment: "local" | "staging" | "prod",
  profileId: string,
  numberE164: string,
): Desired | "off" | "missing" | "mismatch" {
  const desired = DESIRED[environment];
  if (desired === undefined) return environment === "local" ? "off" : "missing";
  return desired.profileId === profileId && desired.numberE164 === numberE164
    ? desired
    : "mismatch";
}

/** Telnyx's 11 default stop words and the French ones (D-110 item 3). */
export const STOP_KEYWORDS = [
  "STOP",
  "STOPALL",
  "STOP ALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
  "REVOKE",
  "OPT OUT",
  "OPTOUT",
  "OPT-OUT",
  "ARRET",
  "ARRÊT",
  "ARRETER",
  "ARRÊTER",
] as const;
/** D-111 item 1, its French ending by D-114 (no contracts template: Telnyx sends it, D-111). */
export const STOP_TEXT =
  "Dovo: You won't get more texts from us, and any order waiting for your answer is cancelled. Manage or come back: heydovo.com/stop. Reply START to resume. / Vous ne recevrez plus de textos de Dovo, et toute commande en attente de votre réponse est annulée. Gérer ou revenir : heydovo.com/stop. Répondez START pour reprendre.";
/** START and UNSTOP only (D-114); REPRENDRE stays for vendors. */
export const START_KEYWORDS = ["START", "UNSTOP"] as const;
const startText = TEMPLATES["messaging.start_confirmed"].text;
/** D-113: `messaging.start_confirmed`, English then French, as D-111's STOP reply. */
export const START_TEXT = `${startText.en({})} / ${startText.fr({})}`;

const RULES = [
  { op: "stop", keywords: STOP_KEYWORDS, text: STOP_TEXT, id: (d: Desired) => d.stopRuleId },
  { op: "start", keywords: START_KEYWORDS, text: START_TEXT, id: (d: Desired) => d.startRuleId },
] as const;

const TIMEOUT_MS = 10_000;
/** Writes per target per UTC day before it stops and alerts `not_converging`. */
const MAX_WRITES = 3;
/** Our profile's consecutive refused reads (401, 403), kept a day; at 3 the switch flips. */
const READ_MISSES_KEY = "messaging-gateway:profile_read_misses";
/** A kill switch that could not be stored; retried first on every run until it is (D-121 item 6). */
const PENDING_FLIP_KEY = "messaging-gateway:pending_flip";
const KILL_REASONS: ReadonlySet<string> = new Set<KillReason>([
  "global_ceiling",
  "webhook_changed",
  "number_moved",
  "profile_unreadable",
  "unknown",
]);
const MAX_READ_MISSES = 3;
/** Checks in a row with a read that failed, whichever setting it was, kept a day. */
const READ_FAILURES_KEY = "messaging-gateway:read_failures";
/** From this many on, the failed reads are emailed (D-218). */
const MAX_READ_FAILURES = 3;
/** When the last check that found every setting right started (ISO 8601, UTC); ops-monitor reads it. */
const LAST_CLEAN_KEY = "messaging-gateway:last_clean_check";

/** OPS_KV, for write counts, read misses, failure-email markers and the kill-switch alert marker. */
export interface DriftState {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface DriftDeps {
  apiKey: string;
  fetch: Fetch;
  now: () => number;
  log: Logger;
  desired: Desired;
  state: DriftState;
  killSwitchOn(): Promise<boolean>;
  /** Sets the persisted kill switch (relay_flags); true when this call set it. */
  flagKillSwitch(reason: KillReason): Promise<boolean>;
  alert: Alerter;
}

export const driftDue = (scheduledTime: number): boolean =>
  new Date(scheduledTime).getUTCMinutes() % 5 === 0;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const norm = (value: unknown) => (typeof value === "string" ? value.normalize("NFC").trim() : "");

type Answer = { ok: true; data: unknown } | { ok: false; status?: number };

/** One Telnyx call: `data` on a 200, else the status (logged, never the body). */
async function call(
  deps: DriftDeps,
  method: "GET" | "PATCH" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<Answer> {
  try {
    const response = await deps.fetch(`${TELNYX_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${deps.apiKey}`,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      deps.log.warn("telnyx_settings_call_failed", { method, httpStatus: response.status });
      return { ok: false, status: response.status };
    }
    const json: unknown = await response.json().catch(() => ({}));
    return { ok: true, data: isRecord(json) ? json["data"] : undefined };
  } catch (error) {
    deps.log.warn("telnyx_settings_call_failed", { method, errorType: (error as Error).name });
    return { ok: false };
  }
}

const WEBHOOK_SETTINGS = new Set(["profile.webhook_url", "profile.webhook_failover_url"]);

function profileDrift(profile: Record<string, unknown>, desired: Desired): string[] {
  const features = isRecord(profile["features"]) ? profile["features"] : {};
  const failover = profile["webhook_failover_url"];
  const assistant = profile["ai_assistant_id"];
  return [
    profile["webhook_url"] !== desired.webhookUrl && "profile.webhook_url",
    failover !== null &&
      failover !== "" &&
      failover !== undefined &&
      "profile.webhook_failover_url",
    profile["webhook_api_version"] !== "2" && "profile.webhook_api_version",
    assistant !== null && assistant !== undefined && "profile.ai_assistant_id",
    features["ai_opt_out_detection_enabled"] !== false && "profile.ai_opt_out_detection",
  ].filter((s): s is string => typeof s === "string");
}

function ruleHolds(live: unknown, rule: (typeof RULES)[number]): boolean {
  if (!isRecord(live)) return false;
  const words = Array.isArray(live["keywords"])
    ? live["keywords"].map((w) => norm(w).toUpperCase())
    : [];
  return (
    live["op"] === rule.op &&
    live["country_code"] === "CA" &&
    norm(live["resp_text"]) === norm(rule.text) &&
    words.length === rule.keywords.length &&
    rule.keywords.every((word) => words.includes(word.normalize("NFC")))
  );
}

/** A setting name for another rule: its op and country only, never its text or keywords. */
function unexpectedName(rule: Record<string, unknown>): string {
  const op = ["start", "stop", "info"].includes(String(rule["op"])) ? String(rule["op"]) : "other";
  const country = String(rule["country_code"]);
  const where =
    country === "*" ? "any" : /^[A-Z]{2}$/.test(country) ? country.toLowerCase() : "other";
  return `autoresp_unexpected.${op}_${where}`;
}

/**
 * Counts this check's failed reads; true when they are to be emailed. A check whose reads were all
 * answered starts the count again. A count that cannot be read, stored or understood is emailed: the
 * owner hears once too often rather than never.
 */
async function readsKeepFailing(state: DriftState, failing: boolean): Promise<boolean> {
  if (!failing) {
    await state.delete(READ_FAILURES_KEY).catch(() => undefined);
    return false;
  }
  try {
    const stored = (await state.get(READ_FAILURES_KEY)) ?? "0";
    if (!/^\d{1,9}$/.test(stored)) return true;
    const count = Number(stored) + 1;
    await state.put(READ_FAILURES_KEY, String(count), 86_400);
    return count >= MAX_READ_FAILURES;
  } catch {
    return true;
  }
}

/** Compares our profile, rules and number with the repository and puts back what drifted. */
export async function compareAndReapply(
  deps: DriftDeps,
): Promise<{ drifted: string[]; failed: string[]; ok: boolean }> {
  const { desired } = deps;
  const startedAt = new Date(deps.now()).toISOString();
  const day = startedAt.slice(0, 10);
  const drifted: string[] = [];
  const failed: string[] = [];
  /** The part of `failed` that was only not read: nothing was found wrong with it. */
  const unread: string[] = [];
  const reapplied: string[] = [];
  const stuck: string[] = [];
  let held = false;

  /** A 404 is an answer (the setting is gone), so it is not counted as unread. */
  const readFailed = (setting: string, answer: Answer) => {
    failed.push(setting);
    if (answer.ok || answer.status !== 404) unread.push(setting);
  };

  /** A switch that cannot be stored is kept as pending, so the write it guards still goes at once. */
  const flip = async (reason: KillReason) => {
    try {
      if (await deps.flagKillSwitch(reason)) {
        deps.log.warn("relay_kill_switch_on", { reason });
        await deps.alert({ kind: "kill_switch_on", reason });
      }
      await deps.state.delete(PENDING_FLIP_KEY).catch(() => undefined);
    } catch (error) {
      deps.log.error("kill_switch_set_failed", { errorType: (error as Error).name });
      if (!failed.includes("kill_switch")) failed.push("kill_switch");
      await deps.state.put(PENDING_FLIP_KEY, reason, 7 * 86_400).catch(() => undefined);
    }
  };

  const pending = await deps.state.get(PENDING_FLIP_KEY).catch(() => null);
  // A value we did not write (corrupted, hand-edited) still flips, as "unknown".
  if (pending !== null) await flip(KILL_REASONS.has(pending) ? (pending as KillReason) : "unknown");

  /** One capped, verified write for `target`, covering `settings`. */
  const reapply = async (
    target: string,
    settings: string[],
    write: () => Promise<Answer>,
    verify: (data: unknown) => boolean,
  ) => {
    const key = `messaging-gateway:writes:${day}:${target}`;
    const count = Number((await deps.state.get(key).catch(() => null)) ?? "0") || 0;
    if (count >= MAX_WRITES) {
      held = true;
      if (count === MAX_WRITES) stuck.push(...settings);
      await deps.state.put(key, String(count + 1), 2 * 86_400).catch(() => undefined);
      return;
    }
    await deps.state.put(key, String(count + 1), 2 * 86_400).catch(() => undefined);
    const answer = await write();
    if (answer.ok && verify(answer.data)) reapplied.push(...settings);
    else failed.push(...settings);
  };

  const profilePath = `/messaging_profiles/${encodeURIComponent(desired.profileId)}`;
  const profile = await call(deps, "GET", profilePath);
  if (!profile.ok || !isRecord(profile.data)) {
    readFailed("profile", profile);
    // Fail closed (D-121): at once on a 404 (our profile is gone); a 401 or 403 after 3 in a row.
    // A 429, 5xx or timeout never flips: it only counts towards the failed-read email.
    const status = profile.ok ? 0 : (profile.status ?? 0);
    if (status === 404) await flip("profile_unreadable");
    else if (status === 401 || status === 403) {
      const misses = (Number(await deps.state.get(READ_MISSES_KEY).catch(() => null)) || 0) + 1;
      await deps.state.put(READ_MISSES_KEY, String(misses), 86_400).catch(() => undefined);
      if (misses >= MAX_READ_MISSES) await flip("profile_unreadable");
    }
  } else {
    await deps.state.delete(READ_MISSES_KEY).catch(() => undefined);
    const found = profileDrift(profile.data, desired);
    drifted.push(...found);
    // Before any write (D-078 rule 4); if it cannot be stored, it stays pending and the URL is
    // still put back at once (D-075).
    if (found.some((s) => WEBHOOK_SETTINGS.has(s))) await flip("webhook_changed");
    if (found.length > 0) {
      const features = isRecord(profile.data["features"]) ? profile.data["features"] : {};
      await reapply(
        "profile",
        found,
        () =>
          // Only the drifted fields: a URL that did not drift is never written.
          call(deps, "PATCH", profilePath, {
            ...(found.includes("profile.webhook_url") ? { webhook_url: desired.webhookUrl } : {}),
            ...(found.includes("profile.webhook_failover_url")
              ? { webhook_failover_url: null }
              : {}),
            ...(found.includes("profile.webhook_api_version") ? { webhook_api_version: "2" } : {}),
            ...(found.includes("profile.ai_assistant_id") ? { ai_assistant_id: null } : {}),
            // Telnyx's other feature flags are kept as they are.
            ...(found.includes("profile.ai_opt_out_detection")
              ? { features: { ...features, ai_opt_out_detection_enabled: false } }
              : {}),
          }),
        (data) => isRecord(data) && profileDrift(data, desired).length === 0,
      );
    }
  }

  for (const rule of RULES) {
    const setting = `autoresp.${rule.op}`;
    const path = `${profilePath}/autoresp_configs/${encodeURIComponent(rule.id(desired))}`;
    const live = await call(deps, "GET", path);
    if (!live.ok && live.status !== 404) {
      readFailed(setting, live);
      continue;
    }
    if (live.ok && ruleHolds(live.data, rule)) continue;
    drifted.push(setting);
    const body = {
      op: rule.op,
      country_code: "CA",
      keywords: [...rule.keywords],
      resp_text: rule.text,
    };
    await reapply(
      setting,
      [setting],
      () => call(deps, "PUT", path, body),
      (data) => ruleHolds(data, rule),
    );
  }

  const listed = await call(deps, "GET", `${profilePath}/autoresp_configs`);
  if (!listed.ok || !Array.isArray(listed.data)) readFailed("autoresp.list", listed);
  else {
    const ours = new Set([desired.stopRuleId, desired.startRuleId]);
    for (const rule of listed.data) {
      if (!isRecord(rule) || ours.has(String(rule["id"]))) continue;
      // Deleted from our own profile only (D-118 item 3), and emailed.
      const name = unexpectedName(rule);
      drifted.push(name);
      const id = String(rule["id"]);
      if (!/^[0-9A-Za-z-]{1,64}$/.test(id)) {
        failed.push(name);
        continue;
      }
      await reapply(
        "autoresp_unexpected",
        [name],
        () => call(deps, "DELETE", `${profilePath}/autoresp_configs/${id}`),
        () => true,
      );
    }
  }

  const numberPath = `/phone_numbers/${encodeURIComponent(desired.numberE164)}/messaging`;
  const number = await call(deps, "GET", numberPath);
  if (!number.ok || !isRecord(number.data)) readFailed("number", number);
  else if (number.data["messaging_profile_id"] !== desired.profileId) {
    drifted.push("number.messaging_profile_id");
    // Before the write, like a changed webhook URL: texts were going to another profile (D-121).
    await flip("number_moved");
    await reapply(
      "number",
      ["number.messaging_profile_id"],
      () => call(deps, "PATCH", numberPath, { messaging_profile_id: desired.profileId }),
      (data) => isRecord(data) && data["messaging_profile_id"] === desired.profileId,
    );
  }

  if (reapplied.length > 0) await deps.alert({ kind: "drift_reapplied", settings: reapplied });
  /** At most one failure email per UTC day and lane (D-121): one lane never silences another. */
  const alertFailure = async (lane: string, alert: Alert) => {
    const key = `messaging-gateway:failed_alerted:${day}${lane}`;
    if ((await deps.state.get(key).catch(() => null)) !== null) return;
    if (await deps.alert(alert)) await deps.state.put(key, "1", 2 * 86_400).catch(() => undefined);
  };
  const notPutBack = failed.filter((setting) => !unread.includes(setting));
  if (notPutBack.length > 0)
    await alertFailure(notPutBack.includes("kill_switch") ? ":kill_switch" : "", {
      kind: "reapply_failed",
      settings: notPutBack,
    });
  if (await readsKeepFailing(deps.state, unread.length > 0))
    await alertFailure(":read", { kind: "reapply_failed", settings: unread, unread: true });
  if (stuck.length > 0) await deps.alert({ kind: "not_converging", settings: stuck });
  const ok = failed.length === 0 && !held;
  const clean = ok && drifted.length === 0;
  if (clean) await deps.state.put(LAST_CLEAN_KEY, startedAt).catch(() => undefined);
  deps.log[clean ? "info" : "warn"]("telnyx_drift", {
    drifted,
    failed,
    held,
  });
  return { drifted, failed, ok };
}

/** A kill switch found on with no alert written for it gets one; the marker goes once it is off. */
async function reconcileKillSwitchAlert(deps: DriftDeps): Promise<void> {
  try {
    const on = await deps.killSwitchOn();
    const marked = (await deps.state.get(KILL_ALERTED_KEY)) !== null;
    if (on && !marked) await deps.alert({ kind: "kill_switch_on", reason: "unknown" });
    else if (!on && marked) await deps.state.delete(KILL_ALERTED_KEY);
  } catch (error) {
    deps.log.warn("kill_switch_alert_check_failed", { errorType: (error as Error).name });
  }
}

/** The 5-minute run. Never throws. */
export async function runDriftCheck(deps: DriftDeps): Promise<void> {
  await reconcileKillSwitchAlert(deps);
  await compareAndReapply(deps);
}
