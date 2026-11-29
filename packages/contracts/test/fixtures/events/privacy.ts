import type { privacyEvents } from "../../../src/events/privacy";
import { sample } from "../sample";
import type { EventFixtures } from "../types";

export const privacyEventFixtures: EventFixtures<typeof privacyEvents> = {
  "privacy.erasure_completed": {
    valid: [{ userId: sample.userId, service: "messaging-gateway" }],
    invalid: [
      { userId: sample.userId, service: "billing" },
      { service: "user-service" },
      { userId: "u1", service: "user-service" },
    ],
  },
};
