import { WorkerEntrypoint } from "cloudflare:workers";
import { AUTH_AGENT_ENTRYPOINT, SETTINGS_DEFAULTS } from "@heydovo/contracts";
import type { RpcStub } from "@heydovo/sdk";

import { Config } from "./config";
import {
  hyperdriveConnect,
  withSystemActor,
  postgresEmailStore,
  postgresPasskeyStore,
  postgresPinStore,
  postgresSetupEmailStore,
  postgresStore,
  postgresVendorStore,
  postgresVendorSync,
} from "./db";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import { createLiveSessionCheck, unconfiguredLiveSessions } from "./live-session";
import type { LiveSessionCheck } from "./live-session";
import { otpSenderFrom } from "./messaging-gateway";
import { publish } from "./publisher";
import { noOtpSender, otpHasherFrom } from "./otp";
import { pinHasherFromConfig } from "./pin-hash";
import { noResetChecks } from "./pins";
import { issueRegistrationTicket, passkeyLinkSource, withPasskeyFactor } from "./passkeys";
import { noUserProfiles, pinStateFromTable, vendorStatusFromCache } from "./sources";
import { createSessionVerifier } from "./supabase-jwt";
import type { SessionVerifier } from "./supabase-jwt";
import { emailAddressesFrom, phoneHoldersFrom, userProfilesFrom } from "./user-service";
import { emailCodeSenderFrom, emailConfirmSenderFrom } from "./notification-service";
import { emailHasherFromConfig } from "./email-hash";
import { consumeVendorEvents, handleVendorEvent } from "./vendor-sync";

/**
 * auth-security-service, step 6 slices 1, 1b, 2, 3, 4 and 5 (D-082 to D-088): `resolveLink`, the
 * three session checks (with the live-session check, the staff idle limit and the vendor selector),
 * `listBlocks`, the PIN (`setPin`, `verifyPin`), link creation, one-time codes, freezes and lifts,
 * and staff approvals. services/auth-security-service/CLAUDE.md, "Built (step 6, slice 1)",
 * "slice 1b", "slice 2", "slice 3" and "slice 4".
 *
 * One named entrypoint per caller group (docs/AUTH.md §6; packages/contracts WEB_ENTRYPOINT;
 * infra/bindings/allow-list.json), each exposing only its own methods and built by composition
 * (RPC exposes inherited methods, so no entrypoint extends another):
 * - SecurePagesApi (api-gateway for secure-pages): resolveLink, setPin, verifyPin, startOtp,
 *   verifyOtp, freeze, unfreeze, useVendorActionLink (slice 5, internal: the gateway's), the passkey
 *   and emailed-code methods (slice 6), addEmail and confirmEmail (slice 6 part 3b-1),
 *   verifyVaultPin (D-156)
 * - VendorPortalApi (api-gateway for the vendor portal): verifyVendorSession, verifyApplicantSession
 * - AdminPortalApi (api-gateway for the admin portal): verifyStaffSession, listBlocks, liftBlock,
 *   approveStaffAction
 * - WalletApi (wallet-payments-service): redeemApproval, redeemStaffApprovals, createSecureLink
 *   (topup, pay_link, vault), redeemVaultPass and getVaultChangeState (D-156)
 * - OrderBookingApi (order-booking-service): getSpendAllowance, createSecureLink (pin_approve, track,
 *   final_price, late_cancel), consumeSecureLinks (D-169 M2), createVendorActionLink (ready)
 * - AgentApi (agent-orchestrator, D-128 item 2; packages/contracts AUTH_AGENT_ENTRYPOINT):
 *   createSecureLink (setup, pin_reset, not_me, unfreeze, factor only), getCommandPolicy,
 *   recordCommandSignal, issueActionCode, verifyActionCode
 * The other callers of createSecureLink, startOtp and verifyOtp (notification-service,
 * mcp-connector-service, vendor-service) need a new guarded entrypoint each, which the owner
 * approves first: until then those methods are built and on no entrypoint. The same holds for
 * slice 5's vendor-service pause link and notification-service's issueActionCode.
 * The default export answers `GET /health` only and has no RPC methods; the Worker has no route.
 */

