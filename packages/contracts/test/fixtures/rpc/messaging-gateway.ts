import type { messagingGatewayMethods } from "../../../src/rpc/messaging-gateway";
import { sample } from "../sample";
import type { RpcFixtures } from "../types";

export const messagingGatewayRpcFixtures: RpcFixtures<typeof messagingGatewayMethods> = {
  lookupNumber: {
    input: {
      valid: [{ phoneE164: sample.phone }],
      invalid: [{}, { phoneE164: "416-555-0121" }, { userId: sample.userId }],
    },
    output: {
      valid: [
        { status: "recent_change", kind: "sim", changedAt: sample.time, checkedAt: sample.later },
        { status: "recent_change", checkedAt: sample.later },
        { status: "no_recent_change", checkedAt: sample.later },
        { status: "unavailable", checkedAt: sample.later },
      ],
      invalid: [
        { status: "unavailable", kind: "port", checkedAt: sample.later },
        { status: "no_recent_change", changedAt: sample.time, checkedAt: sample.later },
        { status: "unknown", checkedAt: sample.later },
        { status: "recent_change", kind: "esim", checkedAt: sample.later },
        { status: "no_recent_change" },
      ],
    },
  },
};
