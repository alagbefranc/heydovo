import { NOTIFICATION_MCP_ENTRYPOINT, notificationMethods } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import * as entry from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { meta, setup } from "./helpers";

/**
 * `sendClientLink` (docs/ALGORITHMS.md §24) is in the contract and not built: it answers
 * UNAVAILABLE, reads and writes nothing, sends nothing, and no Worker can reach it.
 */

const url = `https://heydovo.com/l/${"A".repeat(43)}`;
const input = () => ({
  userId: uuidv7(),
  clientName: "Meta Muse",
  purpose: "order",
  ref: "D4821",
  url,
  expiresAt: "2026-12-23T20:00:00.000Z",
  idempotencyKey: `client-link:${uuidv7()}`,
});

describe("sendClientLink before its step", () => {
  it("answers UNAVAILABLE and touches nothing", async () => {
    const t = setup();
    const before = structuredClone(t.state());
    await expect(t.h.sendClientLink(input(), meta())).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(t.state()).toEqual(before);
    expect(t.locks).toEqual([]);
    expect(t.addressReads).toEqual([]);
    expect(t.sent).toEqual([]);
    expect(t.lines.join("\n")).not.toContain("/l/");
  });

  it("still refuses a call that breaks the contract", async () => {
    const t = setup();
    await expect(
      t.h.sendClientLink({ ...input(), url: "https://evil.example/l/x" }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("is on no entrypoint, so no Worker can call it", () => {
    expect(notificationMethods.sendClientLink.callers).toEqual(["mcp-connector-service"]);
    expect(entry).not.toHaveProperty(NOTIFICATION_MCP_ENTRYPOINT.name);
    for (const cls of [entry.AuthSecurityEmailApi, entry.VendorPortalApi])
      expect("sendClientLink" in cls.prototype).toBe(false);
  });
});
