import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import {
  ACTION_RECORD_HOURS,
  DECLINE_WINDOW_MINUTES,
  DECLINES_TO_STEP_UP,
  LINKS_PER_TARGET_PER_HOUR,
  PAUSE_LINK_MINUTES,
  READY_LINK_HOURS,
  removeOldCommandSignals,
  SIGNAL_RETENTION_MINUTES,
  STEP_UP_MINUTES,
  UNKNOWN_REF_WINDOW_MINUTES,
  UNKNOWN_REFS_TO_STEP_UP,
} from "../src/vendor-actions";
import { addLink, block, LINK_BASE_URL, meta, NOW, sha256HexOf, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";

/**
 * Slice 5 (docs/ALGORITHMS.md §8, §14, §17, §18; D-074, D-081 A1, A2, C7, C10, C11; D-082 3.9):
 * the vendor's one-tap action link, action records and their button tokens, and the step-up hour,
 * through the handler frame, against the in-memory store with the rules of src/db.ts.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const PHONE = "+14165550167";
const OTHER_PHONE = "+14165550168";
const VENDOR = "0193a1b2-c3d4-7e5f-8a6b-000000000001";
const LOCATION = "0193a1b2-c3d4-7e5f-8a6b-000000000002";
const OTHER_LOCATION = "0193a1b2-c3d4-7e5f-8a6b-000000000003";
const STAFF = "0193a1b2-c3d4-7e5f-8a6b-000000000004";
const AUTH_USER = "0193a1b2-c3d4-7e5f-8a6b-000000000005";
const ORDER = "0193a1b2-c3d4-7e5f-8a6b-000000000006";
const OTHER_ORDER = "0193a1b2-c3d4-7e5f-8a6b-000000000007";

let keys = 0;
const nextKey = () => `vendor:key-${String(++keys).padStart(4, "0")}`;

async function vendorDeps(role: "owner" | "manager" | "staff" = "manager"): Promise<TestDeps> {
  const d = await testDeps();
  d.store.vendorStaff.push({
    authUserId: AUTH_USER,
    vendorId: VENDOR,
    staffId: STAFF,
    role,
    locationIds: [LOCATION],
  });
  d.store.vendorStatusCache.set(VENDOR, "approved");
  return d;
}

const ready = (overrides: Record<string, unknown> = {}) => ({
  action: "ready",
  staffId: STAFF,
  vendorId: VENDOR,
  locationId: LOCATION,
  phoneE164: PHONE,
  orderId: ORDER,
  orderRef: "D4821",
  storeName: "Main St",
  locale: "fr",
  idempotencyKey: nextKey(),
  ...overrides,
});
const pause = (overrides: Record<string, unknown> = {}) => {
  const { orderId: _drop, orderRef: _ref, ...rest } = ready({ action: "pause", ...overrides });
  return rest;
};

interface Created {
  linkId: string;
  url: string;
  expiresAt: string;
}
interface Used {
  action: string;
  actor: Record<string, unknown>;
  locationId: string;
  refType?: string;
  refId?: string;
}

function create(d: TestDeps, input: unknown, caller = "order-booking-service") {
  return createHandlers(d).createVendorActionLink(
    caller as "order-booking-service" | "vendor-service",
  )(input, meta()) as Promise<Created>;
}
const tokenOf = (created: Created) => created.url.slice(LINK_BASE_URL.length);
function use(d: TestDeps, token: string) {
  return createHandlers(d).useVendorActionLink({ token }, meta()) as Promise<Used>;
}
function issue(
  d: TestDeps,
  overrides: Record<string, unknown> = {},
  caller = "agent-orchestrator",
) {
  return createHandlers(d).issueActionCode(caller as "agent-orchestrator" | "notification-service")(
    {
      phoneE164: PHONE,
      staffId: STAFF,
      actions: ["accept", "decline"],
      refType: "order",
      refId: ORDER,
      idempotencyKey: nextKey(),
      ...overrides,
    },
    meta(),
  ) as Promise<{ buttonToken: string; expiresAt: string }>;
}
function tap(d: TestDeps, buttonToken: string, action = "accept", phoneE164 = PHONE) {
  return createHandlers(d).verifyActionCode({ phoneE164, action, buttonToken }, meta()) as Promise<{
    action: string;
    refType?: string;
    refId?: string;
  }>;
}
function signal(
  d: TestDeps,
  kind: "plain_decline" | "unknown_ref" | "accept",
  key = nextKey(),
  phone = PHONE,
) {
  return createHandlers(d).recordCommandSignal(
    { phoneE164: phone, kind, idempotencyKey: key },
    meta(),
  ) as Promise<{ ok: true }>;
}
function policy(d: TestDeps, phone = PHONE) {
  return createHandlers(d).getCommandPolicy({ phoneE164: phone }, meta()) as Promise<{
    stepUpUntil?: string;
    frozen: boolean;
  }>;
}
const stepUp = (d: TestDeps, phone = PHONE) =>
  d.store.blocks.push(
    block({
      subjectType: "staff_phone",
      subjectId: phone,
      kind: "step_up",
      setAt: new Date(NOW - MIN),
      until: new Date(NOW + 59 * MIN),
    }),
  );

describe("createVendorActionLink (D-081 A1, C10)", () => {
  it("makes a ready link bound to the staff member, phone, order and action, keeping only the token's hash", async () => {
    const d = await vendorDeps();
    const created = await create(d, ready());
    expect(created.url.startsWith(LINK_BASE_URL)).toBe(true);
    const token = tokenOf(created);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.expiresAt).toBe(new Date(NOW + READY_LINK_HOURS * HOUR).toISOString());
    const [row] = d.vendorActions.links;
    expect(row).toMatchObject({
      id: created.linkId,
      action: "ready",
      staffId: STAFF,
      vendorId: VENDOR,
      locationId: LOCATION,
      phoneE164: PHONE,
      orderId: ORDER,
      issuedBy: "order-booking-service",
      tokenHash: await sha256HexOf(token),
      orderRef: "D4821",
      storeName: "Main St",
      locale: "fr",
    });
    expect(JSON.stringify(d.vendorActions.links)).not.toContain(token);
  });

  it("makes a pause link bound to the location, 10 minutes, only for an owner or manager", async () => {
    const d = await vendorDeps("owner");
    const created = await create(d, pause(), "vendor-service");
    expect(created.expiresAt).toBe(new Date(NOW + PAUSE_LINK_MINUTES * MIN).toISOString());
    expect(PAUSE_LINK_MINUTES).toBe(10);
    expect(d.vendorActions.links[0]).toMatchObject({ action: "pause", orderId: undefined });
    const staffOnly = await vendorDeps("staff");
    await expect(create(staffOnly, pause(), "vendor-service")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("lets each caller ask only for its own action", async () => {
    const d = await vendorDeps();
    await expect(create(d, pause(), "order-booking-service")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(create(d, ready(), "vendor-service")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(d.vendorActions.links).toHaveLength(0);
  });

  it("refuses a staff member it does not know at that vendor and location", async () => {
    const d = await vendorDeps();
    await expect(create(d, ready({ staffId: uuidv7() }))).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(create(d, ready({ vendorId: uuidv7() }))).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(create(d, ready({ locationId: OTHER_LOCATION }))).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("is BLOCKED during a step-up hour on that number and while the staff phone is frozen", async () => {
    const d = await vendorDeps();
    stepUp(d);
    await expect(create(d, ready())).rejects.toMatchObject({ code: "BLOCKED" });
    const frozen = await vendorDeps();
    frozen.store.blocks.push(
      block({ subjectType: "staff_phone", subjectId: PHONE, kind: "staff_phone_frozen" }),
    );
    await expect(create(frozen, ready())).rejects.toMatchObject({ code: "BLOCKED" });
    // Another number's hour changes nothing here.
    const other = await vendorDeps();
    stepUp(other, OTHER_PHONE);
    await expect(create(other, ready())).resolves.toBeDefined();
  });

  it("a fresh link for the same phone, order and action voids the earlier one (§17 re-prompt)", async () => {
    const d = await vendorDeps();
    const first = await create(d, ready());
    const second = await create(d, ready());
    await expect(use(d, tokenOf(first))).rejects.toMatchObject({ code: "LINK_USED" });
    await expect(use(d, tokenOf(second))).resolves.toMatchObject({ action: "ready" });
  });

  it("a retry with the same key gets the same link with a new token; another binding under it is refused", async () => {
    const d = await vendorDeps();
    const input = ready();
    const first = await create(d, input);
    const again = await create(d, input);
    expect(again.linkId).toBe(first.linkId);
    expect(tokenOf(again)).not.toBe(tokenOf(first));
    await expect(use(d, tokenOf(first))).rejects.toMatchObject({ code: "LINK_INVALID" });
    await expect(create(d, { ...input, orderId: OTHER_ORDER })).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    // The display text is part of the request too (D-090).
    await expect(create(d, { ...input, storeName: "Queen St" })).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
  });

  it("at most 3 links per phone, action and target an hour: the 4th is RATE_LIMITED and the live link stays", async () => {
    expect(LINKS_PER_TARGET_PER_HOUR).toBe(3);
    const d = await vendorDeps("owner");
    let last: Created | undefined;
    let lastInput: Record<string, unknown> = {};
    for (let i = 0; i < 3; i++) {
      lastInput = ready();
      last = await create(d, lastInput);
      d.clock.advance(MIN);
    }
    if (last === undefined) throw new Error("no link");
    await expect(create(d, ready())).rejects.toMatchObject({ code: "RATE_LIMITED" });
    // A retry of the last create still answers with its link; nothing new is made.
    await expect(create(d, lastInput)).resolves.toMatchObject({ linkId: last.linkId });
    expect(d.vendorActions.links).toHaveLength(3);
    // Another order and another phone have their own count.
    await expect(create(d, ready({ orderId: OTHER_ORDER }))).resolves.toBeDefined();
    // Pausing the store: the target is the location.
    for (let i = 0; i < 3; i++) await create(d, pause(), "vendor-service");
    await expect(create(d, pause(), "vendor-service")).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    // An hour after the first, the count has room again.
    d.clock.advance(HOUR - 2 * MIN);
    const fresh = await create(d, ready());
    await expect(use(d, tokenOf(fresh))).resolves.toMatchObject({ action: "ready" });
  });

  it("at the cap the live link is not voided: it still works", async () => {
    const d = await vendorDeps();
    await create(d, ready());
    await create(d, ready());
    const live = await create(d, ready());
    await expect(create(d, ready())).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await expect(use(d, tokenOf(live))).resolves.toMatchObject({ action: "ready" });
  });

  it("answers UNAVAILABLE without a base URL, before writing anything", async () => {
    const d = await vendorDeps();
    d.linkBaseUrl = undefined;
    await expect(create(d, ready())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(d.vendorActions.links).toHaveLength(0);
  });
});

describe("resolveLink on a vendor action link", () => {
  it("shows the page without acting: the staff member as the subject, no code, no PIN", async () => {
    const d = await vendorDeps();
    const created = await create(d, ready());
    const view = await createHandlers(d).resolveLink({ token: tokenOf(created) }, meta());
    expect(view).toMatchObject({
      purpose: "vendor_action",
      linkId: created.linkId,
      userId: STAFF,
      refType: "order",
      refId: ORDER,
      otpRequired: false,
      pinState: "not_set",
      expiresAt: created.expiresAt,
    });
    expect(d.vendorActions.links[0]?.usedAt).toBeUndefined();
  });

  it("names the action, the order's short ref, the store and the vendor's language (D-090)", async () => {
    const d = await vendorDeps("owner");
    const readyLink = await create(d, ready());
    await expect(
      createHandlers(d).resolveLink({ token: tokenOf(readyLink) }, meta()),
    ).resolves.toMatchObject({
      locale: "fr",
      vendorAction: { action: "ready", orderRef: "D4821", storeName: "Main St" },
    });
    const pauseLink = await create(
      d,
      pause({ locale: "en", storeName: "Queen St" }),
      "vendor-service",
    );
    const view = (await createHandlers(d).resolveLink({ token: tokenOf(pauseLink) }, meta())) as {
      locale: string;
      vendorAction: Record<string, unknown>;
    };
    expect(view.locale).toBe("en");
    expect(view.vendorAction).toEqual({ action: "pause", storeName: "Queen St" });
  });

  it("is LINK_USED once used or voided, and LINK_EXPIRED after its life", async () => {
    const d = await vendorDeps();
    const created = await create(d, ready());
    await use(d, tokenOf(created));
    await expect(
      createHandlers(d).resolveLink({ token: tokenOf(created) }, meta()),
    ).rejects.toMatchObject({ code: "LINK_USED" });
    const late = await vendorDeps("owner");
    const pauseLink = await create(late, pause(), "vendor-service");
    late.clock.advance(PAUSE_LINK_MINUTES * MIN);
    await expect(
      createHandlers(late).resolveLink({ token: tokenOf(pauseLink) }, meta()),
    ).rejects.toMatchObject({ code: "LINK_EXPIRED" });
  });
});

describe("useVendorActionLink (the page's one POST)", () => {
  it("uses the link once and gives the gateway the staff member, vendor, location, order and via link", async () => {
    const d = await vendorDeps();
    const created = await create(d, ready());
    const used = await use(d, tokenOf(created));
    expect(used).toEqual({
      action: "ready",
      actor: {
        kind: "vendor",
        id: STAFF,
        vendorId: VENDOR,
        role: "manager",
        locationIds: [LOCATION],
        vendorStatus: "approved",
        via: "link",
      },
      locationId: LOCATION,
      refType: "order",
      refId: ORDER,
    });
    await expect(use(d, tokenOf(created))).rejects.toMatchObject({ code: "LINK_USED" });
  });

  it("a pause link names its location and no order", async () => {
    const d = await vendorDeps("owner");
    const used = await use(d, tokenOf(await create(d, pause(), "vendor-service")));
    expect(used).toMatchObject({ action: "pause", locationId: LOCATION });
    expect(used.refId).toBeUndefined();
  });

  it("is LINK_INVALID for an unknown token or another purpose's link, LINK_EXPIRED past its life", async () => {
    const d = await vendorDeps("owner");
    await expect(use(d, "A".repeat(43))).rejects.toMatchObject({ code: "LINK_INVALID" });
    await expect(use(d, "short")).rejects.toMatchObject({ code: "LINK_INVALID" });
    const { token } = await addLink(d.store, { purpose: "not_me" });
    await expect(use(d, token)).rejects.toMatchObject({ code: "LINK_INVALID" });
    const created = await create(d, pause(), "vendor-service");
    d.clock.advance(PAUSE_LINK_MINUTES * MIN + 1);
    await expect(use(d, tokenOf(created))).rejects.toMatchObject({ code: "LINK_EXPIRED" });
  });

  it("is BLOCKED during a step-up hour or with the staff phone frozen, and the link is not spent", async () => {
    const d = await vendorDeps();
    const created = await create(d, ready());
    stepUp(d);
    await expect(use(d, tokenOf(created))).rejects.toMatchObject({ code: "BLOCKED" });
    expect(d.vendorActions.links[0]?.usedAt).toBeUndefined();
    const frozen = await vendorDeps();
    const other = await create(frozen, ready());
    frozen.store.blocks.push(
      block({ subjectType: "staff_phone", subjectId: PHONE, kind: "staff_phone_frozen" }),
    );
    await expect(use(frozen, tokenOf(other))).rejects.toMatchObject({ code: "BLOCKED" });
  });

  it("is FORBIDDEN once the staff member is gone, moved off the location, or may no longer pause", async () => {
    const d = await vendorDeps("owner");
    const readyLink = await create(d, ready());
    const pauseLink = await create(d, pause(), "vendor-service");
    const row = d.store.vendorStaff[0];
    if (row === undefined) throw new Error("no staff row");
    row.role = "staff";
    await expect(use(d, tokenOf(pauseLink))).rejects.toMatchObject({ code: "FORBIDDEN" });
    row.locationIds = [OTHER_LOCATION];
    await expect(use(d, tokenOf(readyLink))).rejects.toMatchObject({ code: "FORBIDDEN" });
    d.store.vendorStaff.splice(0);
    await expect(use(d, tokenOf(readyLink))).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses a vendor that is not approved (the status cache) with VENDOR_NOT_APPROVED, and the link is not spent", async () => {
    for (const status of ["applied", "under_review", "paused", "rejected", "closed"] as const) {
      const d = await vendorDeps();
      const created = await create(d, ready());
      d.store.vendorStatusCache.set(VENDOR, status);
      await expect(use(d, tokenOf(created)), status).rejects.toMatchObject({
        code: "VENDOR_NOT_APPROVED",
      });
      expect(d.vendorActions.links[0]?.usedAt, status).toBeUndefined();
      d.store.vendorStatusCache.set(VENDOR, "approved");
      await expect(use(d, tokenOf(created)), status).resolves.toBeDefined();
    }
  });

  it("is UNAVAILABLE when the vendor's status is not known, never defaulted", async () => {
    const d = await vendorDeps();
    const created = await create(d, ready());
    d.store.vendorStatusCache.clear();
    await expect(use(d, tokenOf(created))).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(d.vendorActions.links[0]?.usedAt).toBeUndefined();
  });
});

describe("issueActionCode and verifyActionCode: action records and button tokens (§17, D-081 A2)", () => {
  it("keeps the record with only the token's hash; one tap answers any invited action, once", async () => {
    const d = await vendorDeps();
    const issued = await issue(d);
    expect(issued.buttonToken).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(issued).not.toHaveProperty("code");
    expect(issued.expiresAt).toBe(new Date(NOW + ACTION_RECORD_HOURS * HOUR).toISOString());
    expect(d.vendorActions.records[0]?.buttonTokenHash).toBe(await sha256HexOf(issued.buttonToken));
    expect(JSON.stringify(d.vendorActions.records)).not.toContain(issued.buttonToken);
    await expect(tap(d, issued.buttonToken, "decline")).resolves.toEqual({
      action: "decline",
      refType: "order",
      refId: ORDER,
    });
    await expect(tap(d, issued.buttonToken, "accept")).rejects.toMatchObject({
      code: "CODE_INCORRECT",
    });
  });

  it("one answer for an unknown token, another phone, an action not invited, or an expired record", async () => {
    const d = await vendorDeps();
    const issued = await issue(d);
    await expect(tap(d, "Z".repeat(22))).rejects.toMatchObject({ code: "CODE_INCORRECT" });
    await expect(tap(d, issued.buttonToken, "accept", OTHER_PHONE)).rejects.toMatchObject({
      code: "CODE_INCORRECT",
    });
    await expect(tap(d, issued.buttonToken, "ready")).rejects.toMatchObject({
      code: "CODE_INCORRECT",
    });
    d.clock.advance(ACTION_RECORD_HOURS * HOUR);
    await expect(tap(d, issued.buttonToken)).rejects.toMatchObject({ code: "CODE_INCORRECT" });
  });

  it("a tap during a step-up hour is BLOCKED; a token issued during it works once the hour ends", async () => {
    const d = await vendorDeps();
    stepUp(d);
    const issued = await issue(d);
    await expect(tap(d, issued.buttonToken)).rejects.toMatchObject({ code: "BLOCKED" });
    d.clock.advance(59 * MIN);
    await expect(tap(d, issued.buttonToken)).resolves.toMatchObject({ action: "accept" });
  });

  it("issuing to a frozen staff phone is BLOCKED", async () => {
    const d = await vendorDeps();
    d.store.blocks.push(
      block({ subjectType: "staff_phone", subjectId: PHONE, kind: "staff_phone_frozen" }),
    );
    await expect(issue(d)).rejects.toMatchObject({ code: "BLOCKED" });
  });

  it("a retry with the same key re-keys the same record; another binding under the key is refused", async () => {
    const d = await vendorDeps();
    const key = nextKey();
    const first = await issue(d, { idempotencyKey: key });
    const again = await issue(d, { idempotencyKey: key });
    expect(d.vendorActions.records).toHaveLength(1);
    await expect(tap(d, first.buttonToken)).rejects.toMatchObject({ code: "CODE_INCORRECT" });
    await expect(issue(d, { idempotencyKey: key, refId: OTHER_ORDER })).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    await expect(issue(d, { idempotencyKey: key, actions: ["ready"] })).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    await expect(tap(d, again.buttonToken)).resolves.toMatchObject({ action: "accept" });
  });

  it("the record carries the staff member it was sent to; without one it is refused", async () => {
    const d = await vendorDeps();
    await issue(d);
    expect(d.vendorActions.records[0]).toMatchObject({ staffId: STAFF });
    await expect(issue(d, { staffId: undefined })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    // A retry naming another staff member under the same key is another binding.
    const input = { idempotencyKey: nextKey() };
    await issue(d, input);
    await expect(issue(d, { ...input, staffId: uuidv7() })).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
  });

  it("no code path is left: a code in the input is refused", async () => {
    const d = await vendorDeps();
    await expect(
      createHandlers(d).verifyActionCode(
        { phoneE164: PHONE, action: "ready", code: "4F9" },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
});

describe("the step-up hour (§14, §17, §18; D-074 item 4, D-081 C11, D-082 3.9)", () => {
  it("three plain declines within 30 minutes start it: one hour, the block_set alert, and earlier links and buttons voided", async () => {
    const d = await vendorDeps();
    expect(DECLINES_TO_STEP_UP).toBe(3);
    expect(STEP_UP_MINUTES).toBe(60);
    const link = await create(d, ready());
    const button = await issue(d);
    await signal(d, "plain_decline");
    d.clock.advance(10 * MIN);
    await signal(d, "plain_decline");
    expect(await policy(d)).toEqual({ frozen: false });
    d.clock.advance(10 * MIN);
    await signal(d, "plain_decline");
    const until = new Date(NOW + 20 * MIN + HOUR).toISOString();
    expect(await policy(d)).toEqual({ stepUpUntil: until, frozen: false });
    const blocks = d.store.blocks.filter((b) => b.kind === "step_up");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ subjectType: "staff_phone", subjectId: PHONE });
    expect(d.vendorActions.outbox.map((e) => [e.type, e.data])).toEqual([
      [
        "security.block_set",
        { subjectType: "staff_phone", subjectId: PHONE, kind: "step_up", until },
      ],
    ]);
    // Voided: they work neither during the hour nor after it (D-081 C11, D-082 3.9).
    d.clock.advance(HOUR);
    expect(await policy(d)).toEqual({ frozen: false });
    await expect(use(d, tokenOf(link))).rejects.toMatchObject({ code: "LINK_USED" });
    await expect(tap(d, button.buttonToken)).rejects.toMatchObject({ code: "CODE_INCORRECT" });
    // New ones work after the hour.
    await expect(use(d, tokenOf(await create(d, ready())))).resolves.toBeDefined();
  });

  it("declines spread over more than 30 minutes start nothing", async () => {
    const d = await vendorDeps();
    await signal(d, "plain_decline");
    d.clock.advance(20 * MIN);
    await signal(d, "plain_decline");
    d.clock.advance(11 * MIN);
    await signal(d, "plain_decline");
    expect(await policy(d)).toEqual({ frozen: false });
  });

  it("five commands for refs that are not pending within an hour start it; four do not", async () => {
    const d = await vendorDeps();
    expect(UNKNOWN_REFS_TO_STEP_UP).toBe(5);
    for (let i = 0; i < 4; i++) {
      await signal(d, "unknown_ref");
      d.clock.advance(14 * MIN);
    }
    expect(await policy(d)).toEqual({ frozen: false });
    await signal(d, "unknown_ref");
    expect((await policy(d)).stepUpUntil).toBeDefined();
  });

  it("a retried signal (same key) counts once; another number's signals never count", async () => {
    const d = await vendorDeps();
    const key = nextKey();
    await signal(d, "plain_decline", key);
    await signal(d, "plain_decline", key);
    await signal(d, "plain_decline", nextKey(), OTHER_PHONE);
    await signal(d, "plain_decline");
    expect(await policy(d)).toEqual({ frozen: false });
    expect(d.vendorActions.signals.filter((s) => s.phoneE164 === PHONE)).toHaveLength(2);
  });

  it("during the hour, every vendor action from that number is refused, and no second hour starts", async () => {
    const d = await vendorDeps();
    for (let i = 0; i < 3; i++) await signal(d, "plain_decline");
    await expect(create(d, ready())).rejects.toMatchObject({ code: "BLOCKED" });
    const button = await issue(d);
    await expect(tap(d, button.buttonToken)).rejects.toMatchObject({ code: "BLOCKED" });
    d.clock.advance(MIN);
    for (let i = 0; i < 3; i++) await signal(d, "plain_decline");
    expect(d.store.blocks.filter((b) => b.kind === "step_up")).toHaveLength(1);
    expect(d.vendorActions.outbox).toHaveLength(1);
  });

  it("signals from before an hour never start the next one once staff end it early", async () => {
    const d = await vendorDeps();
    for (let i = 0; i < 3; i++) await signal(d, "plain_decline");
    const hour = d.store.blocks.find((b) => b.kind === "step_up");
    if (hour === undefined) throw new Error("no step-up");
    d.clock.advance(5 * MIN);
    hour.liftedAt = new Date(d.clock.now());
    await signal(d, "plain_decline");
    expect(await policy(d)).toEqual({ frozen: false });
  });

  it("a signal sent during an hour is not stored, so it never counts toward the next one", async () => {
    const d = await vendorDeps();
    for (let i = 0; i < UNKNOWN_REFS_TO_STEP_UP; i++) await signal(d, "unknown_ref");
    expect(d.vendorActions.signals).toHaveLength(UNKNOWN_REFS_TO_STEP_UP);
    d.clock.advance(50 * MIN);
    for (let i = 0; i < UNKNOWN_REFS_TO_STEP_UP - 1; i++) await signal(d, "unknown_ref");
    expect(d.vendorActions.signals).toHaveLength(UNKNOWN_REFS_TO_STEP_UP);
    d.clock.advance(11 * MIN);
    await signal(d, "unknown_ref");
    expect(d.store.blocks.filter((b) => b.kind === "step_up")).toHaveLength(1);
    expect(await policy(d)).toEqual({ frozen: false });
  });

  it("counting for the next hour starts at the previous hour's end, not its start", async () => {
    const d = await vendorDeps();
    for (let i = 0; i < DECLINES_TO_STEP_UP; i++) await signal(d, "plain_decline");
    const hour = d.store.blocks.find((b) => b.kind === "step_up");
    if (hour?.until === undefined) throw new Error("no step-up");
    // Rows stored during the hour (as by a call that raced its start) never count after it.
    for (const minutes of [40, 50, 55]) {
      d.vendorActions.signals.push({
        phoneE164: PHONE,
        kind: "unknown_ref",
        key: nextKey(),
        at: new Date(NOW + minutes * MIN),
      });
    }
    d.clock.advance(hour.until.getTime() + MIN - d.clock.now());
    for (let i = 0; i < UNKNOWN_REFS_TO_STEP_UP - 3; i++) await signal(d, "unknown_ref");
    expect(d.store.blocks.filter((b) => b.kind === "step_up")).toHaveLength(1);
    // Ended early by staff: counting starts at the lift.
    const e = await vendorDeps();
    for (let i = 0; i < DECLINES_TO_STEP_UP; i++) await signal(e, "plain_decline");
    const early = e.store.blocks.find((b) => b.kind === "step_up");
    if (early === undefined) throw new Error("no step-up");
    e.vendorActions.signals.push({
      phoneE164: PHONE,
      kind: "plain_decline",
      key: nextKey(),
      at: new Date(NOW + 4 * MIN),
    });
    e.clock.advance(5 * MIN);
    early.liftedAt = new Date(e.clock.now());
    e.clock.advance(MIN);
    await signal(e, "plain_decline");
    await signal(e, "plain_decline");
    expect(e.store.blocks.filter((b) => b.kind === "step_up")).toHaveLength(1);
    await signal(e, "plain_decline");
    expect(e.store.blocks.filter((b) => b.kind === "step_up")).toHaveLength(2);
  });

  it("three declines in a row start it; an accept between them resets the run (D-090)", async () => {
    const d = await vendorDeps();
    await signal(d, "plain_decline");
    d.clock.advance(1000);
    await signal(d, "plain_decline");
    d.clock.advance(1000);
    await signal(d, "accept");
    d.clock.advance(1000);
    await signal(d, "plain_decline");
    expect(await policy(d)).toEqual({ frozen: false });
    d.clock.advance(1000);
    await signal(d, "plain_decline");
    expect(await policy(d)).toEqual({ frozen: false });
    d.clock.advance(1000);
    await signal(d, "plain_decline");
    expect(await policy(d)).toMatchObject({ stepUpUntil: expect.any(String) as unknown });
  });

  it("accepts never start an hour, never reset the unknown-ref count, and are not stored during one", async () => {
    const d = await vendorDeps();
    for (let i = 0; i < 6; i++) await signal(d, "accept");
    expect(await policy(d)).toEqual({ frozen: false });
    for (let i = 0; i < UNKNOWN_REFS_TO_STEP_UP - 1; i++) await signal(d, "unknown_ref");
    d.clock.advance(1000);
    await signal(d, "accept");
    d.clock.advance(1000);
    await signal(d, "unknown_ref");
    expect(d.store.blocks.filter((b) => b.kind === "step_up")).toHaveLength(1);
    const stored = d.vendorActions.signals.length;
    await signal(d, "accept");
    expect(d.vendorActions.signals).toHaveLength(stored);
  });

  it("getCommandPolicy reports a frozen staff phone", async () => {
    const d = await vendorDeps();
    d.store.blocks.push(
      block({ subjectType: "staff_phone", subjectId: PHONE, kind: "staff_phone_frozen" }),
    );
    expect(await policy(d)).toEqual({ frozen: true });
  });
});

describe("removeOldCommandSignals (the retention function for command_signals)", () => {
  it("keeps the longest window and removes what is older, in batches", async () => {
    expect(SIGNAL_RETENTION_MINUTES).toBe(
      Math.max(DECLINE_WINDOW_MINUTES, UNKNOWN_REF_WINDOW_MINUTES),
    );
    const d = await vendorDeps();
    const old = new Date(NOW - SIGNAL_RETENTION_MINUTES * MIN - 1);
    for (let i = 0; i < 1500; i++) {
      d.vendorActions.signals.push({
        phoneE164: PHONE,
        kind: "unknown_ref",
        key: `old:${i}`,
        at: old,
      });
    }
    await signal(d, "plain_decline");
    d.vendorActions.signals.push({
      phoneE164: PHONE,
      kind: "unknown_ref",
      key: nextKey(),
      at: new Date(NOW - SIGNAL_RETENTION_MINUTES * MIN + MIN),
    });
    await expect(removeOldCommandSignals(d)).resolves.toBe(1500);
    expect(d.vendorActions.signals).toHaveLength(2);
    await expect(removeOldCommandSignals(d)).resolves.toBe(0);
  });
});
