import { describe, expect, it } from "vitest";

import { ActorVia, Channel, CustomerActor, VendorActorVia } from "../src/common/domain";
import { DeliveredChannel, messagingGatewayEvents } from "../src/events/messaging-gateway";
import { sample } from "./fixtures/sample";

/**
 * D-162 (the owner, 2026-12-07): customers can reach Dovo by iMessage, on the Blooio iMessage line
 * Blooio gave us, behind a flag. The channel is "imessage". Customers only: vendors keep SMS, RCS
 * and WhatsApp, so a vendor action never comes through it.
 */
describe("the imessage channel (D-162)", () => {
  it("is a channel a message can arrive on and be sent on", () => {
    expect(Channel.parse("imessage")).toBe("imessage");
    expect(DeliveredChannel.parse("imessage")).toBe("imessage");
  });

  it("is a door a customer acts through", () => {
    expect(ActorVia.parse("imessage")).toBe("imessage");
    expect(
      CustomerActor.safeParse({ kind: "user", id: sample.userId, via: "imessage" }).success,
    ).toBe(true);
  });

  it("is never a vendor's door: vendors are not on iMessage", () => {
    expect(VendorActorVia.safeParse("imessage").success).toBe(false);
  });

  it("carries a received message from a phone number", () => {
    const received = messagingGatewayEvents["message.received"].data.safeParse({
      fromE164: "+14165550123",
      channel: "imessage",
      type: "text",
      textRedacted: "Can I get groceries from Kensington?",
      redactions: [],
      mediaRefs: [],
      providerMessageId: "msg_018f7b2a1c3d7e4f9a2b0c1d2e3f4a5b",
    });
    expect(received.error?.issues).toBeUndefined();
  });

  it("lets a send ask for it, and a delivery report it", () => {
    const send = messagingGatewayEvents["message.send"].data.safeParse({
      toE164: "+14165550123",
      channel: "imessage",
      text: "Here is your summary.",
      priority: "normal",
    });
    expect(send.error?.issues).toBeUndefined();
    const delivered = messagingGatewayEvents["message.delivered"].data.safeParse({
      messageId: sample.orderId,
      channel: "imessage",
    });
    expect(delivered.error?.issues).toBeUndefined();
  });

  it("still refuses a channel nobody named", () => {
    expect(Channel.safeParse("telegram").success).toBe(false);
    expect(DeliveredChannel.safeParse("telegram").success).toBe(false);
  });
});
