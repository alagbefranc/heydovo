import { SETTINGS_DEFAULTS } from "@heydovo/contracts";
import type { Address, Envelope, EventDef, StaffActor, VendorActor } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import { env } from "cloudflare:workers";

import { r2Docs } from "../src/adapters";
import type { Deps } from "../src/deps";
import { createHandlers } from "../src/handlers";
import { AppError } from "../src/lib/errors";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import type { PortalDeps } from "../src/portal";
import { phoneRegistry } from "../src/system";
import { createMemoryStore } from "./memory-store";

const realDocs = r2Docs(env.DOCS_BUCKET, {
  eraseCopies: () => Promise.reject(new Error("r2-backup is not running in tests")),
});

export const meta = () => ({ correlationId: uuidv7() });
export const key = (label = "k") => `${label}-${uuidv7()}`;

/** The value, or a failed test: for an element a test has just put there. */
export function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value");
  return value;
}

export const START = Date.parse("2026-12-03T12:00:00.000Z");
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export const ADDRESS: Address = {
  line1: "100 Main St",
  city: "Winnipeg",
  province: "MB",
  postalCode: "R3C 1A1",
  country: "CA",
  point: { lat: 49.8951, lng: -97.1384 },
};

export const OPS: StaffActor = {
  kind: "staff",
  id: "00000000-0000-4000-8000-0000000000a1",
  role: "ops",
  via: "admin_portal",
};

/** Everything the handlers need, in memory, with fakes that record what they were asked. */
export function setup() {
  let clock = START;
  const now = () => clock;
  const memory = createMemoryStore();
  const lines: string[] = [];
  const control = {
    otpCode: "123456",
    otpFails: false,
    membershipFails: false,
    r2Fails: false,
    /** Runs once the originals are deleted. */
    onDelete: (): void => undefined,
    signerMissing: false,
  };
  const calls = {
    signed: [] as { key: string; contentType: string; sizeBytes: number; ttlSeconds: number }[],
    otpStarted: [] as string[],
    membership: [] as { authUserId: string; vendorIds: string[]; vendorRole: string }[],
    deleted: [] as string[],
    erased: [] as { keys: string[]; idempotencyKey: string }[],
  };
  let challenges = 0;
  const deps: Deps = {
    store: memory.store,
    now,
    logger: (correlationId) =>
      createLogger({ service: "vendor-service", correlationId, sink: (line) => lines.push(line) }),
    settings: () => Promise.resolve(SETTINGS_DEFAULTS),
    signer: {
      sign(input) {
        if (control.signerMissing) return Promise.reject(new Error("no signer"));
        calls.signed.push(input);
        return Promise.resolve(`https://docs.example.test/${input.key}?sig=fake`);
      },
    },
    otp: {
      start(phone) {
        if (control.otpFails) return Promise.reject(new Error("down"));
        calls.otpStarted.push(phone);
        challenges += 1;
        return Promise.resolve({
          challengeId: `00000000-0000-4000-8000-${String(challenges).padStart(12, "0")}`,
          expiresAt: new Date(clock + 5 * 60_000).toISOString(),
        });
      },
      verify(_challengeId, code) {
        if (code !== control.otpCode) {
          return Promise.reject(
            new AppError("OTP_INCORRECT", 400, "The request could not be completed"),
          );
        }
        return Promise.resolve();
      },
    },
    membership: {
      write(authUserId, m) {
        if (control.membershipFails) return Promise.reject(new Error("down"));
        calls.membership.push({ authUserId, ...m });
        return Promise.resolve();
      },
    },
    // The Supabase Auth read is tested only for real (test/integration, D-126).
    directory: undefined,
    // The files go to Miniflare's real local R2 (`DOCS_BUCKET`, D-194); r2-backup is recorded.
    docs: {
      put(key, bytes, file) {
        if (control.r2Fails) return Promise.reject(new Error("down"));
        return realDocs.put(key, bytes, file);
      },
      get: (key) => realDocs.get(key),
      async deleteOriginals(keys) {
        if (control.r2Fails) throw new Error("down");
        calls.deleted.push(...keys);
        await realDocs.deleteOriginals(keys);
        control.onDelete();
      },
      eraseCopies(keys, idempotencyKey) {
        calls.erased.push({ keys, idempotencyKey });
        return Promise.resolve();
      },
    },
  };
  const portalDeps: PortalDeps = { ...deps, phones: phoneRegistry(deps) };
  const h = createHandlers(portalDeps);
  return {
    h,
    deps: portalDeps,
    memory,
    lines,
    control,
    calls,
    advance: (ms: number) => {
      clock += ms;
    },
    now,
    events: (type: string) => memory.state.events.filter((e) => e.type === type),
    deliver: async <Type extends string, Data extends z.ZodType>(
      def: EventDef<Type, Data>,
      data: z.input<Data>,
    ): Promise<{ envelope: Envelope; outcome: unknown }> => {
      const envelope = buildEnvelope(
        def,
        { data, actor: { kind: "system" }, correlationId: uuidv7(), idempotencyKey: key("evt") },
        now,
      );
      return { envelope, outcome: await h.handleEvent(JSON.parse(JSON.stringify(envelope))) };
    },
  };
}

