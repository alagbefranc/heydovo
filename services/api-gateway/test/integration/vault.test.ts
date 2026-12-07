import { env } from "cloudflare:workers";
import { ERROR_CODES, WEB_API, webPath } from "@heydovo/contracts";
import type { ServiceName } from "@heydovo/contracts";
import { uuidv7 } from "@heydovo/sdk";
import { afterAll, describe, expect, inject, it } from "vitest";

import type { Integration } from "./global-setup";
import { MADE_UP } from "./made-up";
import { signed, stripeApi, stripeEvent } from "./stripe";

/**
 * The Vault through the gateway (D-156, Task 1 step 4; D-126, D-157), as the secure page will reach
 * it: requests over HTTP with the link token, a Turnstile token and the page's origin, to the
 * gateway's real Worker, which resolves the link and checks the PIN at auth-security's real Worker
 * (argon2id), then reaches the wallet's real Worker with the user the link proved; the wallet
 * redeems the page's pass at auth-security before it acts. One real Postgres, each Worker on its
 * own role. What no web route makes is seeded as the superuser, as auth-security's own real tests
 * do: the customer (user-service's row), a setup link's one-time code marked verified (texting it
 * is messaging-gateway's), and, for the tests that never reach Stripe, cards already in the Vault.
 * The links come from the services that make them (auth-security's AgentApi as agent-orchestrator,
 * its OrderBookingApi as order-booking, the wallet's AgentApi as the agent asking for the Vault).
 */

const setup: Integration = inject("integration");

type Rpc = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
interface ItEnv {
  GATEWAY: Fetcher;
  GATEWAY_TURNSTILE_REFUSES: Fetcher;
  AUTH_AGENT: Rpc;
  AUTH_ORDERS: Rpc;
  WALLET_AGENT: Rpc;
  WALLET_HTTP: Fetcher;
  DB: Fetcher;
  CAPTURE: Fetcher;
}
const bindings = env as unknown as ItEnv;

/** The secure pages' local origin (wrangler.jsonc ALLOWED_ORIGINS) and another app's. */
const ORIGIN = "http://localhost:3000";
const VENDOR_ORIGIN = "http://localhost:3001";
/** Any token passes siteverify with Cloudflare's dummy secret (Turnstile's test mode). */
const TURNSTILE_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";
const GENERIC = "The request could not be completed";
/** Made up: a PIN that passes the weak-PIN rule for the reserved fictional numbers used here. */
const PIN = "482913";
const WRONG = "590417";
const WEBHOOK_SECRET = MADE_UP.stripeWebhookSecret;

const meta = () => ({ correlationId: uuidv7() });
const key = () => `it-${uuidv7()}`;
const plain = (uuid: string) => uuid.replaceAll("-", "");
const tokenOf = (url: string) => url.slice(url.indexOf("/l/") + "/l/".length);

/**
 * Every secret or personal value the tests handle, none of which may reach a log: link tokens,
 * passes, setup secrets and phone numbers as they are added; the made-up webhook secrets and
 * peppers, the database passwords and the Stripe test key from the start. Compared as booleans, so
 * a failure never prints one. The PINs are matched as numbers on their own (any quoting).
 */
const secrets: string[] = Object.values(MADE_UP);
if (setup.skip === undefined) {
  for (const url of [setup.authDb, setup.walletDb, setup.userDb]) {
    secrets.push(new URL(url).password);
  }
  secrets.push(setup.superPassword);
  if (setup.stripe.skip === undefined) secrets.push(setup.stripe.key);
}
const PINS = [PIN, WRONG].map((pin) => new RegExp(`(?<![0-9A-Za-z])${pin}(?![0-9A-Za-z])`));

/** No secret, phone or PIN in what the Workers printed. */
function expectNoSecretIn(out: string): void {
  secrets.forEach((secret, i) => {
    expect(out.includes(secret), `secret #${String(i)} reached a log`).toBe(false);
  });
  PINS.forEach((pin, i) => {
    expect(pin.test(out), `PIN #${String(i)} reached a log`).toBe(false);
  });
}

