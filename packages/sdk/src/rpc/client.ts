import { RpcMeta } from "@heydovo/contracts";
import type { MethodDef, ServiceName } from "@heydovo/contracts";
import type { z } from "zod";

import { ANY_SERVICE_CODES, remoteCode, RpcError, RpcOutcomeUnknownError } from "../errors";
import { backoffMs, isRetryable, retryPolicy } from "./policy";
import type { Failure, RetryChoice } from "./policy";

/**
 * A typed client for one service binding (Workers RPC to a named entrypoint), built from the
 * method registry in packages/contracts, so a call can never drift from its contract.
 *
 * - The caller names the methods it binds; each must list the caller in its `callers` (api-gateway
 *   may call web-facing methods). Anything else is refused when the client is built.
 * - Every input is validated before it leaves; every output is validated when it comes back.
 * - `correlationId` travels beside the input as `RpcMeta`, never inside it.
 * - Timeouts on every call; retries only as `retryPolicy` allows (reads, same-key writes).
 * - Errors carry the method id and a code, never the input (it can hold a PIN, a code or a token).
 */

/** A service binding as the caller sees it: one function per method, taking (input, meta). */
export type RpcStub = Record<string, (input: unknown, meta: RpcMeta) => unknown>;

type Methods = Record<string, MethodDef>;

export interface CallOptions {
  correlationId: string;
  /** Overrides the client's timeout for this call. */
  timeoutMs?: number;
  /**
   * "same-key-once" lets a money write be retried once with the same idempotency key; "never"
   * retries nothing, whatever the method (D-164: order-booking's link mints).
   */
  retry?: RetryChoice;
}

export type RpcClient<M extends Methods, K extends keyof M & string> = {
  readonly [N in K]: (
    input: z.input<M[N]["input"]>,
    options: CallOptions,
  ) => Promise<z.output<M[N]["output"]>>;
};

export interface ClientOptions<K extends string> {
  /** The calling Worker. */
  caller: ServiceName;
  /** The methods this binding exposes to the caller (its named entrypoint). */
  methods: readonly K[];
  /** Per-call timeouts in ms. Defaults: reads 3 s, writes 10 s. */
  timeoutMs?: { read?: number; write?: number };
  /** Validate outputs against the contract (default true). */
  validateOutput?: boolean;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const TIMED_OUT = Symbol("timed out");

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** May `caller` call `def` directly? */
export function mayCall(caller: ServiceName, def: MethodDef): boolean {
  return def.callers.includes(caller) || (caller === "api-gateway" && def.web !== undefined);
}

/** The paths of the fields that failed, never their values. */
const failedPaths = (error: z.ZodError): string[] =>
  error.issues.map((issue) => issue.path.map(String).join(".") || "(input)");

export function createRpcClient<M extends Methods, const K extends keyof M & string>(
  methods: M,
  stub: RpcStub,
  options: ClientOptions<K>,
): RpcClient<M, K> {
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const validateOutput = options.validateOutput ?? true;
  const client: Record<string, unknown> = {};

  for (const name of options.methods) {
    const def = methods[name];
    if (def === undefined) throw new Error(`Unknown method: ${name}`);
    if (!mayCall(options.caller, def)) {
      throw new Error(`${options.caller} may not call ${def.id} (its caller table)`);
    }
    client[name] = (input: unknown, call: CallOptions) =>
      invoke(def, name, input, call, { stub, sleep, random, validateOutput, options });
  }
  return client as RpcClient<M, K>;
}

interface Runtime<K extends string> {
  stub: RpcStub;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  validateOutput: boolean;
  options: ClientOptions<K>;
}

async function invoke<K extends string>(
  def: MethodDef,
  name: string,
  input: unknown,
  call: CallOptions,
  runtime: Runtime<K>,
): Promise<unknown> {
  const parsed = def.input.safeParse(input);
  if (!parsed.success) {
    throw withFields(new RpcError(def.id, "VALIDATION_FAILED", 400), failedPaths(parsed.error));
  }
  const meta = RpcMeta.safeParse({ correlationId: call.correlationId });
  if (!meta.success) throw new RpcError(def.id, "VALIDATION_FAILED", 400);

  const data = parsed.data as Record<string, unknown>;
  const idempotencyKey =
    def.idempotency === "key" && typeof data["idempotencyKey"] === "string"
      ? data["idempotencyKey"]
      : undefined;
  const timeoutMs =
    call.timeoutMs ??
    (def.kind === "read"
      ? (runtime.options.timeoutMs?.read ?? 3_000)
      : (runtime.options.timeoutMs?.write ?? 10_000));
  const { retries } = retryPolicy(def, call.retry);

  let failure: Failure = { kind: "transport" };
  // Set once any try may have reached the service without an answer coming back.
  let uncertain = false;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await runtime.sleep(backoffMs(attempt - 1, runtime.random));
    const outcome = await attemptOnce(runtime.stub, name, data, meta.data, timeoutMs);
    if (outcome.ok) {
      return checkOutput(def, outcome.value, runtime.validateOutput, idempotencyKey);
    }
    failure = outcome.failure;
    if (failure.kind !== "remote") uncertain = true;
    if (!isRetryable(failure)) break;
  }