let verifierCache: { key: string; verifier: SessionVerifier } | undefined;

/** One verifier per isolate, so its key cache lives as long as the isolate does. */
function verifierFor(supabaseUrl: string, jwksUrl: string): SessionVerifier {
  const key = `${supabaseUrl} ${jwksUrl}`;
  if (verifierCache?.key !== key) {
    verifierCache = {
      key,
      verifier: createSessionVerifier({
        supabaseUrl,
        jwksUrl,
        fetch: (input, init) => fetch(input, init),
        now: () => Date.now(),
      }),
    };
  }
  return verifierCache.verifier;
}

let liveCache: { key: string; check: LiveSessionCheck } | undefined;

/** One live-session check per isolate, so its 30-second cache lives as long as the isolate does. */
function liveSessionsFor(supabaseUrl: string, publishableKey: string): LiveSessionCheck {
  const key = `${supabaseUrl} ${publishableKey}`;
  if (liveCache?.key !== key) {
    liveCache = {
      key,
      check: createLiveSessionCheck({
        supabaseUrl,
        publishableKey,
        fetch: (input, init) => fetch(input, init),
        now: () => Date.now(),
      }),
    };
  }
  return liveCache.check;
}

/** user-service's binding, once it exists (step 7); until then no binding is declared. */
function userServiceOf(env: Env): RpcStub | undefined {
  const binding = (env as unknown as Record<string, unknown>)["USER_SERVICE"];
  return binding !== null && typeof binding === "object" ? (binding as RpcStub) : undefined;
}

/**
 * notification-service's `AuthSecurityEmailApi` binding (D-094 item 4), once that Worker exists
 * (its own step); until then none is declared and the emailed-code methods answer UNAVAILABLE.
 */
function notificationServiceOf(env: Env): RpcStub | undefined {
  const binding = (env as unknown as Record<string, unknown>)["NOTIFICATION_SERVICE"];
  return binding !== null && typeof binding === "object" ? (binding as RpcStub) : undefined;
}

/** messaging-gateway's `AuthSecurityCodeApi` binding (D-142 item 1): texts the one-time code. */
function messagingCodeOf(env: Env): RpcStub | undefined {
  const binding = (env as unknown as Record<string, unknown>)["MESSAGING_CODE"];
  return binding !== null && typeof binding === "object" ? (binding as RpcStub) : undefined;
}

const handlersCache = new WeakMap<object, Handlers>();

