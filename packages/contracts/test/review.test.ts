import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  AGENT_TOOLS,
  ALL_EVENTS,
  ALL_METHODS,
  ALL_TEMPLATES,
  ERASE_COPIES,
  FRENCH_COPY,
  MCP_DOORS,
  type MethodDef,
  RPC,
  SETTINGS_DEFAULTS,
  SETTINGS_UNCONFIRMED,
  TEMPLATE_TODO,
  type ToolDef,
} from "../src";
import existingLock from "../contract.lock.json";
import { describeSchema, fingerprint } from "./support/describe-schema";

/**
 * Two generated files, both checked in:
 * - REVIEW.md: every contract in one readable table per service, for the owner's review.
 * - contract.lock.json: a fingerprint of every shape, so no contract changes without the diff
 *   showing it.
 * After a deliberate change run `pnpm --filter @heydovo/contracts review` and commit both files.
 * In CI nothing is rewritten: a difference fails the build.
 */

const cell = (value: string): string => value.replaceAll("|", "\\|").replaceAll("\n", " ");
const yesNo = (value: boolean): string => (value ? "yes" : "no");
const list = (values: readonly string[]): string => (values.length === 0 ? "–" : values.join(", "));

function proofText(proof: NonNullable<MethodDef["web"]>["proof"]): string {
  switch (proof.kind) {
    case "link":
      return `link: ${proof.purposes.join(", ")}${proof.stepUp === "otp" ? ", confirmed by OTP" : ""}`;
    case "vendor_session":
      return `vendor session: ${proof.roles.join(", ")}${proof.vendorStatus === "any" ? ", also before approval" : ""}${proof.vendorStatus === "approved_or_inactive" ? ", also when paused or closed (read only)" : ""}${proof.freshTwoFactor ? ", fresh 2FA" : ""}`;
    case "applicant_session":
      return "applicant (AAL2, email verified, no vendor yet)";
    case "staff_session":
      return `staff session: ${proof.roles.join(", ")}${proof.freshTwoFactor ? ", fresh 2FA" : ""}`;
  }
}

function exposure(def: MethodDef): string {
  if (def.web === undefined) return "internal";
  const supplied =
    def.web.supplied.length === 0 ? "" : `; never from the browser: ${def.web.supplied.join(", ")}`;
  const turnstile = def.web.turnstile ? "; Turnstile" : "";
  const page =
    def.web.pageOutput === undefined
      ? ""
      : `; the page gets only: ${def.web.pageOutput.join(", ")}`;
  return `**web-facing** (${def.web.entrypoint}; ${proofText(def.web.proof)}${supplied}; ${def.web.rateLimit} rate limit${turnstile}${page})`;
}

/** Meta Muse's own shapes (outside RPC): shown and locked beside the methods they narrow. */
const MCP_DOOR_METHODS = Object.values(MCP_DOORS).flatMap((methods) =>
  Object.values(methods as Record<string, MethodDef>),
);

function methodsTable(service: string, all: readonly MethodDef[] = ALL_METHODS): string[] {
  const methods = all.filter((def) => def.service === service);
  if (methods.length === 0) return [];
  const rows = methods.map((def) => {
    const safety =
      def.kind === "read"
        ? "read"
        : def.idempotency === "key"
          ? "write"
          : def.idempotency === "counted"
            ? "write (no key: every try counted)"
            : "write (single-use token)";
    const secrets = [
      ...def.sensitive.map((f) => `in: ${f}`),
      ...def.sensitiveOutput.map((f) => `out: ${f}`),
    ];
    const deprecated =
      def.deprecated === undefined
        ? ""
        : def.deprecated.use === undefined
          ? `**Deprecated since ${def.deprecated.since}, nothing in its place.** `
          : `**Deprecated since ${def.deprecated.since}: use \`${def.deprecated.use}\`.** `;
    return `| \`${def.name}\` | ${safety} | ${cell(exposure(def))} | ${list(def.callers)} | ${cell(describeSchema(def.input))} | ${cell(describeSchema(def.output))} | ${list(secrets)} | ${def.shape} | ${cell(deprecated + (def.note ?? ""))} |`;
  });
  return [
    "### Methods",
    "",
    "| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |",
    "|---|---|---|---|---|---|---|---|---|",
    ...rows,
    "",
  ];
}

