import type { adminServiceEvents } from "../../../src/events/admin-service";
import type { EventFixtures } from "../types";

export const adminServiceEventFixtures: EventFixtures<typeof adminServiceEvents> = {
  "settings.changed": {
    valid: [{ key: "serviceFeeCents" }, { key: "linkTtl.setupMin" }],
    invalid: [{}, { key: "Service Fee" }, { key: "service_fee_cents" }],
  },
  "flag.changed": {
    valid: [{ key: "channel.whatsapp" }, { key: "provider.uber_direct" }],
    invalid: [{}, { key: "Channel WhatsApp!" }, { key: "x".repeat(101) }],
  },
};
