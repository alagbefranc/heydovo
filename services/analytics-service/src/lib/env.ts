import { z } from "zod";

import { AppError } from "./errors";
import type { Logger } from "./logger";

/**
 * Start-up environment checks (docs/ENV.md, rule 8: fail closed). Each Worker validates its env
 * with zod and refuses to serve when anything is missing or malformed. Problems name the variable,
 * never its value, so a secret in a wrong place cannot end up in a log or a response.
 */

/** Variables every Worker has (docs/ENV.md, "All Workers"). A service extends this with its own. */
export const BaseEnv = z.object({
  SERVICE_NAME: z.string().regex(/^[a-z][a-z0-9-]{1,59}$/),
  // Two hosted environments (D-053); local runs use "local".
  ENVIRONMENT: z.enum(["local", "staging", "prod"]),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  /** Empty means "no error reporting" (local runs). */
  SENTRY_DSN: z.union([z.literal(""), z.url({ protocol: /^https$/ })]).optional(),
});

export type BaseEnv = z.output<typeof BaseEnv>;

export class EnvError extends Error {
  /** One entry per bad variable, for example "ENVIRONMENT: invalid". Names only, never values. */
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Environment is not valid: ${problems.join(", ")}`);
    this.name = "EnvError";
    this.problems = problems;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";

/**
 * Validates `env` against `schema` and returns the parsed values. Throws `EnvError` listing each
 * bad variable as missing or invalid. zod's own messages are not used: some quote what they saw.
 */
export function checkEnv<Schema extends z.ZodObject>(
  schema: Schema,
  env: unknown,
): z.output<Schema> {
  const result = schema.safeParse(env);
  if (result.success) return result.data;
  const raw = isRecord(env) ? env : {};
  const problems = new Set<string>();
  for (const issue of result.error.issues) {
    const first = issue.path[0];
    if (first === undefined) {
      problems.add("(env): invalid");
      continue;
    }
    const name = String(first);
    problems.add(`${name}: ${raw[name] === undefined ? "missing" : "invalid"}`);
  }
  throw new EnvError([...problems].sort());
}

const checked = new WeakMap<object, unknown>();

/**
 * The env every request and RPC call uses. Checked once per env object (once per isolate in
 * practice). On a problem it logs the variable names and refuses with a generic 503, so the
 * caller learns nothing about the configuration.
 */
export function loadEnv<Schema extends z.ZodObject>(
  schema: Schema,
  env: object,
  log: Logger,
): z.output<Schema> {
  const cached = checked.get(env);
  if (cached !== undefined) {
    if (cached instanceof EnvError) throw unavailable();
    return cached as z.output<Schema>;
  }
  try {
    const parsed = checkEnv(schema, env);
    checked.set(env, parsed);
    return parsed;
  } catch (error) {
    if (!(error instanceof EnvError)) throw error;
    checked.set(env, error);
    log.error("environment is not valid; refusing to serve", { variables: error.problems });
    throw unavailable();
  }
}

/** For log lines written before the env is checked. */
export function serviceNameOf(env: unknown): string {
  const name = isRecord(env) ? env["SERVICE_NAME"] : undefined;
  return typeof name === "string" && /^[a-z][a-z0-9-]{1,59}$/.test(name) ? name : "unknown";
}

const unavailable = (): AppError =>
  new AppError("UNAVAILABLE", 503, "Service temporarily unavailable");
