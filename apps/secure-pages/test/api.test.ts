import { ALL_METHODS, LinkPurpose, WEB_API, webInput } from "@heydovo/contracts";
import { describe, expect, it, vi } from "vitest";

import { ENDPOINTS, type EndpointName, createApi } from "../src/lib/api";
import { otpPurposeFor } from "../src/lib/flow";
import { TurnstileSilent } from "../src/lib/turnstile";
import { must } from "./helpers";

const IDEMPOTENCY = "0f8fad5b-d9cb-469f-a165-70867728950e";
/** A made-up card id and one-time Vault pass (43 base64url characters). */
const CARD = "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f";
const PASS = `Pass_xy-${"abcdefghij".repeat(3)}12345`;
/** A made-up link token (43 base64url characters). */
const TOKEN = `Abc_def-${"1234567890".repeat(3)}123ab`;

function fakeFetch(response: Response | Error) {
  return vi.fn((_url: string, _init: RequestInit): Promise<Response> =>
    response instanceof Error ? Promise.reject(response) : Promise.resolve(response.clone()),
  );
}

function api(
  fetchImpl: ReturnType<typeof fakeFetch>,
  turnstile = vi.fn(() => Promise.resolve("ts-token")),
) {
  return {
    turnstile,
    client: createApi({ token: TOKEN, turnstile, fetch: fetchImpl as unknown as typeof fetch }),
  };
}

