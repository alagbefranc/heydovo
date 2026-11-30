import type { RPC } from "@heydovo/contracts";
import { RPC_FIXTURES } from "@heydovo/contracts/fixtures";

export const CORRELATION = "0193a5b0-7c3e-7d2a-9f41-000000000384";

/** The first valid example input of a method, from packages/contracts fixtures. */
export function validInput(service: keyof typeof RPC, method: string): Record<string, unknown> {
  const examples = RPC_FIXTURES[service]?.[method];
  if (examples === undefined) throw new Error(`No fixtures for ${service}.${method}`);
  return structuredClone(examples.input.valid[0]) as Record<string, unknown>;
}

/** The first valid example output of a method. */
export function validOutput(service: keyof typeof RPC, method: string): unknown {
  const examples = RPC_FIXTURES[service]?.[method];
  if (examples === undefined) throw new Error(`No fixtures for ${service}.${method}`);
  return structuredClone(examples.output.valid[0]);
}

export const noSleep = (): Promise<void> => Promise.resolve();
