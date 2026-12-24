import { ERROR_CODES, messagingGatewayMethods, RpcMeta } from "@heydovo/contracts";
import type { Locale } from "@heydovo/contracts";
import type { z } from "zod";

import { AppError } from "./lib/errors";
import { uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";
import { maskOutbound, REDACTED } from "./mask-outbound";
import { recordStop } from "./outbound";
import type { OutboundStatus, SendResult, Store } from "./store";
import type { Sender } from "./telnyx-send";
import { phoneHash } from "./webhook";

/**
 * `sendOneTimeCode` (packages/contracts, auth-security only; D-142 item 1): texts a one-time code
 * auth-security made. auth-security generates, stores (hashed) and verifies the code; this service
 * only delivers it, in one fixed text per language whose only variable is the code (no free text).
 * - **Path**: the RCS send with SMS fallback (src/telnyx-send.ts `rcs`; plain SMS while no RCS agent
 *   is approved), never WhatsApp or a template. Essential: sent to an opted-out number too, so
 *   Telnyx decides; its STOP refusal records the opt-out as a `message.send` would (src/outbound.ts).
 * - **One send per key**: claimed in `messaging.outbound_messages` (the same statements as
 *   `message.send`) under `otp:` + SHA-256 of the number and auth-security's key, so the key is
 *   scoped to the number (as auth-security's own is) and never meets a `message.send` key. A repeat
 *   of a sent key answers `sent` and sends nothing; one Telnyx did not take (429, 503) is released,
 *   so the same key may try again; no answer is `unknown`, never sent again.
 * - **The code** is never stored, logged, queued or put in an event: the stored copy is masked
 *   (src/mask-outbound.ts hides any run of digits), logs hold the outcome and the purpose only.
 * - **Our own numbers** are refused (`provider_refused`) before anything is stored or sent.
 * - **Receipts**: Telnyx's receipts update the row like any send, so `message.delivered` or
 *   `message.failed` may be published with this row's id, which no producer knows (consumers match
 *   their own message ids).
 */

const def = messagingGatewayMethods.sendOneTimeCode;
type Input = z.output<typeof def.input>;
type Output = z.output<typeof def.output>;
type Refusal = Extract<Output, { status: "refused" }>["reason"];

/** The fixed texts (D-142 item 1). The code is typed only on our page, never in chat (D-075). */
const TEXT: Record<Locale, (code: string) => string> = {
  en: (code) =>
    `Dovo: your Hey Dovo code is ${code}. Enter it only on the Hey Dovo page you have open. Never share it, not even with Dovo in chat.`,
  fr: (code) =>
    `Dovo : votre code Hey Dovo est ${code}. Saisissez-le uniquement sur la page Hey Dovo que vous avez ouverte. Ne le partagez jamais, pas même avec Dovo dans la conversation.`,
};

/** An earlier call's send, by its stored status. */
const REPEAT: Partial<Record<OutboundStatus, Output>> = {
  sent: { status: "sent" },
  delivered: { status: "sent" },
  unconfirmed: { status: "sent" },
  sending: { status: "refused", reason: "in_flight" },
  unknown: { status: "refused", reason: "send_unknown" },
};

export interface OtpDeps {
  store: Store;
  sender: Sender;
  /** `OPT_OUT_HASH_KEY`: the opt-out record of a STOP refusal. */
  optOutKey: string;
  now: () => number;
  log: Logger;
  /** Dovo's own numbers (src/config.ts `ownNumbers`): no code is texted to one. */
  ownNumbers: readonly string[];
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sendOneTimeCode(
  deps: OtpDeps,
  input: Input,
  correlationId: string,
): Promise<Output> {
  const { log } = deps;
  const to = input.phoneE164;
  const text = TEXT[input.locale](input.code);
  const at = new Date(deps.now());
  const key = `otp:${await sha256Hex(`${to}\n${input.idempotencyKey}`)}`;
  const row = {
    id: uuidv7(at.getTime()),
    idempotencyKey: key,
    toE164: to,
    priority: "high" as const,
    // Built without the code, then masked too: never the code, whatever the wording.
    textRedacted: maskOutbound(TEXT[input.locale](REDACTED)),
    createdAt: at,
  };
  const token = crypto.randomUUID();
  const done = (outcome: string, out: Output): Output => {
    log.info("otp_send", { outcome, purpose: input.purpose });
    return out;
  };
  const refused = (reason: Refusal): Output => ({ status: "refused", reason });
  if (deps.ownNumbers.includes(to)) return done("own_number", refused("provider_refused"));

  const claimed = await deps.store.tx(async (tx) => {
    const id = await tx.claimSend(row, at, token);
    return id !== undefined ? { id } : { status: await tx.sendStatus(key) };
  });
  if (!("id" in claimed)) {
    const status = claimed.status;
    return done("repeat", (status && REPEAT[status]) ?? refused("not_sent"));
  }
  const id = claimed.id;

  const outcome = await deps.sender.rcs({ to, text });
  if (!outcome.ok && outcome.transient) {
    await deps.store
      .tx((tx) => tx.releaseSend(id, token))
      .catch((error: unknown) => {
        // Still held: a retry gets in_flight, then the sweep ends it; never sent twice.
        log.error("otp_release_failed", { errorType: (error as Error).name });
      });
    return done("provider_unavailable", refused("provider_unavailable"));
  }
  const finished = new Date(deps.now());
  const result: SendResult = outcome.ok
    ? {
        status: "sent",
        channelRequested: "rcs",
        channelDelivered: outcome.channel,
        providerMessageId: outcome.providerMessageId,
        at: finished,
      }
    : {
        status: outcome.ambiguous === true ? "unknown" : "failed",
        channelRequested: "rcs",
        error:
          outcome.stop === true
            ? "opted_out"
            : outcome.ambiguous === true
              ? "send_unknown"
              : `telnyx_${outcome.code}`,
        at: finished,
      };
  const hash = !outcome.ok && outcome.stop === true ? await phoneHash(deps.optOutKey, to) : "";
  try {
    await deps.store.tx(async (tx) => {
      await tx.finishSend(id, token, result);
      if (hash !== "") await recordStop(tx, { hash, to, id, correlationId, now: deps.now });
    });
  } catch (error) {
    // What Telnyx did stands: a code it took is on its way, a refusal is still a refusal (the
    // sweep ends the row `unknown`; a STOP opt-out not recorded here is recorded at the next one).
    log.error("otp_record_failed", { errorType: (error as Error).name });
  }
  if (outcome.ok) return done("sent", { status: "sent" });
  const reason: Refusal =
    outcome.stop === true
      ? "opted_out"
      : outcome.ambiguous === true
        ? "send_unknown"
        : "provider_refused";
  log.warn("otp_send_failed", { providerCode: outcome.code });
  return done(reason, refused(reason));
}

const fail = (code: "VALIDATION_FAILED" | "UNAVAILABLE", message: string) =>
  new AppError(code, ERROR_CODES[code], message);

/**
 * The RPC call as packages/sdk sends it, `(input, meta)`, both checked against the contract
 * (VALIDATION_FAILED). Without a valid config, or when the database fails before the send,
 * UNAVAILABLE: nothing is sent.
 */
export async function otpRpc(
  input: unknown,
  meta: unknown,
  deps: (correlationId: string) => OtpDeps | undefined,
): Promise<Output> {
  const parsedMeta = RpcMeta.safeParse(meta);
  const parsed = def.input.safeParse(input);
  if (!parsedMeta.success || !parsed.success) throw fail("VALIDATION_FAILED", "Invalid request");
  const correlationId = parsedMeta.data.correlationId;
  const d = deps(correlationId);
  if (d === undefined) throw fail("UNAVAILABLE", "Unavailable");
  try {
    return await sendOneTimeCode(d, parsed.data, correlationId);
  } catch (error) {
    d.log.error("otp_unavailable", { errorType: (error as Error).name });
    throw fail("UNAVAILABLE", "Unavailable");
  }
}