describe("createApi", () => {
  it("POSTs JSON to /l/api/<service>/<method> with the link token and a fresh Turnstile token in headers", async () => {
    const f = fakeFetch(Response.json({ verified: true }));
    const { client, turnstile } = api(f);
    const res = await client.call("verifyPin", { pin: "4821" });
    expect(res).toEqual({ ok: true, data: { verified: true } });
    const [url, init] = must(f.mock.calls[0]);
    expect(url).toBe("/l/api/auth-security-service/verifyPin");
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get(WEB_API.headers.linkToken)).toBe(TOKEN);
    expect(headers.get(WEB_API.headers.turnstile)).toBe("ts-token");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get(WEB_API.headers.correlationId)).toMatch(/^[0-9a-f-]{36}$/);
    expect(init.credentials).toBe("omit");
    expect(init.cache).toBe("no-store");
    expect(init.referrerPolicy).toBe("no-referrer");
    expect(turnstile).toHaveBeenCalledOnce();
  });

  it("never puts the link token in the URL or the body", async () => {
    const f = fakeFetch(Response.json({ ok: true }));
    await api(f).client.call("setPin", { pin: "4821", pinConfirm: "4821" });
    const [url, init] = must(f.mock.calls[0]);
    expect(url).not.toContain(TOKEN);
    expect(init.body as string).not.toContain(TOKEN);
  });

  it("returns the error code of an ErrorBody answer", async () => {
    const f = fakeFetch(
      Response.json(
        { error: { code: "PIN_INCORRECT", message: "x", requestId: "r" } },
        { status: 400 },
      ),
    );
    expect(await api(f).client.call("verifyPin", { pin: "1111" })).toEqual({
      ok: false,
      code: "PIN_INCORRECT",
    });
  });

  it("maps a network failure, a non-JSON answer and a failed Turnstile to their own codes", async () => {
    expect(await api(fakeFetch(new TypeError("offline"))).client.call("freeze", {})).toEqual({
      ok: false,
      code: "NETWORK",
    });
    expect(
      await api(fakeFetch(new Response("<html>", { status: 502 }))).client.call("freeze", {}),
    ).toEqual({ ok: false, code: "UNAVAILABLE" });
    const f = fakeFetch(Response.json({}));
    const res = await api(
      f,
      vi.fn(() => Promise.reject(new Error("no widget"))),
    ).client.call("freeze", {});
    expect(res).toEqual({ ok: false, code: "TURNSTILE" });
    expect(f).not.toHaveBeenCalled();
  });

  it("tells a Cloudflare that never answered apart from a check that failed (D-262)", async () => {
    const f = fakeFetch(Response.json({}));
    const silent = vi.fn(() => Promise.reject(new TurnstileSilent("never answered")));
    expect(await api(f, silent).client.call("verifyPin", { pin: "4821" })).toEqual({
      ok: false,
      code: "TURNSTILE_SILENT",
    });
    expect(silent).toHaveBeenCalledOnce();
    expect(f).not.toHaveBeenCalled();
  });

  it("never logs (no console output on any path)", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    await api(fakeFetch(new TypeError("x"))).client.call("verifyPin", { pin: "4821" });
    await api(fakeFetch(Response.json({ ok: true }))).client.call("verifyPin", { pin: "4821" });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe("ENDPOINTS (contract test against packages/contracts)", () => {
  const byId = new Map(ALL_METHODS.map((m) => [m.id, m]));

  it.each(Object.keys(ENDPOINTS) as EndpointName[])(
    "%s is a secure-pages web route that needs Turnstile",
    (name) => {
      const { service, method } = ENDPOINTS[name];
      const def = byId.get(`${service}.${method}`);
      expect(def?.web?.app).toBe("secure-pages");
      expect(def?.web?.turnstile).toBe(true);
    },
  );

  // The bodies this app sends, checked against each route's webInput (unknown fields rejected).
  const BODIES: Partial<Record<EndpointName, unknown>> = {
    resolveLink: {},
    startOtp: { purpose: "setup", idempotencyKey: IDEMPOTENCY },
    verifyOtp: { challengeId: "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f", code: "123456" },
    setPin: { pin: "4821", pinConfirm: "4821" },
    verifyPin: { pin: "4821" },
    startPinReset: { idempotencyKey: IDEMPOTENCY },
    freeze: {},
    unfreeze: { pin: "4821" },
    startEmailCode: {},
    finishEmailCode: { code: "123456" },
    startPasskeyCheck: {},
    startPasskeyRegistration: {},
    addEmail: { email: "aleksandra.wisniewska@example.com" },
    cancelFactor: {},
    confirmEmail: {},
    startFactorAdd: { pin: "4821" },
    removeFactor: { pin: "4821", factor: "email" },
    getStatus: {},
    getFinalQuote: {},
    answerFinalQuote: {
      summaryHash: "a".repeat(64),
      answer: "approve",
      idempotencyKey: IDEMPOTENCY,
    },
    getCheckoutUrl: { idempotencyKey: IDEMPOTENCY },
    recordConsent: {
      kind: "terms",
      granted: true,
      version: "pending",
      source: "setup_page",
      idempotencyKey: IDEMPOTENCY,
    },
    exportData: { kind: "access", idempotencyKey: IDEMPOTENCY },
    closeAccount: { mode: "delete", idempotencyKey: IDEMPOTENCY },
    listClients: {},
    unlinkClient: {
      clientId: "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f",
      idempotencyKey: IDEMPOTENCY,
    },
    // The Vault (D-156): the PIN's pass, then the one call it is for.
    verifyVaultPin: { pin: "4821", action: "open" },
    getVault: { vaultPass: PASS },
    startCardSetup: { vaultPass: PASS },
    setDefaultCard: { cardId: CARD, vaultPass: PASS, idempotencyKey: IDEMPOTENCY },
    removeCard: { cardId: CARD, vaultPass: PASS, idempotencyKey: IDEMPOTENCY },
    listCards: {},
  };

  it.each(Object.entries(BODIES))("the body sent to %s passes its webInput", (name, body) => {
    const { service, method } = ENDPOINTS[name as EndpointName];
    const def = must(byId.get(`${service}.${method}`));
    expect(webInput(def).safeParse(body).success).toBe(true);
  });

  // The other bodies the pages send to the same routes.
  it.each([
    ["verifyPin", { pin: "4821", savedCardId: CARD }],
    ["verifyVaultPin", { pin: "4821", action: "add_card" }],
    ["verifyVaultPin", { pin: "4821", action: "set_default", cardId: CARD }],
    ["verifyVaultPin", { pin: "4821", action: "remove_card", cardId: CARD }],
  ] as const)("the body sent to %s (%j) passes its webInput", (name, body) => {
    const { service, method } = ENDPOINTS[name];
    const def = must(byId.get(`${service}.${method}`));
    expect(webInput(def).safeParse(body).success).toBe(true);
  });

  it("each Vault PIN body names a card exactly for a removal or a new default (the full contract, with the token the gateway supplies)", () => {
    const { service, method } = ENDPOINTS.verifyVaultPin;
    const def = must(byId.get(`${service}.${method}`));
    const full = (body: object) => def.input.safeParse({ token: TOKEN, ...body }).success;
    expect(full({ pin: "4821", action: "open" })).toBe(true);
    expect(full({ pin: "4821", action: "add_card" })).toBe(true);
    expect(full({ pin: "4821", action: "remove_card", cardId: CARD })).toBe(true);
    expect(full({ pin: "4821", action: "set_default", cardId: CARD })).toBe(true);
    // The pairs the page never sends are refused by auth-security's own input check.
    expect(full({ pin: "4821", action: "remove_card" })).toBe(false);
    expect(full({ pin: "4821", action: "open", cardId: CARD })).toBe(false);
  });
});

describe("the texted code's purpose by link (contract test)", () => {
  const byId = new Map(ALL_METHODS.map((m) => [m.id, m]));
  const startOtp = must(byId.get("auth-security-service.startOtp"));
  const verifyOtp = must(byId.get("auth-security-service.verifyOtp"));
  const purposes = (def: typeof startOtp) => {
    const proof = def.web?.proof;
    return proof?.kind === "link" ? proof.purposes : [];
  };

  it.each(LinkPurpose.options.filter((p) => otpPurposeFor(p) !== undefined))(
    "a %s link may start and verify its code, and the body it sends passes webInput",
    (purpose) => {
      expect(purposes(startOtp)).toContain(purpose);
      expect(purposes(verifyOtp)).toContain(purpose);
      const body = { purpose: otpPurposeFor(purpose), idempotencyKey: IDEMPOTENCY };
      expect(webInput(startOtp).safeParse(body).success).toBe(true);
    },
  );

  it("every link the gateway lets start a code has a purpose here", () => {
    for (const purpose of purposes(startOtp)) expect(otpPurposeFor(purpose)).toBeDefined();
  });
});
