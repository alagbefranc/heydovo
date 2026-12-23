import { adminServiceEvents, Settings, SETTINGS_DEFAULTS } from "@heydovo/contracts";
import type { StaffActor } from "@heydovo/contracts";

import { auditActor, emit, keyedWrite, staffRole, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";
import { errorFields, refuse } from "./refuse";

/**
 * The platform settings (packages/contracts `Settings`; D-057). `admin.settings` holds one row per
 * leaf changed from its default; the value every service reads from the KV cache (`settings:v1`)
 * is the contract's defaults with those rows put in, checked whole against the contract.
 * No RPC reaches this yet: packages/contracts names no settings method (CLAUDE.md, Open items).
 */

type Tree = Record<string, unknown>;
const isGroup = (value: unknown): value is Tree =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function leaves(tree: Tree, prefix = ""): string[] {
  return Object.entries(tree).flatMap(([name, value]) =>
    isGroup(value) ? leaves(value, `${prefix}${name}.`) : [`${prefix}${name}`],
  );
}

/** Every setting's path, as `settings.changed` names it ("linkTtl.setupMin"). */
export const SETTING_KEYS: readonly string[] = leaves(SETTINGS_DEFAULTS);

export function settingAt(settings: Settings, key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>((value, name) => (isGroup(value) ? value[name] : undefined), settings);
}

/**
 * The defaults with `rows` put in. A key the contract no longer has is left out: the readers'
 * schema is strict, so one unknown key would make every service refuse the whole value.
 */
function treeOf(rows: readonly { key: string; value: unknown }[]): Tree {
  const tree = structuredClone(SETTINGS_DEFAULTS) as unknown as Tree;
  for (const { key, value } of rows) {
    if (!SETTING_KEYS.includes(key)) continue;
    const path = key.split(".");
    const leaf = path.at(-1) ?? key;
    const group = path.slice(0, -1).reduce<Tree>((at, name) => at[name] as Tree, tree);
    group[leaf] = value;
  }
  return tree;
}

/**
 * The whole value with `rows` put in, or undefined when it breaks the contract (a value out of its
 * range, two that contradict each other).
 */
export function composeSettings(
  rows: readonly { key: string; value: unknown }[],
): Settings | undefined {
  const parsed = Settings.safeParse(treeOf(rows));
  return parsed.success ? parsed.data : undefined;
}

/** The settings that break the contract, by key; of two that contradict, the one its rule names. */
export function invalidSettings(rows: readonly { key: string; value: unknown }[]): string[] {
  const parsed = Settings.safeParse(treeOf(rows));
  return parsed.success
    ? []
    : [...new Set(parsed.error.issues.map(({ path }) => path.map(String).join(".")))];
}

export interface SettingView {
  key: string;
  value: unknown;
  defaultValue: unknown;
  /** 0: never changed. Sent back with a change, so nobody overwrites what they did not see. */
  version: number;
  updatedBy?: string;
  updatedAt?: Date;
}

/** Every setting as it stands. The owner alone (docs/AUTH.md §7). */
export async function listSettings(
  deps: Deps,
  input: { actor: StaffActor },
): Promise<SettingView[]> {
  if (input.actor.role !== "owner") throw refuse("FORBIDDEN");
  const rows = await deps.store.tx(staffRole(input.actor), (tx) => tx.settings());
  return SETTING_KEYS.map((key) => {
    const row = rows.find((r) => r.key === key);
    const defaultValue = settingAt(SETTINGS_DEFAULTS, key);
    return row === undefined
      ? { key, value: defaultValue, defaultValue, version: 0 }
      : { ...row, defaultValue };
  });
}

export interface SettingChange {
  key: string;
  value: unknown;
  expectedVersion: number;
}

/**
 * Changes one or more settings together and answers the new version of each that changed. All of
 * them or none: the whole value must hold to the contract, under one lock, so two owners cannot
 * each make a change that only breaks a rule together with the other's. Then the value is
 * published; if that fails the change stands and the sweep publishes it.
 *
 * [CONFIRM owner] decide before any RPC reaches this: one owner alone could raise
 * `refundTwoPersonThresholdCents` (up to $10,000) and `refundStaffDailyCapCents` (up to $50,000)
 * together, and so switch off D-026's rule that a large refund takes two people. No RPC does today.
 */
export async function changeSettings(
  deps: Deps,
  input: { actor: StaffActor; changes: readonly SettingChange[]; idempotencyKey: string },
  correlationId: string,
): Promise<Record<string, number>> {
  const { actor, changes } = input;
  if (actor.role !== "owner") throw refuse("FORBIDDEN");
  const keys = changes.map(({ key }) => key);
  if (
    !keys.every((key) => SETTING_KEYS.includes(key)) ||
    new Set(keys).size < keys.length ||
    // The contract would read "nothing" as the default: never a quiet way back to it.
    changes.some(({ value }) => value === undefined)
  ) {
    throw refuse("VALIDATION_FAILED");
  }
  const versions = await keyedWrite(deps, {
    method: "changeSettings",
    input: { ...input },
    work: async (tx) => {
      await tx.lock("settings", "all");
      const rows = await tx.settings();
      const before = composeSettings(rows);
      const after = composeSettings([...rows, ...changes]);
      if (after === undefined) {
        // Not always one of these changes: a stored value can be what breaks it.
        deps.logger(correlationId).warn("settings_change_refused", {
          settings: invalidSettings([...rows, ...changes]),
        });
        throw refuse("VALIDATION_FAILED");
      }
      const at = new Date(deps.now());
      const out: Record<string, number> = {};
      for (const { key, expectedVersion } of changes) {
        const row = rows.find((r) => r.key === key);
        const version = row?.version ?? 0;
        if (version !== expectedVersion) throw refuse("CONFLICT");
        const old = before === undefined ? row?.value : settingAt(before, key);
        const value = settingAt(after, key);
        if (value === old) continue;
        out[key] = await tx.saveSetting({ key, value, updatedBy: actor.id, updatedAt: at });
        await tx.audit({
          actor: auditActor(actor),
          action: "setting.changed",
          targetType: "setting",
          targetId: key,
          before: { value: old, version },
          after: { value, version: out[key] },
          correlationId,
          at,
        });
        await emit(tx, deps.now, adminServiceEvents["settings.changed"], {
          data: { key },
          actor: { kind: "staff", id: actor.id, via: actor.via },
          correlationId,
          idempotencyKey: `settings.changed:${key}:${String(out[key])}`,
        });
      }
      return out;
    },
  });
  await publishSettings(deps, deps.logger(correlationId)).catch((error: unknown) => {
    deps.logger(correlationId).error("settings_publish_failed", errorFields(error));
  });
  return versions;
}

/** The value the database holds, as the cache's text; undefined when it is nothing to publish. */
async function storedValue(deps: Deps, log: Logger): Promise<string | undefined> {
  const rows = await deps.store.tx(SYSTEM, (tx) => tx.settings());
  // Nothing was ever changed: the value infra seeded stands (D-057).
  if (rows.length === 0) return undefined;
  const settings = composeSettings(rows);
  if (settings === undefined) {
    // A range the contract narrowed since: never published, or every reader would refuse it. It
    // holds back every other change too, so the sweep fails, every time, until it is put right.
    log.error("settings_invalid", { settings: invalidSettings(rows) });
    throw refuse("INTERNAL_ERROR");
  }
  return JSON.stringify(settings);
}

const MAX_ROUNDS = 5;

/**
 * Puts the stored value in the cache when the cache holds another, and looks again afterwards: a
 * publisher that read the database before someone else's change and wrote after it would leave the
 * older value behind.
 */
export async function publishSettings(
  deps: Deps,
  log: Logger = deps.logger(uuidv7()),
): Promise<void> {
  // The cache is read once: KV may answer an older value for a minute after a write.
  let published = await deps.cache.get();
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const wanted = await storedValue(deps, log);
    if (wanted === undefined || wanted === published) return;
    await deps.cache.put(wanted);
    published = wanted;
  }
}
