import { Province } from "@heydovo/contracts";
import { z } from "zod";

import type { Deps } from "./deps";

const Category = z.string().regex(/^[a-z][a-z0-9_]{1,39}$/);

/**
 * D-138 item 1: the published GST/HST/PST rates, unconfirmed by the accountant, for staging and
 * local runs only (src/config.ts refuses them in production, which keeps refusing to price). Each
 * province's combined rate in basis points (fractional for QST); zero-rated categories pay none,
 * taxed ones and the fees pay the province's rate. A category in neither list prices nothing.
 */
export const UnconfirmedTaxTable = z
  .strictObject({
    unconfirmed: z.literal(true),
    zeroRated: z.array(Category).max(50),
    taxed: z.array(Category).max(50),
    provinces: z.partialRecord(Province, z.number().min(0).max(3_000)),
  })
  .refine((t) => !t.zeroRated.some((c) => t.taxed.includes(c)), {
    message: "a category is zero-rated or taxed, not both",
  });
export type UnconfirmedTaxTable = z.output<typeof UnconfirmedTaxTable>;

export const unconfirmedTaxRates =
  (table: UnconfirmedTaxTable): Deps["taxRates"] =>
  (province) => {
    const bps = (table.provinces as Partial<Record<string, number>>)[province];
    if (bps === undefined) return Promise.reject(new Error("no unconfirmed rate for the province"));
    return Promise.resolve({
      items: {
        ...Object.fromEntries(table.taxed.map((c) => [c, bps])),
        ...Object.fromEntries(table.zeroRated.map((c) => [c, 0])),
      },
      fees: bps,
    });
  };