function handlersFor(env: Env): Handlers {
  const cached = handlersCache.get(env);
  if (cached !== undefined) return cached;
  const config = loadEnv(
    Config,
    env,
    createLogger({ service: serviceNameOf(env), correlationId: uuidv7() }),
  );
  const userService = userServiceOf(env);
  const connect = hyperdriveConnect(env.HYPERDRIVE);
  const store = postgresStore(connect);
  const pinStore = postgresPinStore(connect);
  const passkeys = postgresPasskeyStore(connect);
  const emails = postgresEmailStore(connect);
  const notificationService = notificationServiceOf(env);
  const messagingCode = messagingCodeOf(env);
  // Without the secure pages' origin and host the passkey methods answer UNAVAILABLE, no passkey
  // counts, and setPin answers no registration ticket.
  const webauthn =
    config.WEBAUTHN_ORIGIN === undefined || config.WEBAUTHN_RP_ID === undefined
      ? undefined
      : { origin: config.WEBAUTHN_ORIGIN, rpId: config.WEBAUTHN_RP_ID };
  const handlers = createHandlers({
    verifier: verifierFor(config.SUPABASE_URL, config.SUPABASE_JWKS_URL),
    // Without the publishable key only the session checks fail (UNAVAILABLE, logged at error).
    liveSessions:
      config.SUPABASE_PUBLISHABLE_KEY === undefined
        ? unconfiguredLiveSessions
        : liveSessionsFor(config.SUPABASE_URL, config.SUPABASE_PUBLISHABLE_KEY),
    store,
    vendorStatuses: vendorStatusFromCache(store),
    pinStates: pinStateFromTable(pinStore),
    pinStore,
    // Slice 5: vendor action links, action records, command signals.
    vendorActions: postgresVendorStore(connect),
    // Without a pepper only the PIN methods that hash answer UNAVAILABLE (logged at error).
    pinHasher: pinHasherFromConfig(config),
    // The reset's second factor: the pass from a passkey check on the link (slice 6, D-081 C3,
    // D-093), or without a passkey the pass of an emailed code with the texted code (D-094). The
    // SIM-change lookup (step 8) is not built. Without either factor no PIN is set (D-076).
    resetChecks: withPasskeyFactor(noResetChecks, passkeys, webauthn, emails),
    passkeys,
    // Slice 6 part 2: the emailed code (D-094). Without notification-service's binding it answers
    // UNAVAILABLE (fail closed); the email factor still decides unfreezing and resets.
    emails,
    emailSender:
      notificationService === undefined ? undefined : emailCodeSenderFrom(notificationService),
    webauthn,
    passkeyLinks: passkeyLinkSource({ passkeys, webauthn }),
    registrationTickets: (userId, linkId, resumed) =>
      issueRegistrationTicket(
        { passkeys, webauthn, emails, now: () => Date.now() },
        userId,
        linkId,
        { resumed: resumed !== undefined, limited: resumed?.limited },
      ),
    // The settings KV is not bound to this service yet: the contract's defaults [stand-in].
    pinSettings: SETTINGS_DEFAULTS,
    // The refund threshold and the per-staff daily cap (D-026), from the same defaults [stand-in].
    staffApprovalSettings: SETTINGS_DEFAULTS,
    otpSettings: SETTINGS_DEFAULTS.otp,
    linkTtl: SETTINGS_DEFAULTS.linkTtl,
    // Without OTP_PEPPER only the one-time code methods answer UNAVAILABLE (logged at error).
    otpHasher: otpHasherFrom(config.OTP_PEPPER),
    // messaging-gateway's sendOneTimeCode (D-142 item 1); without the binding startOtp answers
    // UNAVAILABLE before writing anything.
    otpSender: messagingCode === undefined ? noOtpSender : otpSenderFrom(messagingCode),
    linkBaseUrl: config.SECURE_LINK_BASE_URL,
    // Slice 6 part 3b-1: the setup page's email (D-096 items 1, 2 and 7). Without the address key,
    // user-service's or notification-service's binding, addEmail and confirmEmail answer UNAVAILABLE.
    setupEmails: postgresSetupEmailStore(connect),
    emailHasher: emailHasherFromConfig(config),
    emailAddresses: userService === undefined ? undefined : emailAddressesFrom(userService),
    emailConfirmSender:
      notificationService === undefined ? undefined : emailConfirmSenderFrom(notificationService),
    profiles: userService === undefined ? noUserProfiles : userProfilesFrom(userService),
    phoneHolders: userService === undefined ? undefined : phoneHoldersFrom(userService),
    now: () => Date.now(),
    logger: (correlationId) =>
      createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL }),
  });
  handlersCache.set(env, handlers);
  return handlers;
}

/** The outbox publisher (src/publisher.ts): as the system actor, in its own transactions. */
const publishNow = (env: Env, log: ReturnType<typeof createLogger>) =>
  publish(
    {
      transaction: (fn) =>
        withSystemActor(
          hyperdriveConnect(env.HYPERDRIVE),
          (db) =>
            fn({
              query: async (text, params = []) =>
                (await db.query(text, params)).rows as Record<string, unknown>[],
            }),
          "write",
        ),
    },
    env as unknown as Record<string, unknown>,
    log,
  );

/**
 * After a method that can write an event: publish once the answer is given, never failing the
 * call (the minute's cron retries). The events leave at once (order-booking waits on
 * `pin.verified`), not at the next minute.
 */
async function written<T>(env: Env, ctx: ExecutionContext, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } finally {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    ctx.waitUntil(
      publishNow(env, log).then(
        () => undefined,
        (error: unknown) => {
          log.warn("outbox_publish_failed", { errorType: (error as Error).name });
        },
      ),
    );
  }
}

