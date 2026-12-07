import { expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import {
  PAGE,
  expectAccessible,
  expectNoCspViolations,
  fakeServices,
  view,
  watchCsp,
} from "./fake";

/**
 * The Vault page switched off (D-156 owner amendment 2026-12-07, item 4; src/lib/vault-page.ts),
 * through the built Worker. The usual e2e server has it on (`e2e:serve` passes `--var`), so these
 * run against the same build served with the default, off: `pnpm test:e2e:vault-off`
 * (playwright.vault-off.config.ts; after `pnpm test:e2e` has built it, as CI does). That run sets
 * E2E_VAULT_OFF, so a server answering anything but 404 fails every test. In the usual run each
 * test is skipped with the reason. The gateway is faked in the browser (e2e/fake.ts),
 * so the Worker's own 404s are checked with requests that do not go through the page.
 */

const AUTH = "auth-security-service";
const VAULT_ROUTES = [
  `${AUTH}/verifyVaultPin`,
  "wallet-payments-service/getVault",
  "wallet-payments-service/startCardSetup",
  "wallet-payments-service/setDefaultCard",
  "wallet-payments-service/removeCard",
];

test.beforeEach(async ({ request }) => {
  // No gateway runs behind the e2e server: an open route answers our 503, a closed one 404.
  const res = await request.post(`/l/api/${AUTH}/verifyVaultPin`, { data: {} });
  // `pnpm test:e2e:vault-off` sets E2E_VAULT_OFF: that run exists for these tests, so a server
  // that does not answer 404 fails them rather than skipping all of them.
  if (process.env["E2E_VAULT_OFF"] === "1") expect(res.status()).toBe(404);
  else
    test.skip(res.status() !== 404, "the server under test has the Vault page on (see the header)");
});

for (const locale of ["en", "fr"] as const) {
  test(`a Vault link shows the closed state and asks for no PIN (${locale})`, async ({ page }) => {
    const t = MESSAGES[locale];
    const csp = await watchCsp(page);
    const gateway = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("vault", { locale }),
    });
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.vaultClosedTitle);
    await expect(page.getByText(t.vaultClosedBody)).toBeVisible();
    await expect(page.locator('img[src="/l/sketches/wallet.webp"]')).toBeVisible();
    await expect(page.locator("input")).toHaveCount(0);
    await expect(page.locator("form")).toHaveCount(0);
    await expect(page.locator("main button")).toHaveCount(0);
    expect(gateway.calls.map((c) => c.path)).toEqual([`${AUTH}/resolveLink`]);
    await expectAccessible(page);
    await expectNoCspViolations(page, csp);
  });
}

test("a locked PIN still shows the closed state, never the lock", async ({ page }) => {
  await fakeServices(page, { [`${AUTH}/resolveLink`]: view("vault", { pinState: "locked" }) });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MESSAGES.en.vaultClosedTitle);
});

test("a page header sent by the browser does not open the Vault", async ({ page }) => {
  await page.setExtraHTTPHeaders({ "x-heydovo-vault-page": "on" });
  await fakeServices(page, { [`${AUTH}/resolveLink`]: view("vault") });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(MESSAGES.en.vaultClosedTitle);
});

test("the Worker closes the Vault's routes and passes every other one", async ({ request }) => {
  const post = (path: string) =>
    request.post(`/l/api/${path}`, {
      headers: { "x-link-token": "x", "x-turnstile-token": "t" },
      data: {},
    });
  for (const path of VAULT_ROUTES) {
    const res = await post(path);
    expect(res.status(), path).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NOT_FOUND");
  }
  // Passed on: with no gateway behind this server they answer our 503, never the 404 above.
  for (const path of ["wallet-payments-service/listCards", `${AUTH}/verifyPin`]) {
    expect((await post(path)).status(), path).toBe(503);
  }
});

test("the page header never reaches the browser", async ({ request }) => {
  const responses = [
    await request.get(PAGE),
    // A closed route's own 404, answered by this Worker.
    await request.post(`/l/api/${VAULT_ROUTES[0]}`, {
      headers: { "x-link-token": "x", "x-turnstile-token": "t" },
      data: {},
    }),
  ];
  for (const res of responses) {
    for (const name of Object.keys(res.headers())) {
      expect(name, "a response header naming the flag").not.toMatch(/vault-page/i);
    }
  }
});
