import { SETTINGS_DEFAULTS, SETTINGS_KV_KEY, Settings } from "@heydovo/contracts";
import type { StaffRole } from "@heydovo/contracts";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";

import { staffRole } from "../../src/deps";
import { listFlags, setFlag } from "../../src/flags";
import type { FlagRules } from "../../src/flags";
import { uuidv7 } from "../../src/lib/ids";
import { changeSettings, listSettings, publishSettings } from "../../src/settings";
import type { Tx } from "../../src/store";
import { depsFor } from "../../src/wiring";
import type { Integration } from "./global-setup";
import {
  advance,
  audit,
  bindings,
  key,
  logged,
  refusal,
  runDaily,
  runSweep,
  sql,
  staff,
  start,
  stop,
} from "./helpers";

/**
 * Settings and flags on the real Postgres (as `svc_admin_app` under RLS) and the local CONFIG_KV.
 * packages/contracts names no method for them yet, so these call the logic directly with the
 * Worker's own wiring (`depsFor`); nothing reaches it from outside.
 */

const setup: Integration = inject("integration");
const owner = staff("owner");
const deps = () => depsFor(env);
const change = (key_: string, value: unknown, expectedVersion = 0, k = key()) =>
  changeSettings(
    deps(),
    { actor: owner, changes: [{ key: key_, value, expectedVersion }], idempotencyKey: k },
    uuidv7(),
  );
/** What delivery-service (the reader of today) does with the cache. */
const cached = async () => Settings.parse(await bindings.CONFIG_KV.get(SETTINGS_KV_KEY, "json"));
const emitted = async (type: string) =>
  (
    await sql<{ key: string }>(
      "select envelope->'data'->>'key' as key from admin.outbox where type = $1 order by id",
      [type],
    )
  ).map((r) => r.key);

