import type { userServiceEvents } from "../../../src/events/user-service";
import { sample } from "../sample";
import type { EventFixtures } from "../types";

const closed = {
  userId: sample.userId,
  mode: "delete",
  closedAt: sample.time,
  erasureDueAt: sample.later,
} as const;
const consent = {
  userId: sample.userId,
  kind: "marketing_casl",
  granted: false,
  version: "2026-11-01",
} as const;

export const userServiceEventFixtures: EventFixtures<typeof userServiceEvents> = {
  "user.registered": {
    valid: [{ userId: sample.userId }, { userId: sample.userId, language: "fr" }],
    invalid: [{}, { userId: sample.userId, language: "de" }, { userId: "u1" }],
  },
  "user.updated": {
    valid: [{ userId: sample.userId, changedFields: ["language", "addresses"] }],
    invalid: [
      { userId: sample.userId, changedFields: [] },
      { userId: sample.userId, changedFields: ["pin"] },
      { userId: sample.userId },
    ],
  },
  "user.verified": {
    valid: [{ userId: sample.userId, verifiedAt: sample.time }],
    invalid: [{ userId: sample.userId }, { userId: sample.userId, verifiedAt: "yesterday" }],
  },
  "user.whatsapp_linked": {
    valid: [{ userId: sample.userId, linkedAt: sample.time }],
    invalid: [{ userId: sample.userId }, { userId: sample.userId, linkedAt: "now", bsuid: "x" }],
  },
  "user.closed": {
    valid: [closed, { ...closed, mode: "anonymise" }],
    invalid: [
      { ...closed, mode: "archive" },
      { ...closed, mode: undefined },
      { ...closed, userId: undefined },
    ],
  },
  "consent.changed": {
    valid: [consent, { ...consent, kind: "terms", granted: true }],
    invalid: [
      { ...consent, kind: "cookies" },
      { ...consent, granted: undefined },
      { ...consent, version: "" },
    ],
  },
};