  if (def.kind === "read") {
    if (failure.kind === "remote") throw new RpcError(def.id, failure.code, failure.status);
    // A read that never got an answer is simply unavailable.
    throw new RpcError(def.id, "UNAVAILABLE", 503);
  }
  // A write: a refusal the contract declares is final. Not when it may have happened anyway:
  // UNAVAILABLE after an earlier try that may have gone through, INTERNAL_ERROR (the service broke
  // part-way), or a code the contract does not declare (a leaked driver error, for example).
  if (failure.kind === "remote" && isDefiniteRefusal(def, failure.code, uncertain)) {
    throw new RpcError(def.id, failure.code, failure.status);
  }
  throw new RpcOutcomeUnknownError(def.id, idempotencyKey);
}

function isDefiniteRefusal(def: MethodDef, code: string, uncertain: boolean): boolean {
  if (code === "INTERNAL_ERROR") return false;
  if (code === "UNAVAILABLE") return !uncertain;
  return (def.errors as readonly string[]).includes(code) || ANY_SERVICE_CODES.includes(code);
}

type Outcome = { ok: true; value: unknown } | { ok: false; failure: Failure };

async function attemptOnce(
  stub: RpcStub,
  name: string,
  input: unknown,
  meta: RpcMeta,
  timeoutMs: number,
): Promise<Outcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      resolve(TIMED_OUT);
    }, timeoutMs);
  });
  try {
    const value = await Promise.race([
      // Called as a property of the binding: on a real service binding the properties are remote
      // paths, not Functions, so `.call` / `.apply` on them fail (test/rpc.workers.test.ts).
      Promise.resolve().then(() => stub[name]?.(input, meta)),
      timeout,
    ]);
    if (value === TIMED_OUT) return { ok: false, failure: { kind: "timeout" } };
    return { ok: true, value };
  } catch (error) {
    const remote = remoteCode(error);
    return {
      ok: false,
      failure: remote === undefined ? { kind: "transport" } : { kind: "remote", ...remote },
    };
  } finally {
    clearTimeout(timer);
  }
}

function checkOutput(
  def: MethodDef,
  value: unknown,
  validate: boolean,
  idempotencyKey: string | undefined,
): unknown {
  if (!validate) return value;
  const parsed = def.output.safeParse(value);
  if (parsed.success) return parsed.data;
  // The service answered with something its contract does not allow: a bug, never data to use.
  // A write did happen, though, so it is not reported as a failure.
  if (def.kind === "write") throw new RpcOutcomeUnknownError(def.id, idempotencyKey);
  throw withFields(new RpcError(def.id, "INTERNAL_ERROR", 500), failedPaths(parsed.error));
}

/** Adds the failing field paths (never values) to an error. */
function withFields(error: RpcError, fields: string[]): RpcError {
  Object.defineProperty(error, "fields", { value: fields, enumerable: true });
  return error;
}
