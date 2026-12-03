import type { z } from "zod";

import { refusal } from "../refusals";

export interface ValidationIssue {
  path: string;
  message: string;
}

/**
 * Validates untrusted input at a boundary with a zod schema (docs/SECURITY.md: zod at every
 * boundary). On failure throws a 400 AppError that lists where the input was wrong, never the
 * rejected values themselves, so secrets in a bad request cannot echo back or reach the logs.
 */
export function parseInput<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;

  // "Invalid" only: zod's messages can name the sender's own keys (an unknown field), so never echo.
  const issues: ValidationIssue[] = result.error.issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    message: "Invalid",
  }));
  throw refusal("VALIDATION_FAILED", { issues });
}
