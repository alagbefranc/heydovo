import { describe, expect, it } from "vitest";

import { sendAlerts } from "../../../infra/workers/ops-monitor/src/checks";
import { kvAlerter } from "../src/alerts";
import type { StaffAlert } from "../src/alerts";
import { createLogger } from "../src/lib/logger";
import { MONEY_STEPS } from "../src/retry";
import { must } from "./helpers";

/**
 * Every record this service can write is one ops-monitor has an email for: the two know it by the
 * same names and by nothing else (D-229), so a step or a kind added here alone fails this test, not
 * the email that tells staff a customer's money is missing.
 */
const refId = "0198f0c2-7a10-7c3e-9b1d-3f2a5b6c7d8e";
const NOW = Date.parse("2026-12-24T03:00:00.000Z");
const logger = (correlationId: string) =>
  createLogger({ service: "order-booking-service", correlationId });
const both = ["order", "booking"] as const;
const alerts: StaffAlert[] = [
  ...(["settlement_stuck", "settlement_refused"] as const).flatMap((kind) =>
    both.flatMap((refType) =>
      MONEY_STEPS.map((step) => ({ kind, count: 2, refType, refId, step })),
    ),
  ),
  ...(["courier_refused", "courier_not_booked"] as const).map((kind) => ({
    ...{ kind, count: 1, refId },
    refType: "order" as const,
  })),
];

async function emailOf(alert: StaffAlert): Promise<string> {
  const kept = new Map<string, string>();
  const kv = {
    put: (key: string, value: string) => Promise.resolve(void kept.set(key, value)),
  } as unknown as KVNamespace;
  await kvAlerter(kv, () => NOW, logger)(alert, "00000000-0000-7000-8000-000000000001");
  const sent: string[] = [];
  await sendAlerts({
    store: {
      get: (key) => Promise.resolve(kept.get(key) ?? null),
      put: (key, value) => Promise.resolve(void kept.set(key, value)),
      list: (prefix) => Promise.resolve([...kept.keys()].filter((key) => key.startsWith(prefix))),
      delete: (key) => Promise.resolve(void kept.delete(key)),
    },
    mailer: {
      send: (subject, lines) => Promise.resolve(void sent.push([subject, ...lines].join("\n"))),
    },
    now: new Date(NOW + 60_000),
    environment: "staging",
  });
  expect(sent).toHaveLength(1);
  return must(sent[0]);
}

describe("what staff read", () => {
  it.each(alerts.map((a) => [a.kind, a.refType, a.step ?? "", a] as const))(
    "%s, %s %s",
    async (_kind, refType, _step, alert) => {
      const email = await emailOf(alert);
      expect(email).not.toContain("could not be read");
      expect(email).toContain(`${refType} ${refId}`);
      expect(email).toContain("What to do:");
    },
  );
});
