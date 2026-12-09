import { type Page, expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import {
  DROPPED,
  MASTERCARD,
  NO_CARDS,
  ORDER,
  PAGE,
  type Routes,
  TOKEN,
  TWO_CARDS,
  VAULT,
  VISA,
  err,
  expectAccessible,
  expectNoCspViolations,
  fakeServices,
  fakeStripe,
  pass,
  view,
  watchCsp,
} from "./fake";

/**
 * The Vault page (D-089, D-156) and the approve page's card (D-156 item 8), on the real Worker
 * build with the gateway, Turnstile and Stripe.js faked in the browser (e2e/fake.ts): the PIN to
 * open and for each change, every PIN call never sent again by itself, one idempotency key per
 * change kept across "try again" and PIN re-entries, the read-only and locked states, adding a
 * card with Stripe's form under the token-free address, French, axe and the CSP.
 */

const en = MESSAGES.en;
const fr = MESSAGES.fr;
const AUTH = "auth-security-service";
const WALLET = "wallet-payments-service";
const PIN = "4826";

const h1 = (page: Page) => page.getByRole("heading", { level: 1 });
const pinField = (page: Page, label = en.pinLabel) => page.getByLabel(label, { exact: true });

/** verifyVaultPin answering each right PIN with a new pass (`n` counts every try). */
const passes = (wrong: number[] = []) =>
  ((_b: unknown, n: number) =>
    wrong.includes(n)
      ? err("PIN_INCORRECT")
      : { body: { vaultPass: pass(n), expiresAt: "2026-12-04T23:00:00Z" } }) as Routes[string];

function vault(extra: Routes = {}, locale = "en"): Routes {
  return {
    [`${AUTH}/resolveLink`]: view("vault", { locale }),
    [`${AUTH}/verifyVaultPin`]: passes(),
    [`${WALLET}/getVault`]: { body: VAULT },
    ...extra,
  };
}

async function openVault(page: Page): Promise<void> {
  await page.goto(PAGE);
  await expect(h1(page)).toHaveText(en.vaultTitle);
  await pinField(page).fill(PIN);
  await page.getByRole("button", { name: en.vaultOpenButton }).click();
  await expect(page.getByRole("heading", { level: 2, name: en.vaultCardsHeading })).toBeVisible();
}

const bodies = (gw: { calls: { path: string; body: unknown }[] }, method: string) =>
  gw.calls.filter((c) => c.path.endsWith(`/${method}`)).map((c) => c.body);

test.describe("the Vault", () => {
  test("the PIN opens it (a wrong one stays), then the cards and points, nothing from Stripe", async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    const stripe: string[] = [];
    page.on("request", (r) => {
      if (/(^|\.)stripe\.com$/.test(new URL(r.url()).hostname)) stripe.push(r.url());
    });
    const gw = await fakeServices(page, vault({ [`${AUTH}/verifyVaultPin`]: passes([1]) }));
    await page.goto(PAGE);
    await expect(h1(page)).toHaveText(en.vaultTitle);
    await expect(page.getByText(en.vaultOpenBody)).toBeVisible();
    // Nothing of the Vault before the PIN.
    await expect(page.getByText("4242")).toHaveCount(0);
    await expectAccessible(page);

    const pin = pinField(page);
    await expect(pin).toHaveAttribute("type", "password");
    await pin.fill("2580");
    await page.getByRole("button", { name: en.vaultOpenButton }).click();
    await expect(page.locator("main").getByText(en.pinIncorrect)).toBeVisible();
    await expect(pin).toHaveValue("");
    await pin.fill(PIN);
    await page.getByRole("button", { name: en.vaultOpenButton }).click();

    await expect(page.getByText("Visa •••• 4242")).toBeVisible();
    await expect(page.getByText("Mastercard •••• 5100")).toBeVisible();
    await expect(page.getByText("Expires 08/28")).toBeVisible();
    await expect(page.locator(".sp-mark")).toHaveText([en.vaultDefault]);
    await expect(page.locator(".sp-points__balance")).toHaveText("7");
    await expect(page.getByText(/2 arriving on Dec\.? 9/)).toBeVisible();
    await expect(page.getByRole("button", { name: en.vaultAdd })).toBeVisible();
    await expectAccessible(page);

    expect(bodies(gw, "verifyVaultPin")).toEqual([
      { pin: "2580", action: "open" },
      { pin: PIN, action: "open" },
    ]);
    expect(bodies(gw, "getVault")).toEqual([{ vaultPass: pass(2) }]);
    for (const c of gw.calls) {
      expect(c.headers["x-link-token"]).toBe(TOKEN);
      expect(c.headers["x-turnstile-token"]).toMatch(/^ts-/);
      expect(c.url).not.toContain(TOKEN);
    }
    expect(await page.content()).not.toContain(PIN);
    expect(stripe).toEqual([]);
    await expectNoCspViolations(page, csp);
  });

  test("a lost answer after the PIN never sends the PIN again: it asks for it", async ({
    page,
  }) => {
    const gw = await fakeServices(
      page,
      vault({ [`${WALLET}/getVault`]: (_b, n) => (n === 1 ? DROPPED : { body: VAULT }) }),
    );
    await page.goto(PAGE);
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.vaultOpenButton }).click();
    // The pass is used once: no "try again" with it, the PIN step asks again.
    await expect(page.locator("main").getByText(en.pinResend)).toBeVisible();
    await expect(h1(page)).toHaveText(en.vaultTitle);
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.vaultOpenButton }).click();
    await expect(page.getByText("Visa •••• 4242")).toBeVisible();
    expect(bodies(gw, "verifyVaultPin")).toHaveLength(2);
    expect(bodies(gw, "getVault")).toEqual([{ vaultPass: pass(1) }, { vaultPass: pass(2) }]);
  });

  test("make default, then remove the default, each with the PIN: the list follows, the default is not guessed", async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    const gw = await fakeServices(
      page,
      vault({
        [`${WALLET}/setDefaultCard`]: { body: { ok: true } },
        [`${WALLET}/removeCard`]: { body: { ok: true } },
      }),
    );
    await openVault(page);

    await page.getByRole("button", { name: "Make default: Mastercard ending in 5100" }).click();
    await expect(h1(page)).toHaveText(en.vaultDefaultTitle);
    await expect(
      page.getByText("Enter your PIN to make Mastercard ending in 5100 your default card."),
    ).toBeVisible();
    await expectAccessible(page);
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.vaultDefaultButton }).click();
    await expect(
      page.getByText("Mastercard ending in 5100 is now your default card."),
    ).toBeVisible();
    await expect(page.locator(".sp-card", { has: page.locator(".sp-mark") })).toContainText(
      "Mastercard",
    );

    await page.getByRole("button", { name: "Remove Mastercard ending in 5100" }).click();
    await expect(h1(page)).toHaveText(en.vaultRemoveTitle);
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.vaultRemoveButton }).click();
    await expect(page.getByText(/Another card is now your default/)).toBeVisible();
    await expect(page.locator(".sp-card", { hasText: "5100" })).toHaveCount(0);
    await expect(page.locator(".sp-mark")).toHaveCount(0);
    await expectAccessible(page);

    expect(bodies(gw, "verifyVaultPin")).toEqual([
      { pin: PIN, action: "open" },
      { pin: PIN, action: "set_default", cardId: MASTERCARD },
      { pin: PIN, action: "remove_card", cardId: MASTERCARD },
    ]);
    const [setDefault] = bodies(gw, "setDefaultCard") as Record<string, string>[];
    const [remove] = bodies(gw, "removeCard") as Record<string, string>[];
    expect(setDefault).toMatchObject({ cardId: MASTERCARD, vaultPass: pass(2) });
    expect(remove).toMatchObject({ cardId: MASTERCARD, vaultPass: pass(3) });
    expect(setDefault?.["idempotencyKey"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(remove?.["idempotencyKey"]).not.toBe(setDefault?.["idempotencyKey"]);
    await expectNoCspViolations(page, csp);
  });

  test("a dropped change is tried again with the same key; a spent pass asks for the PIN, still the same key", async ({
    page,
  }) => {
    const gw = await fakeServices(
      page,
      vault({
        [`${WALLET}/setDefaultCard`]: (_b, n) =>
          n === 1 ? DROPPED : n === 2 ? err("APPROVAL_INVALID", 403) : { body: { ok: true } },
      }),
    );
    await openVault(page);
    await page.getByRole("button", { name: "Make default: Mastercard ending in 5100" }).click();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.vaultDefaultButton }).click();
    await expect(h1(page)).toHaveText(en.retryTitle);
    await page.getByRole("button", { name: en.tryAgain }).click();
    await expect(page.locator("main").getByText(en.pinResend)).toBeVisible();
    await expect(h1(page)).toHaveText(en.vaultDefaultTitle);
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.vaultDefaultButton }).click();
    await expect(
      page.getByText("Mastercard ending in 5100 is now your default card."),
    ).toBeVisible();

    const calls = bodies(gw, "setDefaultCard") as Record<string, string>[];
    expect(calls.map((c) => c["vaultPass"])).toEqual([pass(2), pass(2), pass(3)]);
    expect(new Set(calls.map((c) => c["idempotencyKey"])).size).toBe(1);
    // The PIN itself was sent once per entry, never again by a "try again".
    expect(bodies(gw, "verifyVaultPin")).toHaveLength(3);
  });

  test("OPEN_HOLDS keeps the card and says why; NOT_FOUND drops it", async ({ page }) => {
    await fakeServices(
      page,
      vault({
        [`${WALLET}/removeCard`]: (b) =>
          (b as { cardId: string }).cardId === VISA
            ? err("OPEN_HOLDS", 409)
            : err("NOT_FOUND", 404),
      }),
    );
    await openVault(page);
    await page.getByRole("button", { name: "Remove Visa ending in 4242" }).click();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.vaultRemoveButton }).click();
    await expect(page.getByText(en.vaultOpenHolds)).toBeVisible();
    await expect(page.getByText("Visa •••• 4242")).toBeVisible();

    await page.getByRole("button", { name: "Remove Mastercard ending in 5100" }).click();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.vaultRemoveButton }).click();
    await expect(page.getByText(en.vaultCardGone)).toBeVisible();
    await expect(page.locator(".sp-card", { hasText: "5100" })).toHaveCount(0);
  });

  for (const [name, cards, words] of [
    ["the default card, with another left", VAULT.cards, en.vaultCardGoneDefault],
    ["the last card", VAULT.cards.slice(0, 1), en.vaultCardGone],
  ] as const) {
    test(`NOT_FOUND on ${name}: the notice promises a new default only when a card is left`, async ({
      page,
    }) => {
      await fakeServices(
        page,
        vault({
          [`${WALLET}/getVault`]: { body: { ...VAULT, cards } },
          [`${WALLET}/removeCard`]: err("NOT_FOUND", 404),
        }),
      );
      await openVault(page);
      await page.getByRole("button", { name: "Remove Visa ending in 4242" }).click();
      await pinField(page).fill(PIN);
      await page.getByRole("button", { name: en.vaultRemoveButton }).click();
      await expect(page.getByText(words, { exact: true })).toBeVisible();
      await expect(page.locator(".sp-card", { hasText: "4242" })).toHaveCount(0);
      // The page does not guess the new default.
      await expect(page.getByText(en.vaultDefault, { exact: true })).toHaveCount(0);
    });
  }

  for (const [code, words] of [
    ["ACCOUNT_FROZEN", en.vaultReadOnlyFrozen],
    ["PIN_RESET_HOLD", en.vaultReadOnlyHold],
  ] as const) {
    test(`${code} on a change makes it view only: the ink note, and no change offered`, async ({
      page,
    }) => {
      await fakeServices(
        page,
        vault({
          [`${AUTH}/verifyVaultPin`]: (b) =>
            (b as { action: string }).action === "open"
              ? { body: { vaultPass: pass(1), expiresAt: "2026-12-04T23:00:00Z" } }
              : err(code, 403),
        }),
      );
      await openVault(page);
      await page.getByRole("button", { name: "Remove Visa ending in 4242" }).click();
      await pinField(page).fill(PIN);
      await page.getByRole("button", { name: en.vaultRemoveButton }).click();
      const note = page.getByRole("status").filter({ hasText: en.vaultReadOnlyTitle });
      await expect(note).toBeVisible();
      await expect(note).toContainText(words);
      // Drawn in ink on the soft grey (owner, 2026-12-07): never a blue fill. Astryx's info Banner
      // (D-192) paints its body, `.astryx-banner`.
      const look = await note.locator(".astryx-banner").evaluate((el) => {
        const probe = document.createElement("div");
        probe.style.background = "var(--color-soft)";
        probe.style.color = "var(--color-ink)";
        document.body.append(probe);
        const want = getComputedStyle(probe);
        const got = getComputedStyle(el);
        const out = {
          fill: got.backgroundColor === want.backgroundColor,
          ink: got.color === want.color,
        };
        probe.remove();
        return out;
      });
      expect(look).toEqual({ fill: true, ink: true });
      await expect(page.getByText("Visa •••• 4242")).toBeVisible();
      await expect(page.locator("main button")).toHaveCount(0);
      await expectAccessible(page);
    });
  }

  test("locked on entry: the Vault's own words (ask Dovo), no reset button, no PIN field", async ({
    page,
  }) => {
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("vault", { pinState: "locked" }),
    });
    await page.goto(PAGE);
    await expect(h1(page)).toHaveText(en.lockedTitle);
    await expect(page.getByText(en.vaultLockedBody)).toBeVisible();
    await expect(page.getByRole("button", { name: en.lockedAction })).toHaveCount(0);
    await expect(pinField(page)).toHaveCount(0);
    expect(gw.calls.map((c) => c.path)).toEqual([`${AUTH}/resolveLink`]);
    await expectAccessible(page);
  });

  test("a SIM-change block keeps it closed (BLOCKED at the PIN)", async ({ page }) => {
    await fakeServices(page, vault({ [`${AUTH}/verifyVaultPin`]: err("BLOCKED", 403) }));
    await page.goto(PAGE);
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.vaultOpenButton }).click();
    await expect(h1(page)).toHaveText(en.blockedTitle);
  });

  test("add a card: the PIN, Stripe's form once the token left the address, then 'Adding your card'", async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    const asked = await fakeStripe(page);
    const secret = "seti_1E2eMadeUp_secret_E2eMadeUp";
    const gw = await fakeServices(
      page,
      vault({ [`${WALLET}/startCardSetup`]: { body: { clientSecret: secret } } }),
    );
    await openVault(page);
    expect(asked).toEqual([]);
    await page.getByRole("button", { name: en.vaultAdd }).click();
    await expect(h1(page)).toHaveText(en.vaultAddTitle);
    await expect(page.getByText(en.vaultAddBody)).toBeVisible();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.continue }).click();

    await expect(page.getByRole("heading", { level: 2, name: en.vaultCardHeading })).toBeVisible();
    await expect(page.getByText(en.vaultCardNote)).toBeVisible();
    await expect(page.getByText("Card form stand-in")).toBeVisible();
    // The token left the address before Stripe.js loaded (D-152 amendment, for the Vault).
    expect(
      await page.evaluate(
        () => (window as never as { __stripe: { pathAtLoad: string } }).__stripe.pathAtLoad,
      ),
    ).toBe("/l/vault");
    expect(new URL(page.url()).pathname).toBe("/l/vault");
    for (const url of asked) expect(url).not.toContain(TOKEN);
    await expectAccessible(page);

    await page.getByRole("button", { name: en.vaultSaveCard }).click();
    await expect(h1(page)).toHaveText(en.vaultAddingTitle);
    await expect(page.getByText(en.vaultAddingBody)).toBeVisible();
    const stripe = await page.evaluate(
      () =>
        (window as never as { __stripe: { confirmed: string[]; clientSecret: string } }).__stripe,
    );
    expect(stripe.confirmed).toEqual([`${new URL(page.url()).origin}/l/vault`]);
    expect(stripe.clientSecret).toBe(secret);
    await expectAccessible(page);

    // Open again: the link loads as a new page, so the PIN is never typed where Stripe.js ran
    // (docs/SECURITY.md); the new card is the webhook's to save.
    await page.getByRole("button", { name: en.vaultOpenButton }).click();
    await expect(pinField(page)).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(`/l/${TOKEN}`);
    expect(await page.evaluate(() => "__stripe" in window || "Stripe" in window)).toBe(false);
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.vaultOpenButton }).click();
    await expect(page.getByText("Visa •••• 4242")).toBeVisible();

    expect(bodies(gw, "resolveLink")).toHaveLength(2);
    expect(bodies(gw, "verifyVaultPin")).toEqual([
      { pin: PIN, action: "open" },
      { pin: PIN, action: "add_card" },
      { pin: PIN, action: "open" },
    ]);
    expect(bodies(gw, "startCardSetup")).toEqual([{ vaultPass: pass(2) }]);
    for (const c of gw.calls) expect(c.headers["x-link-token"]).toBe(TOKEN);
    await expectNoCspViolations(page, csp);
  });

  test("Back from Stripe's form loads the link again: no PIN is ever typed where Stripe.js ran", async ({
    page,
  }) => {
    await fakeStripe(page);
    const gw = await fakeServices(
      page,
      vault({ [`${WALLET}/startCardSetup`]: { body: { clientSecret: "seti_1E2e_secret_E2e" } } }),
    );
    await openVault(page);
    await page.getByRole("button", { name: en.vaultAdd }).click();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.getByText("Card form stand-in")).toBeVisible();
    expect(await page.evaluate(() => "__stripe" in window)).toBe(true);

    await page.getByRole("button", { name: en.back }).click();
    await expect(h1(page)).toHaveText(en.vaultTitle);
    await expect(pinField(page)).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(`/l/${TOKEN}`);
    expect(await page.evaluate(() => "__stripe" in window || "Stripe" in window)).toBe(false);
    expect(bodies(gw, "resolveLink")).toHaveLength(2);
  });

  test("while Stripe confirms the card, Back waits: the page is never reloaded mid-confirmation", async ({
    page,
  }) => {
    await fakeStripe(page);
    await fakeServices(
      page,
      vault({ [`${WALLET}/startCardSetup`]: { body: { clientSecret: "seti_1E2e_secret_E2e" } } }),
    );
    await openVault(page);
    await page.getByRole("button", { name: en.vaultAdd }).click();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.getByText("Card form stand-in")).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { __stripeHold: boolean }).__stripeHold = true;
    });

    await page.getByRole("button", { name: en.vaultSaveCard }).click();
    await expect(page.getByRole("button", { name: en.back })).toBeDisabled();
    await page.evaluate(() => {
      (window as unknown as { __stripeRelease: () => void }).__stripeRelease();
    });
    await expect(h1(page)).toHaveText(en.vaultAddingTitle);
  });

  test("focus follows the page: the list's heading once the PIN opens it, a change's, the list's after Back, the card form's after Continue", async ({
    page,
  }) => {
    await fakeStripe(page);
    await fakeServices(
      page,
      vault({ [`${WALLET}/startCardSetup`]: { body: { clientSecret: "seti_1E2e_secret_E2e" } } }),
    );
    await openVault(page);
    await expect(h1(page)).toBeFocused();
    await page.getByRole("button", { name: "Make default: Mastercard ending in 5100" }).click();
    await expect(h1(page)).toBeFocused();
    await page.getByRole("button", { name: en.back }).click();
    await expect(page.getByRole("heading", { level: 2, name: en.vaultCardsHeading })).toBeVisible();
    await expect(h1(page)).toBeFocused();
    await page.getByRole("button", { name: en.vaultAdd }).click();
    await expect(h1(page)).toBeFocused();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.getByText("Card form stand-in")).toBeVisible();
    await expect(h1(page)).toBeFocused();
  });

  test("leaving a change forgets its key: the same change later is a new one", async ({ page }) => {
    const gw = await fakeServices(
      page,
      vault({
        [`${WALLET}/setDefaultCard`]: (_b, n) =>
          n === 1 ? DROPPED : n === 2 ? err("APPROVAL_INVALID", 403) : { body: { ok: true } },
      }),
    );
    await openVault(page);
    const makeDefault = page.getByRole("button", {
      name: "Make default: Mastercard ending in 5100",
    });
    await makeDefault.click();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.vaultDefaultButton }).click();
    await page.getByRole("button", { name: en.tryAgain }).click();
    await expect(page.locator("main").getByText(en.pinResend)).toBeVisible();
    await page.getByRole("button", { name: en.back }).click();
    await makeDefault.click();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.vaultDefaultButton }).click();
    await expect(
      page.getByText("Mastercard ending in 5100 is now your default card."),
    ).toBeVisible();
    const keys = bodies(gw, "setDefaultCard").map(
      (b) => (b as { idempotencyKey: string }).idempotencyKey,
    );
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  test("at 10 cards, adding is refused with the cap", async ({ page }) => {
    await fakeServices(page, vault({ [`${WALLET}/startCardSetup`]: err("LIMIT_EXCEEDED", 409) }));
    await openVault(page);
    await page.getByRole("button", { name: en.vaultAdd }).click();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.getByText(en.vaultFull)).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: en.vaultCardsHeading })).toBeVisible();
  });

  test("in French", async ({ page }) => {
    await fakeServices(page, vault({}, "fr"));
    await page.goto(PAGE);
    await expect(h1(page)).toHaveText(fr.vaultTitle);
    await pinField(page, fr.pinLabel).fill(PIN);
    await page.getByRole("button", { name: fr.vaultOpenButton }).click();
    await expect(page.getByRole("heading", { level: 2, name: fr.vaultCardsHeading })).toBeVisible();
    await expect(page.getByText("Visa •••• 4242")).toBeVisible();
    await expect(page.locator(".sp-mark")).toHaveText([fr.vaultDefault]);
    await expect(
      page.getByRole("heading", { level: 2, name: fr.vaultPointsHeading }),
    ).toBeVisible();
    await expectAccessible(page);
  });
});