export type T = ReturnType<typeof setup>;

/** An application by a new person; returns its ids and the owner's auth id. */
export async function applyAs(
  t: T,
  options: { kind?: "product" | "service"; categories?: string[]; authUserId?: string } = {},
) {
  const authUserId = options.authUserId ?? crypto.randomUUID();
  const out = (await t.h.apply(
    {
      authUserId,
      kind: options.kind ?? "product",
      legalName: "Ama Foods Inc.",
      displayName: "Ama Foods",
      categories: options.categories ?? ["groceries_african"],
      location: { address: ADDRESS, timezone: "America/Winnipeg" },
      idempotencyKey: key("apply"),
    },
    meta(),
  )) as { vendorId: string; ownerStaffId: string };
  return { ...out, authUserId };
}

/** The verified actor of one staff member, as api-gateway builds it. */
export function actorOf(t: T, staffId: string, via: VendorActor["via"] = "portal"): VendorActor {
  const staff = must(t.memory.state.staff.get(staffId));
  const vendor = must(t.memory.state.vendors.get(staff.vendorId));
  return {
    kind: "vendor",
    id: staff.id,
    vendorId: staff.vendorId,
    role: staff.role,
    locationIds: staff.locationIds,
    vendorStatus: vendor.status,
    via,
  };
}

/** Verifies a staff member's phone through the portal methods. */
export async function verifyPhone(t: T, staffId: string, phoneE164: string) {
  const actor = actorOf(t, staffId);
  await t.h.startStaffPhoneVerification({ actor, phoneE164, idempotencyKey: key() }, meta());
  return t.h.confirmStaffPhone({ actor, phoneE164, code: t.control.otpCode }, meta());
}

/** Adds a staff member directly (no contract method adds staff yet). */
export function addStaff(
  t: T,
  vendorId: string,
  role: "owner" | "manager" | "staff",
  locationIds: string[] = [],
  authUserId: string = crypto.randomUUID(),
) {
  const id = uuidv7(t.now());
  t.memory.state.staff.set(id, {
    id,
    vendorId,
    authUserId,
    role,
    locationIds,
    createdAt: new Date(t.now()),
  });
  return id;
}

/** An approved document of that kind, added directly. */
export function addDocument(
  t: T,
  vendorId: string,
  kind: "insurance_liability" | "licence_plumbing" | "id",
  expiresAt?: string,
  status: "approved" | "pending" = "approved",
) {
  const id = uuidv7(t.now());
  t.memory.state.documents.set(id, {
    id,
    vendorId,
    kind,
    r2Key: `vendors/${vendorId}/documents/${id}`,
    contentType: "application/pdf",
    sizeBytes: 1000,
    expiresAt,
    status,
    createdAt: new Date(t.now()),
  });
  return id;
}

export const locationOf = (t: T, vendorId: string) =>
  must([...t.memory.state.locations.values()].find((l) => l.vendorId === vendorId));

/** Applied, owner phone verified and approved by staff. */
export async function approvedVendor(
  t: T,
  options: { kind?: "product" | "service"; categories?: string[] } = {},
) {
  const applied = await applyAs(t, options);
  await verifyPhone(
    t,
    applied.ownerStaffId,
    `+1204555${String(Math.floor(Math.random() * 9000) + 1000)}`,
  );
  if (options.kind === "service") {
    addDocument(t, applied.vendorId, "insurance_liability", "2027-12-31");
    if (options.categories?.includes("plumbing") === true) {
      addDocument(t, applied.vendorId, "licence_plumbing", "2027-12-31");
    }
  }
  await t.h.setStatus(
    {
      vendorId: applied.vendorId,
      status: "approved",
      reason: "checked",
      actor: OPS,
      idempotencyKey: key(),
    },
    meta(),
  );
  return { ...applied, locationId: locationOf(t, applied.vendorId).id };
}
