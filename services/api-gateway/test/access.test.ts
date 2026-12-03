import { describe, expect, it } from "vitest";

import {
  ACCESS_AUD,
  bodyFor,
  CERTS_URL,
  errorOf,
  makeWorld,
  MINUTE,
  routeOf,
  isoAt,
  STAFF_ID,
  STAFF_EMAIL,
  TEAM_DOMAIN,
  uid,
  urlOf,
} from "./helpers";
import type { AccessTokenOptions, World } from "./helpers";
import {
  createAccessVerifier,
  certsInit,
  CERTS_TTL_MS,
  FAILED_REFRESH_BACKOFF_MS,
  STALE_GRACE_MS,
  UNKNOWN_KID_REFETCH_MS,
} from "../src/access";
import { verifyProof } from "../src/proof";
import type { Upstream } from "../src/upstream";

/**
 * The Zero Trust Access JWT on every staff route (docs/AUTH.md §4, D-060): RS256 checked with
 * WebCrypto against the team's published keys, `aud` = ACCESS_AUD, `iss` = the team domain, not
 * expired; cached keys; fail closed.
 */

const route = routeOf("admin-service.listReviewItems");

async function asStaff(world: World, access: string | undefined): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${world.staffJwt()}` };
  if (access !== undefined) headers["cf-access-jwt-assertion"] = access;
  return world.post(route, bodyFor(route), headers);
}

const reachedAdmin = (world: World) =>
  world.serviceCalls().filter((call) => call.service === "admin-service");

describe("a valid Access token", () => {
  it("lets the staff session through to the service", async () => {
    const world = await makeWorld();
    const response = await asStaff(world, await world.accessJwt());
    expect(response.status).toBe(200);
    expect(reachedAdmin(world)).toHaveLength(1);
  });

  it("accepts aud as a plain string too", async () => {
    const world = await makeWorld();
    const response = await asStaff(world, await world.accessJwt({ claims: { aud: ACCESS_AUD } }));
    expect(response.status).toBe(200);
  });

  it("is never forwarded to any service", async () => {
    const world = await makeWorld();
    const token = await world.accessJwt();
    await asStaff(world, token);
    for (const call of world.calls()) expect(JSON.stringify(call.input)).not.toContain(token);
  });
});

describe("an Access token that is refused (401 UNAUTHENTICATED, before auth-security is asked)", () => {
  const nowS = () => Math.floor(Date.now() / 1000);
  const cases: [string, () => AccessTokenOptions | string | undefined][] = [
    ["missing", () => undefined],
    ["empty", () => ""],
    ["not a JWT", () => "not-a-jwt"],
    ["two parts", () => "aaa.bbb"],
    ["expired", () => ({ claims: { exp: nowS() - 120 } })],
    ["not yet valid (nbf)", () => ({ claims: { nbf: nowS() + 600 } })],
    ["issued in the future", () => ({ claims: { iat: nowS() + 600 } })],
    ["for another application (aud)", () => ({ claims: { aud: ["b".repeat(64)] } })],
    ["with no audience", () => ({ claims: { aud: [] } })],
    ["from another team (iss)", () => ({ claims: { iss: "https://other.cloudflareaccess.com" } })],
    ["with an http issuer", () => ({ claims: { iss: `http://${TEAM_DOMAIN}` } })],
    ["signed by a key the team does not publish", () => ({ signWith: "other" })],
    ["with a tampered signature", () => ({ signature: "A".repeat(342) })],
    ["with alg none", () => ({ header: { alg: "none" }, signature: "" })],
    ["with alg HS256", () => ({ header: { alg: "HS256" } })],
    ["with an unknown kid", () => ({ header: { kid: "kid-unknown" } })],
    ["without exp", () => ({ claims: { exp: undefined } })],
    ["too long", () => "a".repeat(9_000)],
    ["a service token (no email)", () => ({ claims: { email: undefined, common_name: "svc" } })],
    ["with an email that is not one", () => ({ claims: { email: "not-an-email" } })],
  ];

  it.each(cases)("%s", async (_label, make) => {
    const world = await makeWorld();
    const spec = make();
    const token =
      spec === undefined || typeof spec === "string" ? spec : await world.accessJwt(spec);
    const response = await asStaff(world, token);
    expect(response.status).toBe(401);
    expect((await errorOf(response)).code).toBe("UNAUTHENTICATED");
    expect(world.calls()).toHaveLength(0);
  });

  it("refuses a token whose payload was changed after signing", async () => {
    const world = await makeWorld();
    const token = await world.accessJwt();
    const [header, , signature] = token.split(".");
    const forged = await world.accessJwt({ claims: { email: "attacker@example.com" } });
    const payload = forged.split(".")[1];
    const response = await asStaff(world, `${header}.${payload}.${signature}`);
    expect(response.status).toBe(401);
    expect(world.calls()).toHaveLength(0);
  });
});