test("/l/vault after a reload: its own state in English and French, nothing to do", async ({
  page,
}) => {
  const outside: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("stripe.com") || r.url().includes("/l/api/")) outside.push(r.url());
  });
  const csp = await watchCsp(page);
  const res = await page.goto("/l/vault");
  expect(res?.status()).toBe(200);
  const english = page.locator("[lang='en-CA']");
  const french = page.locator("[lang='fr-CA']");
  await expect(english.getByRole("heading", { level: 1 })).toHaveText(en.vaultReloadTitle);
  await expect(english.getByText(en.vaultReloadBody)).toBeVisible();
  await expect(french.getByRole("heading", { level: 2 })).toHaveText(fr.vaultReloadTitle);
  await expect(page.getByText(en.invalidTitle)).toHaveCount(0);
  await expect(page.locator("main button, main form, main input")).toHaveCount(0);
  await expectAccessible(page);
  await expectNoCspViolations(page, csp);
  expect(outside).toEqual([]);
});

test.describe("the approve page's card (D-156 item 8)", () => {
  const approve = (cards: Routes): Routes => ({
    [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
    "order-booking-service/getStatus": { body: ORDER },
    [`${AUTH}/verifyPin`]: { body: { ok: true } },
    ...cards,
  });

  test("names the default card, a card chosen for this order only travels with the PIN", async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    const gw = await fakeServices(page, approve(TWO_CARDS));
    await page.goto(PAGE);
    await expect(h1(page)).toHaveText(en.approveTitle);
    await expect(page.getByText(en.approvePayingWith)).toBeVisible();
    await expect(page.locator(".sp-paying__card")).toContainText("Visa •••• 4242");
    await page.getByRole("button", { name: en.approveChangeLabel }).click();

    await expect(h1(page)).toHaveText(en.approveChooseTitle);
    await expect(page.getByText(en.approveChooseBody)).toBeVisible();
    await expect(page.getByRole("radio")).toHaveCount(2);
    // Each radio is named by its visible words without the dots (WCAG 2.5.3).
    await expect(page.getByRole("radio", { name: "Mastercard 5100", exact: true })).toHaveCount(1);
    await expect(page.getByRole("radio", { name: /Visa/ })).toBeChecked();
    await expectAccessible(page);
    // Back keeps the card shown: a pick counts only with "Use this card".
    await page.getByRole("radio", { name: /Mastercard/ }).check();
    await page.getByRole("button", { name: en.back }).click();
    await expect(page.locator(".sp-paying__card")).toContainText("Visa •••• 4242");
    await page.getByRole("button", { name: en.approveChangeLabel }).click();
    await expect(page.getByRole("radio", { name: /Visa/ })).toBeChecked();
    await page.getByRole("radio", { name: /Mastercard/ }).check();
    await page.getByRole("button", { name: en.approveChooseButton }).click();

    await expect(h1(page)).toHaveText(en.approveTitle);
    await expect(page.locator(".sp-paying__card")).toContainText("Mastercard •••• 5100");
    await page.getByRole("button", { name: "Approve $40.69" }).click();
    await expect(
      page.getByText("Your PIN approves $40.69 on Mastercard ending in 5100 for this order."),
    ).toBeVisible();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: "Confirm $40.69" }).click();
    await expect(h1(page)).toHaveText(en.approveDoneTitle);

    expect(bodies(gw, "verifyPin")).toEqual([{ pin: PIN, savedCardId: MASTERCARD }]);
    expect(bodies(gw, "listCards")).toEqual([{}]);
    // Never the expiry before the PIN (docs/AUTH.md §2's identity check).
    expect(await page.content()).not.toMatch(/\d\d\/\d\d/);
    await expectNoCspViolations(page, csp);
  });

  test("a rate-limited PIN says to wait; Try again asks for the PIN in its emptied, focused field, never sends it", async ({
    page,
  }) => {
    const gw = await fakeServices(page, {
      ...approve(TWO_CARDS),
      [`${AUTH}/verifyPin`]: (_b, n) =>
        n === 1 ? err("RATE_LIMITED", 429) : { body: { ok: true } },
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Approve $40.69" }).click();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: "Confirm $40.69" }).click();
    await expect(h1(page)).toHaveText(en.slowDownTitle);
    await page.getByRole("button", { name: en.tryAgain }).click();
    await expect(page.locator("main").getByText(en.pinResend)).toBeVisible();
    await expect(pinField(page)).toBeFocused();
    await expect(pinField(page)).toHaveValue("");
    expect(bodies(gw, "verifyPin")).toHaveLength(1);
    await pinField(page).fill(PIN);
    expect(bodies(gw, "verifyPin")).toHaveLength(1);
    await page.getByRole("button", { name: "Confirm $40.69" }).click();
    await expect(h1(page)).toHaveText(en.approveDoneTitle);
    expect(bodies(gw, "verifyPin")).toEqual([
      { pin: PIN, savedCardId: VISA },
      { pin: PIN, savedCardId: VISA },
    ]);
  });

  test("one card offers no Change and is sent with the PIN", async ({ page }) => {
    const one: Routes = {
      [`${WALLET}/listCards`]: {
        body: { cards: [{ cardId: VISA, brand: "visa", last4: "4242", isDefault: true }] },
      },
    };
    const gw = await fakeServices(page, approve(one));
    await page.goto(PAGE);
    await expect(page.locator(".sp-paying__card")).toContainText("Visa •••• 4242");
    await expect(page.getByRole("button", { name: en.approveChangeLabel })).toHaveCount(0);
    await page.getByRole("button", { name: "Approve $40.69" }).click();
    await pinField(page).fill(PIN);
    await page.getByRole("button", { name: "Confirm $40.69" }).click();
    await expect(h1(page)).toHaveText(en.approveDoneTitle);
    expect(bodies(gw, "verifyPin")).toEqual([{ pin: PIN, savedCardId: VISA }]);
  });

  for (const [name, cards] of [
    ["with no saved card", NO_CARDS],
    [
      "with a card that lost its id",
      {
        [`${WALLET}/listCards`]: {
          body: { cards: [{ brand: "visa", last4: "4242", isDefault: true }] },
        },
      },
    ],
  ] as const) {
    test(`${name}: no PIN is asked, Dovo pays by link instead (rule 8)`, async ({ page }) => {
      const csp = await watchCsp(page);
      const gw = await fakeServices(page, approve(cards));
      await page.goto(PAGE);
      await expect(h1(page)).toHaveText(en.approveNoCardTitle);
      await expect(page.getByText(en.approveNoCardBody)).toBeVisible();
      await expect(page.locator("#pin")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Approve $40.69" })).toHaveCount(0);
      expect(bodies(gw, "verifyPin")).toEqual([]);
      await expectAccessible(page);
      await expectNoCspViolations(page, csp);
    });
  }

  for (const [code, status, title] of [
    ["FORBIDDEN", 403, en.retryTitle],
    ["NOT_FOUND", 404, en.invalidTitle],
  ] as const) {
    test(`cards refused (${code}): its page state, no PIN asked, since the card can't be shown (rule 8)`, async ({
      page,
    }) => {
      const gw = await fakeServices(page, approve({ [`${WALLET}/listCards`]: err(code, status) }));
      await page.goto(PAGE);
      await expect(h1(page)).toHaveText(title);
      await expect(page.getByRole("button", { name: "Approve $40.69" })).toHaveCount(0);
      await expect(page.locator("#pin")).toHaveCount(0);
      expect(bodies(gw, "listCards")).toHaveLength(1);
      expect(bodies(gw, "verifyPin")).toEqual([]);
    });
  }

  test("a dropped cards answer offers Try again, which reads the order and the cards again", async ({
    page,
  }) => {
    const gw = await fakeServices(
      page,
      approve({
        [`${WALLET}/listCards`]: (_b, n) =>
          n === 1 ? DROPPED : (TWO_CARDS[`${WALLET}/listCards`] as never),
      }),
    );
    await page.goto(PAGE);
    await expect(h1(page)).toHaveText(en.retryTitle);
    await page.getByRole("button", { name: en.tryAgain }).click();
    await expect(page.locator(".sp-paying__card")).toContainText("Visa •••• 4242");
    expect(bodies(gw, "listCards")).toHaveLength(2);
  });
});
