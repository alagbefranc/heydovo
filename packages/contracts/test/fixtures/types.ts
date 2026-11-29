import type { z } from "zod";

import type { EventDef } from "../../src/events/define";
import type { MethodDef } from "../../src/rpc/define";

export interface Examples<Valid> {
  /** At least one. Each must pass the schema. */
  valid: readonly Valid[];
  /** At least one. Each must be rejected by the schema. */
  invalid: readonly unknown[];
}

/** One entry per event of a group: the compiler refuses a group with an event left out. */
export type EventFixtures<Defs extends Record<string, EventDef>> = {
  [Type in keyof Defs]: Examples<z.input<Defs[Type]["data"]>>;
};

/** One entry per method of a service, for its input and its output. */
export type RpcFixtures<Defs extends Record<string, MethodDef>> = {
  [Name in keyof Defs]: {
    input: Examples<z.input<Defs[Name]["input"]>>;
    output: Examples<z.input<Defs[Name]["output"]>>;
  };
};