describe("the team's keys", () => {
  const certFetches = (world: World) =>
    world.fetch.mock.calls.filter(([input]) => urlOf(input) === CERTS_URL).length;

  it("are fetched once and cached for many requests", async () => {
    const world = await makeWorld();
    for (let i = 0; i < 5; i++)
      expect((await asStaff(world, await world.accessJwt())).status).toBe(200);
    expect(certFetches(world)).toBe(1);
  });

  it("are fetched again after the cache time", async () => {
    let now = Date.now();
    const world = await makeWorld({ now: () => now });
    expect((await asStaff(world, await world.accessJwt())).status).toBe(200);
    now += CERTS_TTL_MS + MINUTE;
    expect((await asStaff(world, await world.accessJwt())).status).toBe(200);
    expect(certFetches(world)).toBe(2);
  });

  it("an unknown kid refetches at most once a minute (Access rotated its keys)", async () => {
    let now = Date.now();
    const world = await makeWorld({ now: () => now });
    expect((await asStaff(world, await world.accessJwt())).status).toBe(200);
    world.certs.mode = "rotated";
    const rotated = { signWith: "other" as const, header: { kid: "kid-other" } };
    // Within a minute of the last fetch: refused without fetching again.
    expect((await asStaff(world, await world.accessJwt(rotated))).status).toBe(401);
    expect(certFetches(world)).toBe(1);
    now += UNKNOWN_KID_REFETCH_MS + 1_000;
    expect((await asStaff(world, await world.accessJwt(rotated))).status).toBe(200);
    expect(certFetches(world)).toBe(2);
  });

  it("an unknown kid whose refetch fails is UNAVAILABLE (503); after a good refetch it stays refused", async () => {
    let now = Date.now();
    const world = await makeWorld({ now: () => now });
    expect((await asStaff(world, await world.accessJwt())).status).toBe(200);
    const unknown = { signWith: "other" as const, header: { kid: "kid-other" } };
    now += UNKNOWN_KID_REFETCH_MS + 1_000;
    world.certs.mode = "down";
    const response = await asStaff(world, await world.accessJwt(unknown));
    expect(response.status).toBe(503);
    expect((await errorOf(response)).code).toBe("UNAVAILABLE");
    // A retry within the minute after the failed refetch is still UNAVAILABLE, never a 401 that
    // would sign the staff member out (independent review, D-098).
    now += 5_000;
    expect((await asStaff(world, await world.accessJwt(unknown))).status).toBe(503);
    now += UNKNOWN_KID_REFETCH_MS + FAILED_REFRESH_BACKOFF_MS;
    world.certs.mode = "normal";
    expect((await asStaff(world, await world.accessJwt(unknown))).status).toBe(401);
  });

  it("fail closed when they cannot be fetched (503, nothing reaches a service)", async () => {
    const world = await makeWorld();
    world.certs.mode = "down";
    const response = await asStaff(world, await world.accessJwt());
    expect(response.status).toBe(503);
    expect((await errorOf(response)).code).toBe("UNAVAILABLE");
    expect(world.calls()).toHaveLength(0);
  });

  it("keep the previous keys for at most an hour past their TTL while refreshes fail", async () => {
    let now = Date.now();
    const world = await makeWorld({ now: () => now });
    expect((await asStaff(world, await world.accessJwt())).status).toBe(200);
    world.certs.mode = "down";
    now += CERTS_TTL_MS + MINUTE;
    // The refresh fails: the previous keys still verify, within the grace.
    expect((await asStaff(world, await world.accessJwt())).status).toBe(200);
    now += STALE_GRACE_MS;
    const response = await asStaff(world, await world.accessJwt());
    expect(response.status).toBe(503);
    expect((await errorOf(response)).code).toBe("UNAVAILABLE");
    expect(reachedAdmin(world)).toHaveLength(2);
  });

  it("remember a failed refresh for about 10 seconds instead of retrying on every request", async () => {
    let now = Date.now();
    const world = await makeWorld({ now: () => now });
    world.certs.mode = "down";
    for (let i = 0; i < 3; i++)
      expect((await asStaff(world, await world.accessJwt())).status).toBe(503);
    expect(certFetches(world)).toBe(1);
    now += FAILED_REFRESH_BACKOFF_MS + 1_000;
    world.certs.mode = "normal";
    expect((await asStaff(world, await world.accessJwt())).status).toBe(200);
    expect(certFetches(world)).toBe(2);
  });

  it("are fetched only from the team's own Access domain", async () => {
    const world = await makeWorld();
    await asStaff(world, await world.accessJwt());
    const urls = world.fetch.mock.calls.map(([input]) => urlOf(input));
    expect(urls).toEqual([`https://${TEAM_DOMAIN}/cdn-cgi/access/certs`]);
  });
});

describe("the request for the keys", () => {
  it("is one the Workers runtime accepts (redirect manual, never error)", () => {
    const init = certsInit();
    expect(init.redirect).toBe("manual");
    expect(() => new Request(CERTS_URL, init)).not.toThrow();
  });

  it("refuses a redirect from the certificate endpoint (fail closed)", async () => {
    const world = await makeWorld();
    world.fetch.mockImplementationOnce(() =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://evil.test/" } }),
      ),
    );
    expect((await asStaff(world, await world.accessJwt())).status).toBe(503);
  });

  it("keeps the verified Access claims, email included, on the staff proof", async () => {
    const world = await makeWorld();
    const access = createAccessVerifier({
      teamDomain: TEAM_DOMAIN,
      audience: ACCESS_AUD,
      fetch: world.fetch,
      now: world.now,
    });
    const upstream = {
      verifyStaffSession: () =>
        Promise.resolve({
          twoFactorAt: isoAt(world.now()),
          staffId: STAFF_ID,
          role: "owner",
          email: STAFF_EMAIL,
        }),
    } as unknown as Upstream;
    const request = new Request("https://api.heydovo.test/", {
      headers: {
        authorization: "Bearer staff.payload.signature",
        "cf-access-jwt-assertion": await world.accessJwt(),
      },
    });
    const proven = await verifyProof(route, request, uid(1), { upstream, access, now: world.now });
    expect(proven.kind).toBe("staff_session");
    if (proven.kind === "staff_session") expect(proven.access.email).toBe("staff@heydovo.test");
  });
});