async function sql(text: string, vars: Record<string, string> = {}): Promise<string> {
  const response = await bindings.DB.fetch("http://db/", {
    method: "POST",
    body: JSON.stringify({ sql: text, vars }),
  });
  const body = await response.text();
  if (response.status !== 200) throw new Error(`psql failed: ${body}`);
  return (JSON.parse(body) as { out: string }).out;
}

async function rows<T>(text: string, vars: Record<string, string> = {}): Promise<T[]> {
  const out = await sql(`select coalesce(json_agg(q), '[]'::json) from (${text}) q;`, vars);
  return JSON.parse(out.trim()) as T[];
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
  /** The gateway's `x-correlation-id`, on every one of its log lines for this request. */
  correlationId: string;
}

/** One request as the secure page sends it (packages/contracts `WEB_API`). */
async function page(
  service: ServiceName,
  method: string,
  body: Record<string, unknown>,
  options: { token?: string; turnstile?: string | null; origin?: string; gateway?: Fetcher } = {},
): Promise<Answer> {
  const headers: Record<string, string> = {
    "content-type": WEB_API.contentType,
    origin: options.origin ?? ORIGIN,
  };
  if (options.turnstile !== null) {
    headers[WEB_API.headers.turnstile] = options.turnstile ?? TURNSTILE_TOKEN;
  }
  if (options.token !== undefined) headers[WEB_API.headers.linkToken] = options.token;
  const response = await (options.gateway ?? bindings.GATEWAY).fetch(
    `https://gateway.test${webPath({ service, name: method })}`,
    { method: WEB_API.method, headers, body: JSON.stringify(body) },
  );
  return {
    status: response.status,
    body: await response.json<Record<string, unknown>>(),
    correlationId: response.headers.get("x-correlation-id") ?? "",
  };
}

/**
 * A refusal as the page sees it on a PIN or link route: exactly the code, the one message and the
 * request's id (no details, nothing else), with the code's status.
 */
function expectRefused(answer: Answer, code: keyof typeof ERROR_CODES): void {
  expect(answer.body).toStrictEqual({
    error: { code, message: GENERIC, requestId: answer.correlationId },
  });
  expect(answer.status).toBe(ERROR_CODES[code]);
}

let nextPhone = 160;

/**
 * A customer with a PIN, set as the setup page sets it: through the gateway, on a setup link from
 * auth-security's AgentApi whose one-time code is marked verified (the code's own path is
 * messaging-gateway's; auth-security's real tests do the same).
 */
async function customer(): Promise<string> {
  const userId = uuidv7();
  // Reserved fictional numbers (555-0100 to 555-0199), never past them.
  if (nextPhone > 199) throw new Error("out of fictional phone numbers (555-0100 to 555-0199)");
  const phone = `+1416555${String(nextPhone++).padStart(4, "0")}`;
  secrets.push(phone);
  await sql(
    "insert into users.users (id, phone_e164, first_name, language) values (:'id', :'phone', 'Test', 'en');",
    { id: userId, phone },
  );
  const link = (await bindings.AUTH_AGENT["createSecureLink"]?.(
    { purpose: "setup", userId, idempotencyKey: key() },
    meta(),
  )) as { url: string; linkId: string };
  await sql("update authsec.secure_links set otp_verified_at = now() where id = :'id';", {
    id: link.linkId,
  });
  const token = tokenOf(link.url);
  secrets.push(token);
  const set = await page(
    "auth-security-service",
    "setPin",
    { pin: PIN, pinConfirm: PIN },
    { token },
  );
  expect(set).toMatchObject({ status: 200, body: { ok: true } });
  return userId;
}

/** The Vault link the wallet mints at auth-security when the agent asks (D-156 item 2). */
async function vaultLink(userId: string): Promise<string> {
  const out = (await bindings.WALLET_AGENT["createVaultLink"]?.(
    { userId, idempotencyKey: key() },
    meta(),
  )) as { url: string };
  const token = tokenOf(out.url);
  secrets.push(token);
  return token;
}

