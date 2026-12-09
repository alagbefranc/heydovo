import { describe, expect, it } from "vitest";

import { errorOf, makeWorld, routeOf, VENDOR_A, VENDOR_B } from "./helpers";
import type { World } from "./helpers";
import type { Route } from "../src/routes";

/**
 * Vendor document uploads (D-194): the file travels base64 in the JSON body to vendor-service,
 * which writes it to R2 through its own binding. The gateway's part is the contract's: the owner's
 * session (or an applicant's, at AAL2, for their own application), the strict limit, a body cap
 * that fits a 10 MB file, and the whole input checked against the contract (type by magic bytes,
 * size) before anything reaches the service. The store always comes from the session.
 */

const upload = routeOf("vendor-service.uploadDocument");
const applicantUpload = routeOf("vendor-service.uploadApplicationDocument");
const readBack = routeOf("vendor-service.getDocumentFile");

const reached = (world: World, route: Route) =>
  world.serviceCalls().filter((call) => call.method === route.name);

/** `size` bytes starting with the given magic bytes, base64. */
function fileOf(magic: number[], size: number): string {
  const bytes = new Uint8Array(size);
  bytes.set(magic);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d];
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const body = (over: Record<string, unknown> = {}) => ({
  kind: "insurance_liability",
  contentType: "application/pdf",
  contentBase64: fileOf(PDF_MAGIC, 64),
  idempotencyKey: "upload-key-0001",
  ...over,
});

describe("uploadDocument through the gateway (D-194)", () => {
  it("a 10 MB PDF from the owner reaches vendor-service with the session's actor", async () => {
    const world = await makeWorld();
    const response = await world.send(upload, {
      vendorId: VENDOR_A,
      body: body({ contentBase64: fileOf(PDF_MAGIC, 10_000_000) }),
    });
    expect(response.status).toBe(200);
    const [call] = reached(world, upload);
    expect(call?.input).toMatchObject({
      actor: { kind: "vendor", vendorId: VENDOR_A, role: "owner", via: "portal" },
      contentType: "application/pdf",
    });
  });

  it.each([
    ["a type not on the list", body({ contentType: "image/gif" })],
    [
      "a forged magic byte (PNG bytes sent as a PDF)",
      body({ contentBase64: fileOf(PNG_MAGIC, 64) }),
    ],
    ["text that is not base64", body({ contentBase64: "%PDF-1.7 plain text" })],
    ["one byte over 10 MB", body({ contentBase64: fileOf(PDF_MAGIC, 10_000_001) })],
  ])("%s: 400, nothing reaches vendor-service", async (_label, sent) => {
    const world = await makeWorld();
    const response = await world.send(upload, { vendorId: VENDOR_A, body: sent });
    expect(response.status).toBe(400);
    expect((await errorOf(response)).code).toBe("VALIDATION_FAILED");
    expect(reached(world, upload)).toHaveLength(0);
  });

  it("a body past the route's cap is refused before it is read in full", async () => {
    const world = await makeWorld();
    const response = await world.send(upload, {
      vendorId: VENDOR_A,
      body: body({ contentBase64: fileOf(PDF_MAGIC, 12_000_000) }),
    });
    expect(response.status).toBe(400);
    expect(reached(world, upload)).toHaveLength(0);
  });

  it("another vendor's store: a vendorId or actor in the body is refused, and the store is the session's", async () => {
    const world = await makeWorld();
    for (const forged of [
      { vendorId: VENDOR_B },
      { actor: { kind: "vendor", vendorId: VENDOR_B, role: "owner" } },
    ]) {
      const response = await world.send(upload, { vendorId: VENDOR_A, body: body(forged) });
      expect(response.status).toBe(400);
    }
    expect(reached(world, upload)).toHaveLength(0);
  });

  it("no session: SESSION_INVALID; a manager or staff session: refused; nothing reaches the service", async () => {
    const world = await makeWorld();
    const anonymous = await world.post(upload, body(), {});
    expect(anonymous.status).toBe(401);
    expect((await errorOf(anonymous)).code).toBe("SESSION_INVALID");
    for (const role of ["manager", "staff"] as const) {
      const response = await world.send(upload, { vendorId: VENDOR_A, role, body: body() });
      expect(response.status, role).toBe(403);
    }
    expect(reached(world, upload)).toHaveLength(0);
  });

  it("is on the strict limit, per subject", async () => {
    const world = await makeWorld();
    world.limiters.strict.fail = true;
    const response = await world.send(upload, { vendorId: VENDOR_A, body: body() });
    expect(response.status).toBe(503);
    expect(reached(world, upload)).toHaveLength(0);
  });
});

describe("uploadApplicationDocument through the gateway (D-023, D-194)", () => {
  it("the applicant's own auth id comes from the session; a forged one is refused", async () => {
    const world = await makeWorld();
    const jwt = world.applicantJwt({ authUserId: VENDOR_A, email: "owner@shop.test" });
    const ok = await world.post(applicantUpload, body(), { authorization: `Bearer ${jwt}` });
    expect(ok.status).toBe(200);
    expect(reached(world, applicantUpload)[0]?.input).toMatchObject({ authUserId: VENDOR_A });
    const forged = await world.post(applicantUpload, body({ authUserId: VENDOR_B }), {
      authorization: `Bearer ${jwt}`,
    });
    expect(forged.status).toBe(400);
    expect(reached(world, applicantUpload)).toHaveLength(1);
  });

  // AAL2 is auth-security's to check (verifyApplicantSession, step 6); the gateway passes it on.
  it("passes on auth-security's refusal of a session without 2FA (not AAL2), and of no session", async () => {
    const world = await makeWorld();
    const jwt = world.applicantJwt();
    world.applicants.set(jwt, "TWO_FACTOR_REQUIRED");
    const response = await world.post(applicantUpload, body(), { authorization: `Bearer ${jwt}` });
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("TWO_FACTOR_REQUIRED");
    const anonymous = await world.post(applicantUpload, body(), {});
    expect(anonymous.status).toBe(401);
    expect(reached(world, applicantUpload)).toHaveLength(0);
  });

  it("a forged magic byte is refused before vendor-service is called", async () => {
    const world = await makeWorld();
    const jwt = world.applicantJwt();
    const response = await world.post(
      applicantUpload,
      body({ contentType: "image/png", contentBase64: fileOf(PDF_MAGIC, 64) }),
      { authorization: `Bearer ${jwt}` },
    );
    expect(response.status).toBe(400);
    expect(reached(world, applicantUpload)).toHaveLength(0);
  });
});

describe("getDocumentFile through the gateway (D-194)", () => {
  it("reads the session's own store only: a vendorId or actor in the body is refused", async () => {
    const world = await makeWorld();
    const documentId = "01900000-0000-7000-8000-000000000060";
    const refused = await world.send(readBack, {
      vendorId: VENDOR_A,
      body: { documentId, vendorId: VENDOR_B },
    });
    expect(refused.status).toBe(400);
    const ok = await world.send(readBack, { vendorId: VENDOR_A, body: { documentId } });
    expect(ok.status).toBe(200);
    expect(reached(world, readBack)[0]?.input).toMatchObject({
      documentId,
      actor: { kind: "vendor", vendorId: VENDOR_A, role: "owner" },
    });
  });
});