export class SecurePagesApi extends WorkerEntrypoint<Env> {
  async resolveLink(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).resolveLink(input, meta);
  }

  async setPin(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).setPin(input, meta));
  }

  async verifyPin(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).verifyPin(input, meta));
  }

  /** The Vault page's PIN (D-156 items 3, 9, 10): a one-time pass for one action. */
  async verifyVaultPin(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).verifyVaultPin(input, meta));
  }

  async startOtp(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).startOtp(input, meta);
  }

  async verifyOtp(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).verifyOtp(input, meta));
  }

  async freeze(input: unknown, meta: unknown): Promise<unknown> {
    return written(
      this.env,
      this.ctx,
      handlersFor(this.env).freeze(input, meta, (work) => {
        this.ctx.waitUntil(work);
      }),
    );
  }

  async unfreeze(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).unfreeze(input, meta));
  }

  /** Slice 6: the passkey check on the `pin_reset` and `unfreeze` pages (D-081 A3, B2). */
  async startPasskeyCheck(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).startPasskeyCheck(input, meta);
  }

  async finishPasskeyCheck(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).finishPasskeyCheck(input, meta);
  }

  /** Slice 6 part 2: the emailed code on the `pin_reset` and `unfreeze` pages (D-094). */
  async startEmailCode(input: unknown, meta: unknown): Promise<unknown> {
    // The lookup and the send run after the answer (no timing oracle, review item 4).
    return handlersFor(this.env).startEmailCode(input, meta, (work) => {
      this.ctx.waitUntil(work);
    });
  }

  async addEmail(input: unknown, meta: unknown): Promise<unknown> {
    // The confirm email is sent after the answer (the page answers the same either way).
    return written(
      this.env,
      this.ctx,
      handlersFor(this.env).addEmail(input, meta, (work) => {
        this.ctx.waitUntil(work);
      }),
    );
  }

  async confirmEmail(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).confirmEmail(input, meta));
  }

  /** Slice 6 part 3b-2: the factor page and the factor-cancel page (D-079, D-096 items 3 to 5). */
  async startFactorAdd(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).startFactorAdd(input, meta));
  }

  async removeFactor(input: unknown, meta: unknown): Promise<unknown> {
    // user-service erases a removed email's address after the answer (D-099 item 5).
    return written(
      this.env,
      this.ctx,
      handlersFor(this.env).removeFactor(input, meta, (work) => {
        this.ctx.waitUntil(work);
      }),
    );
  }

  async cancelFactor(input: unknown, meta: unknown): Promise<unknown> {
    return written(
      this.env,
      this.ctx,
      handlersFor(this.env).cancelFactor(input, meta, (work) => {
        this.ctx.waitUntil(work);
      }),
    );
  }

  async finishEmailCode(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).finishEmailCode(input, meta);
  }

  async startPasskeyRegistration(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).startPasskeyRegistration(input, meta);
  }

  async finishPasskeyRegistration(input: unknown, meta: unknown): Promise<unknown> {
    return written(
      this.env,
      this.ctx,
      handlersFor(this.env).finishPasskeyRegistration(input, meta),
    );
  }

  /**
   * Slice 5: the vendor action page's one POST (behind Turnstile at the gateway). Internal: the
   * gateway alone calls it, then calls order-booking `markReady` or vendor-service
   * `pauseLocation` with the actor it returns (D-081 A1, C10).
   */
  async useVendorActionLink(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).useVendorActionLink(input, meta);
  }
}

/** wallet-payments-service alone (D-085 item 3 and reading 3; infra/bindings/allow-list.json). */
export class WalletApi extends WorkerEntrypoint<Env> {
  async redeemApproval(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).redeemApproval(input, meta);
  }

  /** The Vault page's one-time pass, redeemed before the wallet shows or changes anything (D-156). */
  async redeemVaultPass(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).redeemVaultPass(input, meta);
  }

  /** The card-saving webhook's read: whether the Vault may still change (D-156 item 12). */
  async getVaultChangeState(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getVaultChangeState(input, meta);
  }

  /** Slice 4: staff approvals for a refund, a wallet closing or chargeback evidence (§20). */
  async redeemStaffApprovals(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).redeemStaffApprovals(input, meta);
  }

  /** `topup`, `pay_link` and `vault` (D-156 item 2). */
  async createSecureLink(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).createSecureLink("wallet-payments-service")(input, meta);
  }
}