/** The approve page's link, as order-booking asks for it (bound to an order and its summary). */
async function approveLink(userId: string): Promise<string> {
  const out = (await bindings.AUTH_ORDERS["createSecureLink"]?.(
    {
      purpose: "pin_approve",
      userId,
      refType: "order",
      refId: uuidv7(),
      amountCents: 2599,
      summaryHash: "ab".repeat(32),
      idempotencyKey: key(),
    },
    meta(),
  )) as { url: string };
  const token = tokenOf(out.url);
  secrets.push(token);
  return token;
}

/** The right PIN on the Vault page for one action: the one-time pass the wallet then redeems. */
async function vaultPass(token: string, action: string, cardId?: string): Promise<string> {
  const answer = await page(
    "auth-security-service",
    "verifyVaultPin",
    { pin: PIN, action, ...(cardId === undefined ? {} : { cardId }) },
    { token },
  );
  expect(answer.status).toBe(200);
  const pass = answer.body["vaultPass"];
  expect(pass).toMatch(/^[A-Za-z0-9_-]{43}$/);
  secrets.push(String(pass));
  return String(pass);
}

interface Seeded {
  visa: string;
  mastercard: string;
}

/** Two cards already in the Vault (Visa the default) and 100 Dovo Points, for the no-Stripe tests. */
async function seedVault(userId: string): Promise<Seeded> {
  const seeded = { visa: uuidv7(), mastercard: uuidv7() };
  await sql(
    `insert into wallet.customers (user_id, stripe_customer_id) values (:'user', :'customer');
     insert into wallet.saved_cards
       (id, user_id, payment_method_id, brand, last4, exp_month, exp_year, is_default, created_at)
     values
       (:'visa', :'user', :'pmVisa', 'visa', '4242', 12, 2030, true, now() - interval '2 minutes'),
       (:'mastercard', :'user', :'pmMastercard', 'mastercard', '4444', 6, 2031, false,
        now() - interval '1 minute');
     insert into wallet.points_entries (id, user_id, kind, points, entry_key, available_at)
     values (:'points', :'user', 'welcome', 100, :'entry', now() - interval '1 day');`,
    {
      user: userId,
      customer: `cus_it${plain(userId)}`,
      visa: seeded.visa,
      mastercard: seeded.mastercard,
      pmVisa: `pm_it${plain(seeded.visa)}`,
      pmMastercard: `pm_it${plain(seeded.mastercard)}`,
      points: uuidv7(),
      entry: `welcome:${userId}`,
    },
  );
  return seeded;
}

async function failedAttempts(userId: string): Promise<number> {
  const [row] = await rows<{ failed_attempts: number }>(
    "select failed_attempts from authsec.pins where user_id = :'id'",
    { id: userId },
  );
  return row?.failed_attempts ?? -1;
}

async function defaultCard(userId: string): Promise<string | undefined> {
  const [row] = await rows<{ id: string }>(
    "select id from wallet.saved_cards where user_id = :'id' and is_default",
    { id: userId },
  );
  return row?.id;
}

interface Captured {
  printed: string;
  siteverify: { passed: number; refused: number; hostname?: string };
}
async function captured(): Promise<Captured> {
  return await (await bindings.CAPTURE.fetch("http://capture/")).json<Captured>();
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Everything the Workers printed, once each named Worker's own line for this request (its
 * correlation id) has arrived: the positive control that the capture sees each Worker's logs, and
 * a wait for lines still on their way from workerd (then a little more, for lines printed after
 * the response).
 */
async function printedThrough(answer: Answer, services: string[]): Promise<string> {
  expect(answer.correlationId).not.toBe("");
  const id = `"correlationId":"${answer.correlationId}"`;
  const arrived = (printed: string) => {
    const lines = printed.split("\n").filter((line) => line.includes(id));
    return services.every((s) => lines.some((line) => line.includes(`"service":"${s}"`)));
  };
  for (let i = 0; i < 50; i++) {
    if (arrived((await captured()).printed)) {
      await pause(500);
      return (await captured()).printed;
    }
    await pause(200);
  }
  throw new Error(`a log line for the last request never arrived from ${services.join(", ")}`);
}

