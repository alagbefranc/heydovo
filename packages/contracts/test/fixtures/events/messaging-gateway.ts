import type { z } from "zod";

import type { messagingGatewayEvents } from "../../../src/events/messaging-gateway";
import { id, sample } from "../sample";
import type { EventFixtures } from "../types";

const bsuid = "CA.1234567890abcdef";
const received: z.input<(typeof messagingGatewayEvents)["message.received"]["data"]> = {
  fromE164: sample.phone,
  channel: "sms",
  type: "text",
  textRedacted: "my pin is [REDACTED]",
  redactions: ["other_secret"],
  mediaRefs: [],
  providerMessageId: "40318f2a-telnyx-msg",
};
const send = {
  toE164: sample.phone,
  text: "Order P5520 is ready. Show this code at the counter: K7P2QX.",
  priority: "normal",
} as const;

export const messagingGatewayEventFixtures: EventFixtures<typeof messagingGatewayEvents> = {
  "message.received": {
    valid: [
      received,
      // D-162: an iMessage on the Blooio line, from a phone number.
      { ...received, channel: "imessage" },
      {
        ...received,
        fromE164: undefined,
        fromBsuid: bsuid,
        channel: "whatsapp",
        type: "button",
        textRedacted: "Yes",
        redactions: [],
        buttonId: `confirm:${sample.summaryHash}`,
      },
      {
        ...received,
        channel: "whatsapp",
        type: "location",
        textRedacted: "",
        redactions: [],
        location: { point: sample.point, label: "Home" },
      },
      {
        ...received,
        type: "media",
        textRedacted: "",
        redactions: [],
        mediaRefs: ["inbound/1/a.jpg"],
      },
    ],
    invalid: [
      { ...received, fromBsuid: bsuid },
      { ...received, fromE164: undefined },
      { ...received, redactions: ["4821"] },
      { ...received, type: "button" },
      { ...received, type: "location" },
      { ...received, channel: "voice" },
      { ...received, mediaRefs: undefined },
      { ...received, textRedacted: "x".repeat(4097) },
    ],
  },
  "message.send": {
    valid: [
      send,
      {
        toBsuid: bsuid,
        channel: "whatsapp",
        text: "Sure, Francis. Total $35.64. Reply YES to order, CHANGE to edit, or CANCEL.",
        buttons: [
          { id: `confirm:${sample.summaryHash}`, label: "Yes" },
          { id: "change:D4821", label: "Change" },
          { id: "cancel:D4821", label: "Cancel" },
        ],
        priority: "high",
      },
      {
        ...send,
        linkButton: { label: "Approve with PIN", url: "https://heydovo.com/l/abc" },
        templateKey: "order.ready_pickup",
        templateVars: { ref: "P5520", pickupCode: "K7P2QX", totalCents: 3564 },
        locale: "fr",
      },
    ],
    invalid: [
      { ...send, toBsuid: bsuid },
      { text: send.text, priority: "normal" },
      { ...send, text: "" },
      { ...send, priority: "urgent" },
      {
        ...send,
        buttons: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "c", label: "C" },
          { id: "d", label: "D" },
        ],
      },
      { ...send, linkButton: { label: "Pay", url: "http://heydovo.com/l/abc" } },
      { ...send, templateVars: { ref: "P5520" } },
      { ...send, templateKey: "order.ready_pickup", templateVars: { totalCents: 35.64 } },
      { ...send, templateKey: "order.ready_pickup", templateVars: { totalCents: 1e15 } },
    ],
  },
  "message.delivered": {
    valid: [
      { messageId: id(80), channel: "sms" },
      { messageId: id(80), channel: "imessage" },
    ],
    invalid: [
      { messageId: id(80) },
      { messageId: "m-80", channel: "sms" },
      { messageId: id(80), channel: "fax" },
    ],
  },
  "message.failed": {
    valid: [{ messageId: id(80), error: "40008" }],
    invalid: [
      { messageId: id(80) },
      { messageId: id(80), error: "Could not reach +14165550121 today" },
    ],
  },
  "messaging.opted_out": {
    valid: [
      { phoneE164: sample.phone, keyword: "STOP" },
      { phoneE164: sample.phone, keyword: "ARRÊT" },
    ],
    invalid: [{ phoneE164: sample.phone }, { phoneE164: "4165550121", keyword: "STOP" }],
  },
  "messaging.opted_in": {
    valid: [{ phoneE164: sample.phone, keyword: "START" }],
    invalid: [{ keyword: "START" }, { phoneE164: sample.phone, keyword: "" }],
  },
  "security.secret_exposed": {
    valid: [
      { phoneE164: sample.phone, kind: "pin" },
      { bsuid, kind: "card" },
    ],
    invalid: [
      { phoneE164: sample.phone, bsuid, kind: "otp" },
      { kind: "otp" },
      { phoneE164: sample.phone, kind: "password" },
      { phoneE164: sample.phone },
    ],
  },
};