/** order-booking-service alone (D-085 item 3 and reading 3; infra/bindings/allow-list.json). */
export class OrderBookingApi extends WorkerEntrypoint<Env> {
  async getSpendAllowance(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getSpendAllowance(input, meta);
  }

  /** `pin_approve`, `track`, and the booking pages' `final_price` and `late_cancel` (D-166). */
  async createSecureLink(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).createSecureLink("order-booking-service")(input, meta);
  }

  /** D-169 M2: a booking's answered price uses up its `final_price` links. */
  async consumeSecureLinks(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).consumeSecureLinks(input, meta);
  }

  /** Slice 5: the vendor's ready link (D-081 C10). */
  async createVendorActionLink(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).createVendorActionLink("order-booking-service")(input, meta);
  }
}

/**
 * agent-orchestrator alone (D-128 item 2; infra/bindings/allow-list.json). Nothing here takes a
 * payment, approves one or opens the Vault: createSecureLink serves only the agent's five purposes.
 */
export class AgentApi extends WorkerEntrypoint<Env> {
  async createSecureLink(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).createSecureLink(
      "agent-orchestrator",
      AUTH_AGENT_ENTRYPOINT.linkPurposes,
    )(input, meta);
  }

  async getCommandPolicy(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getCommandPolicy(input, meta);
  }

  async recordCommandSignal(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).recordCommandSignal(input, meta));
  }

  /** The action record for one staff phone and its button token (D-074, D-081 A2). */
  async issueActionCode(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).issueActionCode("agent-orchestrator")(input, meta);
  }

  async verifyActionCode(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).verifyActionCode(input, meta);
  }
}

export class VendorPortalApi extends WorkerEntrypoint<Env> {
  async verifyVendorSession(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).verifyVendorSession(input, meta);
  }

  async verifyApplicantSession(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).verifyApplicantSession(input, meta);
  }
}

export class AdminPortalApi extends WorkerEntrypoint<Env> {
  async verifyStaffSession(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).verifyStaffSession(input, meta);
  }

  async listBlocks(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).listBlocks(input, meta);
  }

  async liftBlock(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).liftBlock(input, meta));
  }

  /** Slice 4: a staff member's approval, with a fresh 2FA (§20, AUTH.md §4). */
  async approveStaffAction(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).approveStaffAction(input, meta);
  }
}

export default {
  fetch(request, env): Response {
    const correlationId = correlationIdFrom(request);
    let log = createLogger({ service: serviceNameOf(env), correlationId });
    try {
      const config = loadEnv(Config, env, log);
      log = createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
      const { pathname } = new URL(request.url);
      if (pathname !== "/health") throw notFound();
      if (request.method !== "GET") throw methodNotAllowed();
      return json(
        { status: "ok", service: config.SERVICE_NAME, environment: config.ENVIRONMENT },
        200,
        correlationId,
      );
    } catch (error) {
      const { status, body } = toErrorBody(error, correlationId);
      if (status >= 500) log.error("request failed", { error });
      return json(body, status, correlationId);
    }
  },

  /** Every minute: the outbox, for what a write's own publish missed (src/publisher.ts). */
  async scheduled(_controller, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    try {
      await publishNow(env, log);
    } catch (error) {
      log.error("outbox_publish_failed", { errorType: (error as Error).name });
    }
  },

  /** Our inbox and vendor-service's private lane (src/vendor-sync.ts, D-197): its events only from the lane. */
  async queue(batch, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    const store = postgresVendorSync(hyperdriveConnect(env.HYPERDRIVE));
    await consumeVendorEvents(
      batch.queue,
      batch.messages,
      (body) => handleVendorEvent(store, Date.now, body),
      log,
    );
  },
} satisfies ExportedHandler<Env>;