describe.skipIf(setup.skip !== undefined)(
  `the Vault through the gateway, real Workers and Postgres${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("the page opens the Vault: the link resolves; a wrong PIN counts with the one message; the right PIN's pass shows each card's expiry and the points once; the same pass again is APPROVAL_INVALID", async () => {
      const userId = await customer();
      const { visa, mastercard } = await seedVault(userId);
      const token = await vaultLink(userId);

      const view = await page("auth-security-service", "resolveLink", {}, { token });
      expect(view).toMatchObject({
        status: 200,
        body: { purpose: "vault", pinState: "ok", locale: "en", firstName: "Test" },
      });

      const wrong = await page(
        "auth-security-service",
        "verifyVaultPin",
        { pin: WRONG, action: "open" },
        { token },
      );
      expectRefused(wrong, "PIN_INCORRECT");
      expect(await failedAttempts(userId)).toBe(1);

      const pass = await vaultPass(token, "open");
      // D-156 item 10: a wrong PIN on a live Vault link stays in the count until the link expires,
      // so a right PIN after it leaves the count at 1, not 0.
      expect(await failedAttempts(userId)).toBe(1);
      const vault = await page(
        "wallet-payments-service",
        "getVault",
        { vaultPass: pass },
        { token },
      );
      expect(vault.status).toBe(200);
      expect(vault.body["points"]).toEqual({ balance: 100, arriving: [] });
      const cards = vault.body["cards"] as { cardId: string }[];
      expect([...cards].sort((a, b) => a.cardId.localeCompare(b.cardId))).toEqual(
        [
          {
            cardId: visa,
            brand: "visa",
            last4: "4242",
            expMonth: 12,
            expYear: 2030,
            isDefault: true,
          },
          {
            cardId: mastercard,
            brand: "mastercard",
            last4: "4444",
            expMonth: 6,
            expYear: 2031,
            isDefault: false,
          },
        ].sort((a, b) => a.cardId.localeCompare(b.cardId)),
      );

      const replay = await page(
        "wallet-payments-service",
        "getVault",
        { vaultPass: pass },
        { token },
      );
      expectRefused(replay, "APPROVAL_INVALID");
    });

    it("the browser never names the user: a userId in the body is refused (VALIDATION_FAILED) and spends nothing; a pass works only with its own person's link", async () => {
      const owner = await customer();
      const other = await customer();
      const mine = await seedVault(owner);
      await seedVault(other);
      const ownToken = await vaultLink(owner);
      const otherToken = await vaultLink(other);
      const pass = await vaultPass(ownToken, "open");

      const named = await page(
        "wallet-payments-service",
        "getVault",
        { userId: other, vaultPass: pass },
        { token: ownToken },
      );
      expectRefused(named, "VALIDATION_FAILED");

      // The owner's pass on the other person's link: the wallet asks auth-security for the link's
      // user, whose pass it is not. Nothing is redeemed by the refusal.
      const elsewhere = await page(
        "wallet-payments-service",
        "getVault",
        { vaultPass: pass },
        { token: otherToken },
      );
      expectRefused(elsewhere, "APPROVAL_INVALID");

      const own = await page(
        "wallet-payments-service",
        "getVault",
        { vaultPass: pass },
        { token: ownToken },
      );
      expect(own.status).toBe(200);
      expect((own.body["cards"] as { cardId: string }[]).map((c) => c.cardId).sort()).toEqual(
        [mine.visa, mine.mastercard].sort(),
      );
    });

    it("a link opens only its own pages: a Vault link on the approve page's cards, an approve link on the Vault, and an unknown token are LINK_INVALID, and no PIN try is counted", async () => {
      const userId = await customer();
      await seedVault(userId);
      const vault = await vaultLink(userId);
      const approve = await approveLink(userId);

      expectRefused(
        await page("wallet-payments-service", "listCards", {}, { token: vault }),
        "LINK_INVALID",
      );
      expectRefused(
        await page(
          "auth-security-service",
          "verifyVaultPin",
          { pin: WRONG, action: "open" },
          { token: approve },
        ),
        "LINK_INVALID",
      );
      expectRefused(
        await page(
          "wallet-payments-service",
          "getVault",
          { vaultPass: "A".repeat(43) },
          { token: approve },
        ),
        "LINK_INVALID",
      );
      expectRefused(
        await page(
          "auth-security-service",
          "verifyVaultPin",
          { pin: WRONG, action: "open" },
          { token: "B".repeat(43) },
        ),
        "LINK_INVALID",
      );
      expect(await failedAttempts(userId)).toBe(0);
    });

    it("the approve page lists the cards before the PIN: brand, last 4 and the default, never the expiry", async () => {
      const userId = await customer();
      const { visa, mastercard } = await seedVault(userId);
      const listed = await page(
        "wallet-payments-service",
        "listCards",
        {},
        { token: await approveLink(userId) },
      );
      expect(listed.status).toBe(200);
      const cards = listed.body["cards"] as { cardId: string }[];
      expect([...cards].sort((a, b) => a.cardId.localeCompare(b.cardId))).toEqual(
        [
          { cardId: visa, brand: "visa", last4: "4242", isDefault: true },
          { cardId: mastercard, brand: "mastercard", last4: "4444", isDefault: false },
        ].sort((a, b) => a.cardId.localeCompare(b.cardId)),
      );
    });

    it("a new default: a pass is for its one action and card (another action or card is APPROVAL_INVALID and spends it not); on its card the default moves, a same-key repeat answers the same, and the spent pass under a new key is APPROVAL_INVALID", async () => {
      const userId = await customer();
      const { visa, mastercard } = await seedVault(userId);
      const token = await vaultLink(userId);

      const openPass = await vaultPass(token, "open");
      expectRefused(
        await page(
          "wallet-payments-service",
          "setDefaultCard",
          { cardId: mastercard, vaultPass: openPass, idempotencyKey: key() },
          { token },
        ),
        "APPROVAL_INVALID",
      );
      expect(await defaultCard(userId)).toBe(visa);
      const opened = await page(
        "wallet-payments-service",
        "getVault",
        { vaultPass: openPass },
        { token },
      );
      expect(opened.status).toBe(200);

      const pass = await vaultPass(token, "set_default", mastercard);

      expectRefused(
        await page(
          "wallet-payments-service",
          "setDefaultCard",
          { cardId: visa, vaultPass: pass, idempotencyKey: key() },
          { token },
        ),
        "APPROVAL_INVALID",
      );
      expect(await defaultCard(userId)).toBe(visa);

      const change = { cardId: mastercard, vaultPass: pass, idempotencyKey: key() };
      const done = await page("wallet-payments-service", "setDefaultCard", change, { token });
      expect(done).toMatchObject({ status: 200, body: { ok: true } });
      expect(await defaultCard(userId)).toBe(mastercard);
      const repeat = await page("wallet-payments-service", "setDefaultCard", change, { token });
      expect(repeat).toMatchObject({ status: 200, body: { ok: true } });
      expect(await defaultCard(userId)).toBe(mastercard);
      expectRefused(
        await page(
          "wallet-payments-service",
          "setDefaultCard",
          { cardId: mastercard, vaultPass: pass, idempotencyKey: key() },
          { token },
        ),
        "APPROVAL_INVALID",
      );
    });

    it("Turnstile and the origin are checked before the PIN: without a Turnstile token, or from another app's origin, nothing reaches auth-security and no try is counted", async () => {
      const userId = await customer();
      const token = await vaultLink(userId);
      const body = { pin: WRONG, action: "open" };

      expectRefused(
        await page("auth-security-service", "verifyVaultPin", body, { token, turnstile: null }),
        "TURNSTILE_FAILED",
      );
      const otherApp = await page("auth-security-service", "verifyVaultPin", body, {
        token,
        origin: VENDOR_ORIGIN,
      });
      expectRefused(otherApp, "FORBIDDEN");
      expect(await failedAttempts(userId)).toBe(0);
      await vaultPass(token, "open");
    });

    it("Turnstile is really asked: Cloudflare's siteverify (test mode) answers each request, and when it refuses the token the PIN is never tried", async () => {
      const userId = await customer();
      const token = await vaultLink(userId);
      const body = { pin: WRONG, action: "open" };

      const before = (await captured()).siteverify;
      expectRefused(
        await page("auth-security-service", "verifyVaultPin", body, {
          token,
          gateway: bindings.GATEWAY_TURNSTILE_REFUSES,
        }),
        "TURNSTILE_FAILED",
      );
      const refused = (await captured()).siteverify;
      expect(refused).toEqual({ ...before, refused: before.refused + 1 });
      expect(await failedAttempts(userId)).toBe(0);

      expectRefused(
        await page("auth-security-service", "verifyVaultPin", body, { token }),
        "PIN_INCORRECT",
      );
      // siteverify's fixed hostname for a dummy secret (src/turnstile.ts TURNSTILE_DUMMY_HOSTNAME).
      expect((await captured()).siteverify).toEqual({
        passed: refused.passed + 1,
        refused: refused.refused,
        hostname: "example.com",
      });
      expect(await failedAttempts(userId)).toBe(1);
    });

    it("no PIN, link token, pass, phone number or secret reached a line any Worker printed", async () => {
      const userId = await customer();
      const token = await vaultLink(userId);
      const pass = await vaultPass(token, "open");
      const opened = await page(
        "wallet-payments-service",
        "getVault",
        { vaultPass: pass },
        { token },
      );
      expect(opened.status).toBe(200);
      // A replay, refused by auth-security and the wallet, each printing a line for it.
      const replay = await page(
        "wallet-payments-service",
        "getVault",
        { vaultPass: pass },
        { token },
      );
      expectRefused(replay, "APPROVAL_INVALID");
      const out = await printedThrough(replay, [
        "api-gateway",
        "auth-security-service",
        "wallet-payments-service",
      ]);
      expectNoSecretIn(out);
    });
  },
);

/** Why the Stripe tests are skipped, if they are. */
function stripeSkip(): string | undefined {
  if (setup.skip !== undefined) return setup.skip;
  return setup.stripe.skip;
}
const stripeKey = (): string =>
  setup.skip === undefined && setup.stripe.skip === undefined ? setup.stripe.key : "";

describe.skipIf(stripeSkip() !== undefined)(
  `adding and removing a card through the gateway, against Stripe's test mode${stripeSkip() === undefined ? "" : ` (skipped: ${String(stripeSkip())})`}`,
  () => {
    const api = stripeApi(stripeKey());
    const started = Date.now();
    const users: string[] = [];
    /** Each Stripe customer the wallet made, recorded as soon as it exists. */
    const customers = new Set<string>();

    async function customersOf(list: string[]): Promise<string[]> {
      const made = await rows<{ c: string }>(
        `select stripe_customer_id c from wallet.customers where user_id::text in (${list.map((_, i) => `:'u${String(i)}'`).join(", ")})`,
        Object.fromEntries(list.map((u, i) => [`u${String(i)}`, u])),
      );
      return made.map(({ c }) => c);
    }

    afterAll(async () => {
      // Whatever happened: no customer left in the sandbox (deleting one removes its cards). Found
      // three ways: recorded during the test, in the test database, and at Stripe itself (the
      // customers made since the run began carrying one of these users' ids, which the wallet puts
      // in `metadata.user_id`), so neither a lost database nor a customer made just before its row
      // hides one. Every customer found is deleted even when a way of finding them failed; any
      // failure, a lookup or a delete, then fails the run, naming the customer, never the key.
      if (users.length === 0) return;
      const problems: string[] = [];
      try {
        for (const c of await customersOf(users)) customers.add(c);
      } catch {
        // The database is gone: Stripe's own list below still finds them.
      }
      try {
        const since = String(Math.floor(started / 1000) - 60);
        let after = "";
        let complete = false;
        for (let page = 0; page < 20 && !complete; page++) {
          const listed = await api.get(`/v1/customers?limit=100&created[gte]=${since}${after}`);
          const data = listed["data"] as { id: string; metadata?: { user_id?: string } }[];
          for (const c of data) {
            if (users.includes(c.metadata?.user_id ?? "")) customers.add(c.id);
          }
          const last = data.at(-1);
          complete = listed["has_more"] !== true || last === undefined;
          after = last === undefined ? after : `&starting_after=${last.id}`;
        }
        if (!complete) problems.push("Stripe's customer list was not read to its end");
      } catch {
        problems.push("Stripe's customer list could not be read");
      }
      const failed: string[] = [];
      for (const c of customers) {
        try {
          await api.del(`/v1/customers/${c}`);
        } catch {
          failed.push(c);
        }
      }
      if (failed.length > 0) problems.push(`customers not deleted: ${failed.join(", ")}`);
      if (problems.length > 0) {
        throw new Error(`Stripe sandbox clean-up: ${problems.join("; ")}`);
      }
    });

    it("startCardSetup gives the page Stripe's setup secret (in no log); the test card 4242 confirmed and Stripe's real signed event save it; the Vault shows it as the default; removeCard detaches it at Stripe", async () => {
      const userId = await customer();
      users.push(userId);
      const token = await vaultLink(userId);

      const begun = await page(
        "wallet-payments-service",
        "startCardSetup",
        { vaultPass: await vaultPass(token, "add_card") },
        { token },
      );
      expect(begun.status).toBe(200);
      for (const c of await customersOf([userId])) customers.add(c);
      expect(customers.size).toBe(1);
      const clientSecret = String(begun.body["clientSecret"]);
      expect(clientSecret).toMatch(/^seti_[A-Za-z0-9]+_secret_[A-Za-z0-9]+$/);
      secrets.push(clientSecret);
      const setupId = clientSecret.split("_secret_")[0] ?? "";

      // Stripe's card form confirming the SetupIntent with Stripe's test Visa.
      const confirmed = await api.post(`/v1/setup_intents/${setupId}/confirm`, {
        payment_method: "pm_card_visa",
      });
      expect(confirmed["status"]).toBe("succeeded");
      const paymentMethod = String(confirmed["payment_method"]);
      const event = await stripeEvent(
        api,
        "setup_intent.succeeded",
        (o) => o["id"] === setupId,
        started,
      );
      const body = JSON.stringify(event);
      const delivered = await bindings.WALLET_HTTP.fetch("https://wallet.test/webhooks/stripe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": await signed(body, WEBHOOK_SECRET),
        },
        body,
      });
      expect(delivered.status).toBe(200);

      const opened = await page(
        "wallet-payments-service",
        "getVault",
        { vaultPass: await vaultPass(token, "open") },
        { token },
      );
      expect(opened.status).toBe(200);
      const cards = opened.body["cards"] as { cardId: string }[];
      expect(cards).toEqual([
        expect.objectContaining({ brand: "visa", last4: "4242", isDefault: true }) as unknown,
      ]);
      const cardId = cards[0]?.cardId ?? "";

      const removed = await page(
        "wallet-payments-service",
        "removeCard",
        {
          cardId,
          vaultPass: await vaultPass(token, "remove_card", cardId),
          idempotencyKey: key(),
        },
        { token },
      );
      expect(removed).toMatchObject({ status: 200, body: { ok: true } });
      expect((await api.get(`/v1/payment_methods/${paymentMethod}`))["customer"]).toBeNull();

      const after = await page(
        "wallet-payments-service",
        "getVault",
        { vaultPass: await vaultPass(token, "open") },
        { token },
      );
      expect(after).toMatchObject({ status: 200, body: { cards: [] } });

      expectNoSecretIn(await printedThrough(after, ["api-gateway"]));
    });
  },
);