function eventsTable(service: string): string[] {
  const events = ALL_EVENTS.filter(
    (def) => def.producers.includes(service as never) && def.type !== "privacy.erasure_completed",
  );
  if (events.length === 0) return [];
  const rows = events.map(
    (def) =>
      `| \`${def.type}\` | ${list(def.consumers)} | ${cell(describeSchema(def.data))} | ${list(def.sensitive)} | ${def.shape} | ${cell(def.note ?? "")} |`,
  );
  return [
    "### Events it publishes",
    "",
    "| Event | Consumed by | Data | Never logged | From | Open question |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
  ];
}

function buildReview(): string {
  const services = [
    ...new Set([...Object.keys(RPC), ...ALL_EVENTS.flatMap((def) => def.producers)]),
  ].sort();
  const out: string[] = [
    "# Contract review tables",
    "",
    "Generated from `packages/contracts` by `pnpm --filter @heydovo/contracts review`. Do not edit by hand.",
    "",
    'Every contract is a **v1 draft** until its service is built. "From" says where a shape came from:',
    "`documented` (written in the docs), `designed` (worked out in this package) or `mixed`.",
    "A named type such as `Uuid`, `Cents` or `E164` is defined in `src/common`.",
    "",
    `Totals: ${ALL_METHODS.length} methods (${ALL_METHODS.filter((def) => def.web !== undefined).length} web-facing), ${ALL_EVENTS.length} events, ${Object.keys(AGENT_TOOLS).length} agent tools, ${ALL_TEMPLATES.length} templates.`,
    "",
  ];
  for (const service of services) {
    const body = [...methodsTable(service), ...eventsTable(service)];
    if (body.length > 0) out.push(`## ${service}`, "", ...body);
  }

  out.push(
    "## Meta Muse's doors (`McpApi`)",
    "",
    "The same methods as above, in the narrower shape only mcp-connector-service may call them with. Not counted in the totals.",
    "",
  );
  for (const service of Object.keys(MCP_DOORS)) {
    const [, ...table] = methodsTable(service, MCP_DOOR_METHODS);
    out.push(`### ${service}`, ...table);
  }

  const erasure = ALL_EVENTS.find((def) => def.type === "privacy.erasure_completed");
  if (erasure !== undefined) {
    out.push(
      "## Every service that holds personal data",
      "",
      `\`privacy.erasure_completed\` → user-service: ${describeSchema(erasure.data)}`,
      "",
    );
  }

  out.push(
    "## Agent tools",
    "",
    "| Tool | Guard (enforced in code) | Ends in | What the model supplies |",
    "|---|---|---|---|",
  );
  for (const tool of Object.values<ToolDef>(AGENT_TOOLS)) {
    out.push(
      `| \`${tool.name}\` | ${tool.guard} | ${list(tool.calls)} | ${cell(describeSchema(tool.input))} |`,
    );
  }

  out.push(
    "",
    "## Message templates",
    "",
    `French copy reviewed by a native speaker: **${yesNo(FRENCH_COPY.reviewedByNativeSpeaker)}**. Words to confirm: ${FRENCH_COPY.wordsToConfirm.join(", ")}.`,
    "",
  );
  out.push(
    "| Key | For | Variables | Buttons | WhatsApp UTILITY | Masked in the stored copy |",
    "|---|---|---|---|---|---|",
  );
  for (const template of ALL_TEMPLATES) {
    const buttons =
      template.rich === undefined ? "–" : list(template.rich.buttons.map((button) => button.kind));
    out.push(
      `| \`${template.key}\` | ${template.audience} | ${cell(describeSchema(template.vars))} | ${buttons} | ${template.whatsappUtility ? "yes" : "–"} | ${list(template.sensitiveVars)} |`,
    );
  }
  out.push(
    "",
    "### Templates still to write",
    "",
    "| Key | For | Written at step | Why |",
    "|---|---|---|---|",
  );
  for (const todo of TEMPLATE_TODO)
    out.push(`| \`${todo.key}\` | ${todo.audience} | ${todo.step} | ${cell(todo.why)} |`);

  out.push(
    "",
    "## Settings",
    "",
    `Defaults still to confirm: ${SETTINGS_UNCONFIRMED.join(", ")}.`,
    "",
    "```json",
    JSON.stringify(SETTINGS_DEFAULTS, null, 2),
    "```",
    "",
  );
  return out.join("\n");
}

