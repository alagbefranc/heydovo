import { userServiceMethods } from "@heydovo/contracts";
import { createRpcClient, RpcError } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { meta, pendingUser, setup } from "./helpers";

/**
 * The real handlers behind the packages/sdk client each caller uses (auth-security's
 * src/user-service.ts and notification-service's address read), every message and answer parsed
 * against packages/contracts on both sides: what replaces auth-security's user-service fake.
 * shortcut: in-process, not over a service binding; auth-security's Worker binds no user-service
 * yet (adding USER_SERVICE to its wrangler.jsonc is its own change, owner's OK first).
 */
function clients() {
  const t = setup();
  const stub = t.h as unknown as RpcStub;
  const authSecurity = createRpcClient(userServiceMethods, stub, {
    caller: "auth-security-service",
    methods: [
      "getById",
      "getByPhone",
      "saveEmailAddress",
      "confirmEmailAddress",
      "removeEmailAddress",
    ],
  });
  const notification = createRpcClient(userServiceMethods, stub, {
    caller: "notification-service",
    methods: ["getSecurityEmail"],
  });
  return { t, authSecurity, notification };
}

describe("auth-security and notification-service through the sdk client", () => {
  it("the profile auth-security reads, and the security email's whole life (D-096, D-099, D-100)", async () => {
    const { t, authSecurity, notification } = clients();
    const userId = await pendingUser(t);
    const call = meta();
    await expect(authSecurity.getById({ userId }, call)).resolves.toMatchObject({
      phoneE164: "+12045550142",
      language: "en",
    });
    const first = uuidv7();
    // The keys auth-security sends (src/user-service.ts).
    await authSecurity.saveEmailAddress(
      { userId, pendingId: first, email: "ada@example.com", idempotencyKey: `email-save:${first}` },
      call,
    );
    await authSecurity.confirmEmailAddress(
      { userId, pendingId: first, idempotencyKey: `email-confirm:${first}` },
      call,
    );
    const second = uuidv7();
    await authSecurity.saveEmailAddress(
      {
        userId,
        pendingId: second,
        email: "ada.new@example.com",
        idempotencyKey: `email-save:${second}`,
      },
      call,
    );
    await authSecurity.confirmEmailAddress(
      { userId, pendingId: second, idempotencyKey: `email-confirm:${second}` },
      call,
    );
    await expect(
      notification.getSecurityEmail({ userId, which: "previous" }, call),
    ).resolves.toEqual({
      email: "ada@example.com",
    });
    await authSecurity.removeEmailAddress(
      { userId, emailId: first, idempotencyKey: `email-remove:${first}` },
      call,
    );
    await expect(
      notification.getSecurityEmail({ userId, which: "previous", removed: true }, call),
    ).resolves.toEqual({
      email: "ada@example.com",
    });
    await expect(
      notification.getSecurityEmail({ userId, which: "confirmed" }, call),
    ).resolves.toEqual({
      email: "ada.new@example.com",
    });
  });

  it("a refusal reaches the caller as its contract code only", async () => {
    const { authSecurity } = clients();
    const error = await authSecurity.getById({ userId: uuidv7() }, meta()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ code: "NOT_FOUND" });
    await expect(
      authSecurity.confirmEmailAddress(
        { userId: uuidv7(), pendingId: uuidv7(), idempotencyKey: "email-confirm:x1" },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