describe.skipIf(setup.skip !== undefined)(
  `settings and flags, real database and KV${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    beforeEach(async () => {
      await start();
      await bindings.CONFIG_KV.put(SETTINGS_KV_KEY, JSON.stringify(SETTINGS_DEFAULTS));
    });
    afterEach(stop);

    it("a change is kept, audited, announced by key and published whole for the readers", async () => {
      expect(await change("linkTtl.setupMin", 45)).toEqual({ "linkTtl.setupMin": 1 });
      expect(await cached()).toEqual({
        ...SETTINGS_DEFAULTS,
        linkTtl: { ...SETTINGS_DEFAULTS.linkTtl, setupMin: 45 },
      });
      expect(await emitted("settings.changed")).toEqual(["linkTtl.setupMin"]);
      expect((await audit("linkTtl.setupMin")).at(-1)).toEqual({
        actor_kind: "staff",
        actor_id: owner.id,
        action: "setting.changed",
        target_type: "setting",
        target_id: "linkTtl.setupMin",
        before: { value: 30, version: 0 },
        after: { value: 45, version: 1 },
      });
      advance(1_000);
      expect(await change("linkTtl.setupMin", 60, 1)).toEqual({ "linkTtl.setupMin": 2 });
      expect(await listSettings(deps(), { actor: owner })).toContainEqual({
        key: "linkTtl.setupMin",
        value: 60,
        defaultValue: 30,
        version: 2,
        updatedBy: owner.id,
        updatedAt: new Date(),
      });
    });

    it("the owner alone changes or reads them", async () => {
      for (const role of ["support", "finance", "ops"] as StaffRole[]) {
        const actor = staff(role);
        const input = {
          actor,
          changes: [{ key: "serviceFeeCents", value: 300, expectedVersion: 0 }],
          idempotencyKey: key(),
        };
        expect(await refusal(changeSettings(deps(), input, uuidv7())), role).toBe("FORBIDDEN");
        expect(await refusal(listSettings(deps(), { actor })), role).toBe("FORBIDDEN");
      }
      expect(await sql("select 1 from admin.settings")).toEqual([]);
    });

    it("refuses a value out of range, an unknown key and a contradiction, and changes nothing", async () => {
      expect(await refusal(change("serviceFeeCents", 250_000))).toBe("VALIDATION_FAILED");
      expect(await refusal(change("noSuchSetting", 1))).toBe("VALIDATION_FAILED");
      expect(await refusal(change("linkTtl", { setupMin: 45 }))).toBe("VALIDATION_FAILED");
      expect(await refusal(change("deliveryAbsorbMaxCents", 100))).toBe("VALIDATION_FAILED");
      expect(await sql("select 1 from admin.settings")).toEqual([]);
      expect(await emitted("settings.changed")).toEqual([]);
      expect(await cached()).toEqual(SETTINGS_DEFAULTS);
    });

    it("refuses a change to nothing: never a quiet return to the default", async () => {
      await change("serviceFeeCents", 300);
      expect(await refusal(change("serviceFeeCents", undefined, 1))).toBe("VALIDATION_FAILED");
      expect(await refusal(change("linkTtl.setupMin", undefined))).toBe("VALIDATION_FAILED");
      expect(await sql("select key, value from admin.settings")).toEqual([
        { key: "serviceFeeCents", value: 300 },
      ]);
    });

    it("one change of two whose audit line fails: neither is kept or published", async () => {
      await sql(`alter table admin.audit_log add constraint it_refuses
        check (target_id <> 'serviceFeeCents') not valid`);
      try {
        const input = {
          actor: owner,
          changes: [
            { key: "linkTtl.setupMin", value: 45, expectedVersion: 0 },
            { key: "serviceFeeCents", value: 300, expectedVersion: 0 },
          ],
          idempotencyKey: key(),
        };
        await expect(changeSettings(deps(), input, uuidv7())).rejects.toMatchObject({
          code: "23514",
        });
      } finally {
        await sql("alter table admin.audit_log drop constraint it_refuses");
      }
      expect(await sql("select 1 from admin.settings")).toEqual([]);
      expect(await sql("select 1 from admin.idempotency")).toEqual([]);
      expect(await emitted("settings.changed")).toEqual([]);
      expect(await cached()).toEqual(SETTINGS_DEFAULTS);
    });

    it("the database refuses a change in another owner's name", async () => {
      const colleague = staff("owner");
      const at = new Date();
      const asOwner = (work: (tx: Tx) => Promise<unknown>) =>
        deps().store.tx(staffRole(owner), work, "write");
      const setting = { key: "serviceFeeCents", value: 300, updatedAt: at };
      const flag = { key: "channel.whatsapp", enabled: true, rules: {}, updatedAt: at };
      for (const updatedBy of [colleague.id]) {
        await expect(asOwner((tx) => tx.saveSetting({ ...setting, updatedBy }))).rejects.toThrow();
        await expect(asOwner((tx) => tx.saveFlag({ ...flag, updatedBy }))).rejects.toThrow();
      }
      expect(await asOwner((tx) => tx.saveSetting({ ...setting, updatedBy: owner.id }))).toBe(1);
      expect(await asOwner((tx) => tx.saveFlag({ ...flag, updatedBy: owner.id }))).toBe(1);
    });

    it("two that only work together change together", async () => {
      const versions = await changeSettings(
        deps(),
        {
          actor: owner,
          changes: [
            { key: "deliveryAbsorbCapCents", value: 2_000, expectedVersion: 0 },
            { key: "deliveryAbsorbMaxCents", value: 3_000, expectedVersion: 0 },
          ],
          idempotencyKey: key(),
        },
        uuidv7(),
      );
      expect(versions).toEqual({ deliveryAbsorbCapCents: 1, deliveryAbsorbMaxCents: 1 });
      expect(await cached()).toMatchObject({
        deliveryAbsorbCapCents: 2_000,
        deliveryAbsorbMaxCents: 3_000,
      });
    });

    it("refuses one setting named twice in a change", async () => {
      const changes = [300, 350].map((value) => ({
        key: "serviceFeeCents",
        value,
        expectedVersion: 0,
      }));
      const input = { actor: owner, changes, idempotencyKey: key() };
      expect(await refusal(changeSettings(deps(), input, uuidv7()))).toBe("VALIDATION_FAILED");
    });

    it("a change made on an old version is refused, so nobody overwrites what they did not see", async () => {
      await change("serviceFeeCents", 300);
      expect(await refusal(change("serviceFeeCents", 350, 0))).toBe("CONFLICT");
      expect((await cached()).serviceFeeCents).toBe(300);
    });

    it("two owners at once, on two settings that limit each other: never both, if both break the rule", async () => {
      // Alone each is fine (cap 500, max 1500); together the cap would be above the ceiling.
      const outcomes = await Promise.allSettled([
        change("deliveryAbsorbCapCents", 1_400),
        change("deliveryAbsorbMaxCents", 600),
      ]);
      expect(outcomes.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect((await sql("select 1 from admin.settings")).length).toBe(1);
    });

    it("the same value again is no change", async () => {
      expect(await change("serviceFeeCents", 250)).toEqual({});
      expect(await emitted("settings.changed")).toEqual([]);
    });

    it("a retry with the same key changes nothing more", async () => {
      const k = key();
      const first = await change("serviceFeeCents", 300, 0, k);
      expect(await change("serviceFeeCents", 300, 0, k)).toEqual(first);
      expect(await emitted("settings.changed")).toEqual(["serviceFeeCents"]);
    });

    it("a change whose publishing fails stands, and the sweep publishes it", async () => {
      const real = deps();
      const down = {
        ...real,
        cache: { ...real.cache, put: () => Promise.reject(new Error("kv")) },
      };
      const lines = await logged(() =>
        changeSettings(
          down,
          {
            actor: owner,
            changes: [{ key: "serviceFeeCents", value: 300, expectedVersion: 0 }],
            idempotencyKey: key(),
          },
          uuidv7(),
        ),
      );
      expect(lines).toMatchObject([{ level: "error", message: "settings_publish_failed" }]);
      expect((await cached()).serviceFeeCents).toBe(250);
      await runSweep();
      expect((await cached()).serviceFeeCents).toBe(300);
    });

    it("a slow publisher never leaves an older value behind a newer one", async () => {
      await change("serviceFeeCents", 300);
      await bindings.CONFIG_KV.put(SETTINGS_KV_KEY, JSON.stringify(SETTINGS_DEFAULTS));
      const real = deps();
      let raced = false;
      await publishSettings({
        ...real,
        cache: {
          ...real.cache,
          put: async (value) => {
            // Another owner's change is made and published after this one read the database.
            if (!raced) {
              raced = true;
              await change("serviceFeeCents", 350, 1);
            }
            await real.cache.put(value);
          },
        },
      });
      expect(raced).toBe(true);
      expect((await cached()).serviceFeeCents).toBe(350);
    });

    it("the sweep leaves the seeded value alone until a setting is changed, then repairs the cache", async () => {
      await bindings.CONFIG_KV.delete(SETTINGS_KV_KEY);
      await runSweep();
      expect(await bindings.CONFIG_KV.get(SETTINGS_KV_KEY)).toBeNull();
      await change("serviceFeeCents", 300);
      await bindings.CONFIG_KV.put(SETTINGS_KV_KEY, "{not json");
      await runSweep();
      expect((await cached()).serviceFeeCents).toBe(300);
      const put = vi.spyOn(bindings.CONFIG_KV, "put");
      await runSweep();
      expect(put).not.toHaveBeenCalled();
    });

    it("a stored value the contract no longer allows: never published, the sweep fails and names it", async () => {
      await change("linkTtl.setupMin", 45);
      const published = await cached();
      await sql(`insert into admin.settings values ('serviceFeeCents', '999999', 1, $1, now())`, [
        owner.id,
      ]);
      const lines = await logged(async () => {
        await expect(runSweep()).rejects.toThrow();
      });
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: "error",
          message: "settings_invalid",
          settings: ["serviceFeeCents"],
        }),
      );
      expect(await cached()).toEqual(published);
      // A change to something else is refused, and the log says what is in its way.
      const refused = await logged(async () => {
        expect(await refusal(change("linkTtl.setupMin", 60, 1))).toBe("VALIDATION_FAILED");
      });
      expect(refused).toMatchObject([
        { message: "settings_change_refused", settings: ["serviceFeeCents"] },
      ]);
      // Putting it right publishes everything.
      expect(await change("serviceFeeCents", 300, 1)).toEqual({ serviceFeeCents: 2 });
      expect(await cached()).toMatchObject({ serviceFeeCents: 300, linkTtl: { setupMin: 45 } });
    });

    describe("flags", () => {
      const flag = (rules: FlagRules, expectedVersion = 0, actor = owner) =>
        setFlag(
          deps(),
          {
            actor,
            key: "channel.whatsapp",
            enabled: true,
            rules,
            expectedVersion,
            idempotencyKey: key(),
          },
          uuidv7(),
        );

      it("is kept with its version, audited and announced", async () => {
        expect(await flag({ percentage: 10 })).toEqual({ version: 1 });
        advance(1_000);
        expect(await flag({ cities: ["Toronto"] }, 1)).toEqual({ version: 2 });
        expect(await listFlags(deps(), { actor: owner })).toEqual([
          {
            key: "channel.whatsapp",
            enabled: true,
            rules: { cities: ["Toronto"] },
            version: 2,
            updatedBy: owner.id,
            updatedAt: new Date(),
          },
        ]);
        expect(await emitted("flag.changed")).toEqual(["channel.whatsapp", "channel.whatsapp"]);
        expect((await audit("channel.whatsapp")).at(-1)).toMatchObject({
          actor_id: owner.id,
          action: "flag.changed",
          before: { enabled: true, rules: { percentage: 10 }, version: 1 },
          after: { enabled: true, rules: { cities: ["Toronto"] }, version: 2 },
        });
      });

      it("the owner alone; an old version, a bad key or an unknown rule is refused", async () => {
        expect(await refusal(flag({}, 0, staff("ops")))).toBe("FORBIDDEN");
        expect(await refusal(listFlags(deps(), { actor: staff("ops") }))).toBe("FORBIDDEN");
        await flag({});
        expect(await refusal(flag({}))).toBe("CONFLICT");
        expect(await refusal(flag({ percentage: 101 }, 1))).toBe("VALIDATION_FAILED");
        for (const bad of ["", "Bad Key", "1x", "x\n", "x".repeat(101), undefined, null, 5]) {
          const input = { actor: owner, key: bad as string, enabled: true, rules: {} };
          expect(
            await refusal(
              setFlag(deps(), { ...input, expectedVersion: 0, idempotencyKey: key() }, uuidv7()),
            ),
            String(bad),
          ).toBe("VALIDATION_FAILED");
        }
      });
    });

    it("the daily job forgets keyed answers, endings and event ids after 30 days, not before", async () => {
      const [old, kept] = [uuidv7(), uuidv7()];
      const hash = "a".repeat(64);
      const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
      await sql(
        `insert into admin.idempotency
           (staff_id, method, idempotency_key, request_hash, response, created_at)
         values ($4, 'assignReviewItem', 'old', $1, '{}', $2),
           ($4, 'assignReviewItem', 'kept', $1, '{}', $3)`,
        [hash, daysAgo(31), daysAgo(29), owner.id],
      );
      await sql(
        `insert into admin.endings (topic, subject_id, ended_at, outcome, created_at)
         values ('handoff', 'old', $1, 'timed_out', $1), ('handoff', 'kept', $2, 'timed_out', $2)`,
        [daysAgo(31), daysAgo(29)],
      );
      await sql(
        `insert into admin.processed_events (event_id, processed_at)
         values ($1, now() - interval '31 days'), ($2, now() - interval '29 days')`,
        [old, kept],
      );
      await runDaily();
      expect(await sql("select idempotency_key from admin.idempotency")).toEqual([
        { idempotency_key: "kept" },
      ]);
      expect(await sql("select subject_id from admin.endings")).toEqual([{ subject_id: "kept" }]);
      expect(
        await sql("select event_id from admin.processed_events where event_id = any($1)", [
          [old, kept],
        ]),
      ).toEqual([{ event_id: kept }]);
    });
  },
);
