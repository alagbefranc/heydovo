import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import { GENERIC_MESSAGE } from "../src/refuse";
import { addLink, claimsFor, meta, sha256HexOf, signEs256, testDeps } from "./helpers";

describe("every method's frame", () => {
  it("needs RpcMeta with a correlation id", async () => {
    const deps = await testDeps();
    const handlers = createHandlers(deps);
    const { token } = await addLink(deps.store);
    for (const bad of [
      undefined,
      {},
      { correlationId: "nope" },
      { correlationId: meta().correlationId, x: 1 },
    ]) {
      await expect(handlers.resolveLink({ token }, bad)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    }
    expect(deps.store.lookups).toEqual([]);
  });

  it("answers with the contract code and the one generic message", async () => {
    const deps = await testDeps();
    const handlers = createHandlers(deps);
    const attempt = handlers.verifyStaffSession({ jwt: "a.b.c" }, meta());
    await expect(attempt).rejects.toMatchObject({
      code: "SESSION_INVALID",
      status: 401,
      message: GENERIC_MESSAGE,
    });
  });

  it("logs an output that breaks its contract at error, as a bug, and answers INTERNAL_ERROR", async () => {
    const deps = await testDeps();
    const handlers = createHandlers(deps);
    // A user id that is not a UUID v7 cannot leave in resolveLink's output.
    const { token } = await addLink(deps.store, { userId: crypto.randomUUID() });
    await expect(handlers.resolveLink({ token }, meta())).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
      status: 500,
      message: GENERIC_MESSAGE,
    });
    const lines = deps.logs.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toContainEqual(
      expect.objectContaining({
        level: "error",
        code: "INTERNAL_ERROR",
        reason: "output fails the contract",
        method: "resolveLink",
      }),
    );
    expect(lines.some((line) => line["level"] === "info")).toBe(false);
  });

  it("logs a staff record that breaks the contract at error, and answers FORBIDDEN", async () => {
    const deps = await testDeps();
    const handlers = createHandlers(deps);
    const staffUser = crypto.randomUUID();
    deps.store.staff.push({ authUserId: staffUser, role: "ops", email: "no-at-sign-here" });
    const jwt = await signEs256(deps.key, claimsFor(staffUser));
    const attempt = handlers.verifyStaffSession({ jwt }, meta());
    await expect(attempt).rejects.toMatchObject({ code: "FORBIDDEN" });
    await attempt.catch((error: unknown) => {
      expect(error).not.toHaveProperty("internalReason");
    });
    const logged = deps.logs.join("\n");
    expect(logged).toContain('"level":"error"');
    expect(logged).toContain("staff record email fails the contract");
    expect(logged).not.toContain("no-at-sign-here");
  });

  it("turns an unexpected failure (the database) into UNAVAILABLE and leaks nothing", async () => {
    const deps = await testDeps();
    const handlers = createHandlers(deps);
    const { token } = await addLink(deps.store);
    deps.store.failNext = true;
    const attempt = handlers.resolveLink({ token }, meta());
    await expect(attempt).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
    await attempt.catch((error: unknown) => {
      expect(JSON.stringify(error)).not.toContain("connection refused");
      expect(String(error)).not.toContain("connection refused");
    });
    const logged = deps.logs.join("\n");
    expect(logged).toContain('"errorName":"Error"');
    expect(logged).not.toContain("connection refused");
  });

  it("never logs a link token, its hash, a session or an email", async () => {
    const deps = await testDeps();
    const handlers = createHandlers(deps);
    const { token } = await addLink(deps.store);
    const staffUser = crypto.randomUUID();
    deps.store.staff.push({
      authUserId: staffUser,
      role: "owner",
      email: "owner.person@heydovo.test",
    });
    const jwt = await signEs256(deps.key, claimsFor(staffUser));
    const applicantJwt = await signEs256(
      deps.key,
      claimsFor(crypto.randomUUID(), { email: "applicant.person@example.com" }),
    );

    await handlers.resolveLink({ token }, meta());
    await handlers.resolveLink({ token: `${token.slice(1)}A` }, meta()).catch(() => undefined);
    await handlers.verifyStaffSession({ jwt }, meta());
    await handlers.verifyVendorSession({ jwt }, meta()).catch(() => undefined);
    await handlers.verifyApplicantSession({ jwt: applicantJwt }, meta());
    deps.store.failNext = true;
    await handlers.resolveLink({ token }, meta()).catch(() => undefined);

    const logged = deps.logs.join("\n");
    expect(deps.logs.length).toBeGreaterThan(0);
    for (const secret of [
      token,
      await sha256HexOf(token),
      jwt,
      applicantJwt,
      jwt.split(".")[2] ?? "",
      "owner.person@heydovo.test",
      "applicant.person@example.com",
    ]) {
      expect(logged).not.toContain(secret);
    }
    expect(logged).toContain('"code":"FORBIDDEN"');
    expect(logged).toContain('"code":"LINK_INVALID"');
  });

  it("routes each method to its own logic", async () => {
    const deps = await testDeps();
    const handlers = createHandlers(deps);
    const applicantJwt = await signEs256(deps.key, claimsFor(crypto.randomUUID()));
    await expect(
      handlers.verifyApplicantSession({ jwt: applicantJwt }, meta()),
    ).resolves.toHaveProperty("email");
    await expect(
      handlers.listBlocks(
        { staffJwt: applicantJwt, subject: { type: "user", userId: crypto.randomUUID() } },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
});
