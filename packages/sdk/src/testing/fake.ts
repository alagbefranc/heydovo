import { ERROR_CODES, RpcMeta } from "@heydovo/contracts";
import type { KnownErrorCode, MethodDef } from "@heydovo/contracts";
import type { z } from "zod";

import { ANY_SERVICE_CODES, remoteCode } from "../errors";
import type { RpcStub } from "../rpc/client";

/**
 * A typed fake of a service binding, for tests only (never bundled into a deployed Worker: import
 * it from `@heydovo/sdk/testing`). It behaves like the real service at the contract level, so a
 * step can be built before the service it calls exists (docs/BUILD_PLAN.md):
 * - inputs and outputs are validated against packages/contracts, so a fake cannot drift;
 * - a thrown code must be one the method declares (or one any service may return);
 * - `idempotency: "key"` writes replay their first answer, and the same key with a different input
 *   is IDEMPOTENCY_KEY_REUSED;
 * - errors look like they do after Workers RPC: name, message, code and status only;
 * - a method with no handler throws, so a test never gets invented data;
 * - `failNext` injects a timeout, a broken connection or a code.
 */

type Methods = Record<string, MethodDef>;

export type Handlers<M extends Methods> = {
  [N in keyof M]?: (
    input: z.output<M[N]["input"]>,
    meta: RpcMeta,
  ) => z.input<M[N]["output"]> | Promise<z.input<M[N]["output"]>>;
};

/**
 * - "timeout": the call hangs and never reaches the handler.
 * - "answer_lost": the handler runs (and its answer is stored for the idempotency key), then the
 *   call hangs: it happened, but the caller never hears so.
 * - "transport": the connection breaks before the handler runs.
 * - { code }: the service refuses with that code.
 */
export type InjectedFailure = "timeout" | "answer_lost" | "transport" | { code: KnownErrorCode };

export interface FakeCall {
  method: string;
  input: unknown;
  correlationId: string;
}

export interface Fake<M extends Methods> {
  /** Pass this where the binding goes. */
  readonly stub: RpcStub;
  /** Every call that reached the fake, in order. */
  readonly calls: readonly FakeCall[];
  /** The next call to `method` fails this way (once). Several calls queue up in order. */
  failNext(method: keyof M & string, failure: InjectedFailure): void;
}

/**
 * A mistake in the test's fake (no handler, an undeclared code, an output that breaks the
 * contract). It carries its own code so a client reports it as such, not as an outage.
 */
function misconfigured(message: string): Error {
  const error = new Error(message);
  Object.assign(error, { code: "FAKE_MISCONFIGURED", status: 500 });
  return error;
}

/** An error as it reaches the caller after Workers RPC: no class, only these own properties. */
export function fakeError(code: KnownErrorCode): Error {
  const error = new Error(code);
  Object.assign(error, { code, status: ERROR_CODES[code] });
  return error;
}

/** Same JSON whatever the key order, to compare two inputs sent with the same key. */
function fingerprint(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : inner,
  );
}

type Stored = { fingerprint: string } & (
  { ok: true; value: unknown } | { ok: false; error: Error }
);

export function createFake<M extends Methods>(methods: M, handlers: Handlers<M>): Fake<M> {
  const calls: FakeCall[] = [];
  const injected = new Map<string, InjectedFailure[]>();
  const replies = new Map<string, Stored>();
  const stub: RpcStub = {};

  for (const [name, def] of Object.entries(methods)) {
    stub[name] = async (input: unknown, meta: RpcMeta) => {
      const parsedMeta = RpcMeta.safeParse(meta);
      if (!parsedMeta.success) throw fakeError("VALIDATION_FAILED");
      calls.push({ method: name, input, correlationId: parsedMeta.data.correlationId });

      const failure = injected.get(name)?.shift();
      if (failure === "timeout") return new Promise<never>(() => undefined);
      if (failure === "transport") throw new Error("connection lost");
      if (failure !== undefined && failure !== "answer_lost") throw fakeError(failure.code);
      const loseAnswer = failure === "answer_lost";

      const parsed = def.input.safeParse(input);
      if (!parsed.success) throw fakeError("VALIDATION_FAILED");
      const data = parsed.data as Record<string, unknown>;

      const key =
        def.idempotency === "key" && typeof data["idempotencyKey"] === "string"
          ? `${name}:${data["idempotencyKey"]}`
          : undefined;
      const print = fingerprint(data);
      if (key !== undefined) {
        const stored = replies.get(key);
        if (stored !== undefined) {
          if (stored.fingerprint !== print) throw fakeError("IDEMPOTENCY_KEY_REUSED");
          if (stored.ok) return structuredClone(stored.value);
          throw stored.error;
        }
      }

      // The registry is walked by name here, so the per-method types are widened on purpose.
      const handler = handlers[name as keyof M] as
        ((input: unknown, meta: RpcMeta) => unknown) | undefined;
      if (handler === undefined) throw misconfigured(`No fake handler for ${def.id}`);

      let value: unknown;
      try {
        value = await handler(parsed.data, parsedMeta.data);
      } catch (error) {
        const remote = remoteCode(error);
        if (remote === undefined) throw error;
        if (
          !def.errors.includes(remote.code as KnownErrorCode) &&
          !ANY_SERVICE_CODES.includes(remote.code)
        ) {
          // A test bug, reported without the original error on purpose: it can hold the input.
          throw misconfigured(
            `${def.id} threw ${remote.code}, which its contract does not declare`,
          );
        }
        const stripped = new Error(remote.code);
        Object.assign(stripped, remote);
        // A transient failure is never kept against the key: a retry runs again, as a real service's would.
        const transient = remote.code === "UNAVAILABLE" || remote.code === "INTERNAL_ERROR";
        if (key !== undefined && !transient) {
          replies.set(key, { fingerprint: print, ok: false, error: stripped });
        }
        throw stripped;
      }

      const output = def.output.safeParse(value);
      if (!output.success) throw misconfigured(`${def.id}: the fake's output breaks the contract`);
      if (key !== undefined) replies.set(key, { fingerprint: print, ok: true, value: output.data });
      if (loseAnswer) return new Promise<never>(() => undefined);
      return structuredClone(output.data);
    };
  }

  return {
    stub,
    calls,
    failNext(method, failure) {
      injected.set(method, [...(injected.get(method) ?? []), failure]);
    },
  };
}