interface LockEntry {
  status: string;
  fingerprint: string;
}

function buildLock(): Record<string, LockEntry> {
  const lock: Record<string, LockEntry> = {};
  for (const def of ALL_EVENTS) {
    lock[`event:${def.type}@${def.version}`] = {
      status: def.status,
      fingerprint: fingerprint(def.data),
    };
  }
  for (const def of ALL_METHODS) {
    // A deprecation is part of the fingerprint, so adding or dropping one shows in the lock diff.
    const extra = JSON.stringify(
      def.deprecated === undefined
        ? [def.kind, def.idempotency, def.web ?? null]
        : [def.kind, def.idempotency, def.web ?? null, def.deprecated],
    );
    lock[`rpc:${def.id}@${def.version}`] = {
      status: def.status,
      fingerprint: fingerprint(z.object({ input: def.input, output: def.output }), extra),
    };
  }
  for (const def of MCP_DOOR_METHODS) {
    lock[`mcp:${def.id}@${def.version}`] = {
      status: def.status,
      fingerprint: fingerprint(
        z.object({ input: def.input, output: def.output }),
        // A deprecation shows in the lock diff here too, as for the plain method.
        JSON.stringify(
          def.deprecated === undefined
            ? [def.kind, def.idempotency]
            : [def.kind, def.idempotency, def.deprecated],
        ),
      ),
    };
  }
  for (const tool of Object.values<ToolDef>(AGENT_TOOLS)) {
    lock[`tool:${tool.name}`] = {
      status: tool.status,
      fingerprint: fingerprint(tool.input, tool.guard),
    };
  }
  // Platform Worker contracts outside the service registry (D-061).
  for (const def of [ERASE_COPIES]) {
    lock[`platform:${def.id}@${def.version}`] = {
      status: def.status,
      fingerprint: fingerprint(z.object({ input: def.input, output: def.output })),
    };
  }
  for (const template of ALL_TEMPLATES) {
    lock[`template:${template.key}`] = {
      status: template.status,
      fingerprint: fingerprint(template.vars, template.audience),
    };
  }
  return Object.fromEntries(Object.entries(lock).sort(([a], [b]) => a.localeCompare(b)));
}

describe("the generated review and lock files", () => {
  const lock = buildLock();
  const published: Record<string, LockEntry> = existingLock;

  it("never change or drop a published (stable) contract", () => {
    for (const [id, entry] of Object.entries(published)) {
      if (entry.status !== "stable") continue;
      expect(
        lock[id],
        `${id} is published and must stay; add a new version beside it`,
      ).toBeDefined();
      expect(
        lock[id]?.fingerprint,
        `${id} is published: add a new version instead of changing it`,
      ).toBe(entry.fingerprint);
    }
  });

  it("contract.lock.json matches the registry", async () => {
    await expect(`${JSON.stringify(lock, null, 2)}\n`).toMatchFileSnapshot("../contract.lock.json");
  });

  it("REVIEW.md matches the registry", async () => {
    await expect(buildReview()).toMatchFileSnapshot("../REVIEW.md");
  });
});
