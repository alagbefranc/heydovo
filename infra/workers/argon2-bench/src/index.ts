/**
 * argon2-bench (D-082 item 1): measures @phi-ag/argon2 0.6.4 on staging at the parameters the PIN
 * will use (docs/ALGORITHMS.md §7: m=19456 KiB, t=2, p=1), so the owner can give it the final OK
 * (about 150 ms of CPU or less per hash, no memory-limit errors).
 *
 * Throwaway, and built to be harmless while it lives:
 * - no bindings and no real pepper: the PINs and the pepper below are made up;
 * - no request input: every request does the same fixed work, whatever it sends;
 * - locked: without the day's token (`BENCH_TOKEN`, a Worker secret set by deploy-staging.yml),
 *   every request gets 404, and with no token set at all the Worker answers 404 to everything;
 * - CPU time is read from Workers Logs, never timed here (a Worker's clock does not advance
 *   during CPU work).
 */
import Argon2, { Argon2Type, Argon2Version } from "@phi-ag/argon2";
import argon2Wasm from "@phi-ag/argon2/argon2.wasm";

export interface Env {
  BENCH_TOKEN?: string;
}

/** The parameters the PIN hash will use (docs/ALGORITHMS.md §7). */
export const PARAMS = {
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
  hashLength: 32,
  type: Argon2Type.Argon2id,
  version: Argon2Version.Version13,
} as const;

/**
 * The stored regression vector (D-082 item 2): the reference argon2 C implementation (run through
 * argon2-cffi), Node's crypto.argon2Sync and @noble/hashes, written separately, all give this
 * output for these inputs. A made-up PIN.
 */
export const VECTOR = {
  pin: "482913",
  salt: "0123456789abcdef", // the 16 ASCII characters, not read as hex
  hex: "050c1c8d6173440235435e8f0e3e794bf41069966a6fa2fb95d2a2b220f61d52",
} as const;

/** Made up for the benchmark: never a customer's PIN, never the real pepper. */
const FAKE_PINS = ["730164", "295837"] as const;
const FAKE_PEPPER = "argon2-bench: not a real pepper";

/** One request: the vector, then each fake PIN the way a PIN is stored (HMAC with the pepper first). */
export const HASHES_PER_REQUEST = 1 + FAKE_PINS.length;

const TOKEN_HEADER = "x-bench-token";
const MIN_TOKEN_LENGTH = 32;
const encoder = new TextEncoder();

let instance: WebAssembly.Instance | undefined;
let argon2: Argon2 | undefined;
/**
 * Which isolate answered, and how many runs it has served: to tell cold runs from warm ones. Set on
 * the first request: Cloudflare refuses an upload that generates random values at global scope.
 */
let isolateId: string | undefined;
let runsInIsolate = 0;

/**
 * One instance per isolate, so later requests measure hashing, not WebAssembly start-up. Hashing is
 * synchronous, so requests in one isolate take turns and share its ~19 MiB; production must keep
 * one instance per isolate the same way.
 */
async function getArgon2(): Promise<Argon2> {
  instance ??= await WebAssembly.instantiate(argon2Wasm, {});
  argon2 ??= new Argon2(instance);
  return argon2;
}

/** The WebAssembly memory's size in bytes (it grows to fit one hash and never shrinks). */
function wasmMemoryBytes(): number {
  const memory = instance?.exports["memory"];
  return memory instanceof WebAssembly.Memory ? memory.buffer.byteLength : 0;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The pepper step of docs/ALGORITHMS.md §7, with the made-up pepper. */
async function peppered(pin: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(FAKE_PEPPER),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(pin))));
}

/** Constant time; refuses a missing or short configured token. */
export function tokenMatches(configured: string | undefined, given: string | null): boolean {
  if (configured === undefined || configured.length < MIN_TOKEN_LENGTH || given === null) {
    return false;
  }
  const a = encoder.encode(configured);
  const b = encoder.encode(given);
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

/** The fixed work of one request. */
export async function runBenchmark(): Promise<{
  hashes: number;
  vectorMatches: boolean;
  isolate: string;
  runInIsolate: number;
  wasmMemoryBytes: number;
}> {
  const a = await getArgon2();
  isolateId ??= crypto.randomUUID().slice(0, 8);
  runsInIsolate += 1;
  const vector = a.hash(VECTOR.pin, { ...PARAMS, salt: encoder.encode(VECTOR.salt) });
  for (const [i, pin] of FAKE_PINS.entries()) {
    a.hash(await peppered(pin), { ...PARAMS, salt: encoder.encode(`bench-salt-${i}-0000`) });
  }
  return {
    hashes: HASHES_PER_REQUEST,
    vectorMatches: toHex(vector.hash) === VECTOR.hex,
    isolate: isolateId,
    runInIsolate: runsInIsolate,
    wasmMemoryBytes: wasmMemoryBytes(),
  };
}

const notFound = (): Response => new Response("Not found", { status: 404 });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.pathname !== "/run") return notFound();
    if (!tokenMatches(env.BENCH_TOKEN, request.headers.get(TOKEN_HEADER))) return notFound();
    try {
      const result = await runBenchmark();
      // A marker in Workers Logs, so real runs stand apart from token-less 404s beside their CPU
      // time. No timing: a Worker's clock does not advance during CPU work.
      // eslint-disable-next-line no-console -- the benchmark's one log line, read by the owner
      console.log(JSON.stringify({ event: "argon2_bench_run", ...result }));
      return Response.json({ ok: true, ...result });
    } catch (error) {
      // A memory-limit error is what the benchmark looks for; the message names no secret.
      const message = error instanceof Error ? error.message : "unknown error";
      return Response.json({ ok: false, error: message }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
