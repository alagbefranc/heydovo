import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";

describe("the logger", () => {
  it("never writes an id, a pseudonym or a personal field, whoever passes one", () => {
    const lines: string[] = [];
    const log = createLogger({
      service: "test",
      correlationId: uuidv7(),
      sink: (line) => lines.push(line),
    });
    const secret = "must-not-appear";
    log.info("x", {
      userId: secret,
      vendor_id: secret,
      orderId: secret,
      refId: secret,
      eventId: secret,
      ref: secret,
      hash: secret,
      subject: secret,
      reason: secret,
      nested: { personId: secret, phoneE164: secret },
      type: "order.completed",
      count: 3,
    });
    expect(lines[0]).not.toContain(secret);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ type: "order.completed", count: 3 });
  });
});
