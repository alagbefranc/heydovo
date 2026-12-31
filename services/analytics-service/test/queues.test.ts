import { ALL_EVENTS } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import workflowText from "../../../.github/workflows/deploy-staging.yml?raw";
import privateLanesText from "../../../infra/terraform/modules/platform/private-lanes.json?raw";
import dbRolesText from "../../../scripts/db-roles.py?raw";
import wranglerText from "../wrangler.jsonc?raw";

/**
 * The queues and the daily job as wrangler.jsonc has them, locally and on staging, against what
 * makes and fills them: Terraform's lanes, the contracts, and this service's share of the database;
 * and its step in the staging deploy.
 */

interface Consumer {
  queue: string;
  max_batch_size: number;
  max_retries: number;
  max_concurrency: number;
  dead_letter_queue: string;
}
interface Block {
  queues: { producers: { binding: string; queue: string }[]; consumers: Consumer[] };
  triggers: { crons: string[] };
}
const config = JSON.parse(
  wranglerText.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"),
) as Block & { env: { staging: Block } };

/** The private lanes Terraform makes for this service (D-058). */
const lanes = Object.entries(
  JSON.parse(privateLanesText) as Record<string, { receivers: string[] }>,
)
  .filter(([, { receivers }]) => receivers.includes("analytics-service"))
  .map(([sender]) => `-from-${sender}`);

describe.each([
  ["local", config],
  ["staging", config.env.staging],
])("wrangler.jsonc, %s", (at, block) => {
  const inbox = `heydovo-${at}-analytics-service`;

  it("reads the inbox and every private lane made for it, and dead-letters into its own queue", () => {
    expect(lanes).toEqual(["-from-wallet"]);
    expect(block.queues.consumers).toEqual(
      ["", ...lanes].map((lane) => ({
        queue: `${inbox}${lane}`,
        max_batch_size: 10,
        max_retries: 4,
        max_concurrency: 2,
        dead_letter_queue: `${inbox}-dlq`,
      })),
    );
  });

  it("sends only to the inboxes of who reads its one event", () => {
    const readers = ALL_EVENTS.filter((def) =>
      (def.producers as readonly string[]).includes("analytics-service"),
    ).flatMap((def) => [...def.consumers]);
    expect(readers).toEqual(["user-service"]);
    expect(block.queues.producers).toEqual([
      { binding: "TO_USER_SERVICE", queue: `heydovo-${at}-user-service` },
    ]);
  });

  it("never needs more database connections than the service has, the daily job included (D-227)", () => {
    const connections = Number(/^CONNECTIONS_PER_SERVICE = (\d+)$/m.exec(dbRolesText)?.[1]);
    const readers = block.queues.consumers.reduce((sum, c) => sum + c.max_concurrency, 0);
    expect(block.triggers.crons).toEqual(["41 6 * * *"]);
    expect(readers + block.triggers.crons.length).toBeLessThanOrEqual(connections);
  });
});

describe("deploy-staging.yml", () => {
  it("deploys this service once the binding check has passed, and runs when its folder changes", () => {
    expect(workflowText).toMatch(/^ {6}- "services\/analytics-service\/\*\*"$/m);
    const step = /\n {6}- name: Deploy analytics-service\n([\s\S]*?)\n {6}[-#]/.exec(
      workflowText,
    )?.[1];
    const lines = step?.split("\n").map((line) => line.trim()) ?? [];
    expect(lines.slice(0, 5)).toEqual([
      "id: analytics-service",
      "if: ${{ !cancelled() && steps.bindings.outcome == 'success' }}",
      "working-directory: services/analytics-service",
      "env:",
      "CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}",
    ]);
    // Never without its key: what waits in its queues would end in the dead-letter queue.
    const at = (text: string) => lines.findIndex((line) => line.includes(text));
    expect(at("wrangler secret list --env staging")).toBeGreaterThan(4);
    expect(at('"PSEUDONYM_KEY_V1"')).toBeGreaterThan(4);
    expect(at("exit 1")).toBeGreaterThan(at('"PSEUDONYM_KEY_V1"'));
    expect(at("wrangler deploy --env staging --experimental-provision=false")).toBeGreaterThan(
      at("exit 1"),
    );
  });
});
