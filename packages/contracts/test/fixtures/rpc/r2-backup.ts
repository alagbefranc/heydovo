import type { z } from "zod";

import type { EraseCopiesInput, EraseCopiesOutput } from "../../../src/rpc/r2-backup";
import type { Examples } from "../types";

/** The r2-backup platform Worker's erase method (D-061), outside the service registry. */
export const eraseCopiesFixtures: {
  input: Examples<z.input<typeof EraseCopiesInput>>;
  output: Examples<z.input<typeof EraseCopiesOutput>>;
} = {
  input: {
    valid: [
      { keys: ["vendors/8c1e/licence.pdf"], idempotencyKey: "erase-user-1234" },
      {
        keys: Array.from({ length: 100 }, (_, i) => `evidence/${i}.jpg`),
        idempotencyKey: "retention:2027-01",
      },
    ],
    invalid: [
      { keys: [], idempotencyKey: "erase-user-1234" },
      { keys: Array.from({ length: 101 }, (_, i) => `k${i}`), idempotencyKey: "erase-user-1234" },
      { keys: ["bad\nkey"], idempotencyKey: "erase-user-1234" },
      { keys: ["x".repeat(1025)], idempotencyKey: "erase-user-1234" },
      { keys: ["a"] },
      { keys: ["a"], idempotencyKey: "short" },
      { keys: ["a"], idempotencyKey: "erase-user-1234", prefix: "" },
    ],
  },
  output: {
    valid: [{ copiesDeleted: 0 }, { copiesDeleted: 3 }],
    invalid: [{}, { copiesDeleted: -1 }, { copiesDeleted: 1.5 }, { copiesDeleted: 1, keys: [] }],
  },
};
