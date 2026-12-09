import { type Page, expect, test } from "@playwright/test";

import { MESSAGES, fill } from "../src/lib/i18n";
import {
  BOOKING,
  DROPPED,
  FINAL_HASH as HASH,
  FINAL_HIGHER as HIGHER,
  FINAL_QUOTE as QUOTE,
  PAGE,
  type Routes,
  err,
  expectAccessible,
  expectNoCspViolations,
  fakeServices,
  view,
  watchCsp,
} from "./fake";

/**
 * The booking pages (D-166 items 17, 18; D-169; D-184) on the real Worker build, the gateway faked
 * in the browser as for every page that reads order-booking (e2e-real runs no order-booking yet):
 * the final price (approve, decline, the difference, every state), the late cancel (the PIN) and
 * the booking on the tracking page. axe AA on every screen reached; a CSP violation fails.
 */

const en = MESSAGES.en;
const fr = MESSAGES.fr;
const AUTH = "auth-security-service";
const OB = "order-booking-service";

const OLD_HASH = "d".repeat(64);

function finalPrice(
  quote: unknown,
  extra: Routes = {},
  link: Record<string, unknown> = {},
): Routes {
  return {
    [`${AUTH}/resolveLink`]: view("final_price", { summaryHash: HASH, ...link }),
    [`${OB}/getFinalQuote`]: { body: quote },
    ...extra,
  };
}

async function heading(page: Page, text: string): Promise<void> {
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text);
}

test.describe("final price", () => {
  test("within what was approved: the job, the price, then Approve with the hash shown", async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    const gw = await fakeServices(
      page,
      finalPrice(QUOTE, {
        [`${OB}/answerFinalQuote`]: {
          body: { ref: "B2210", status: "FINAL_APPROVED", next: "none" },
        },
      }),
    );
    await page.goto(PAGE);
    await heading(page, en.finalTitle);
    await expect(page.getByText(QUOTE.work)).toBeVisible();
    await expect(page.getByText(en.finalSame)).toBeVisible();
    await expect(page.getByText(en.finalExtra)).toHaveCount(0);
    await expectAccessible(page);
    await page.getByRole("button", { name: "Approve $138.43" }).click();
    await heading(page, en.finalApprovedTitle);
    const answers = gw.calls.filter((c) => c.path === `${OB}/answerFinalQuote`);
    expect(answers).toHaveLength(1);
    const body = answers[0]?.body as Record<string, unknown>;
    expect(body).toMatchObject({ summaryHash: HASH, answer: "approve" });
    expect(Object.keys(body).sort()).toEqual(["answer", "idempotencyKey", "summaryHash"]);
    await expectAccessible(page);
    await expectNoCspViolations(page, csp);
  });

  test("higher: the difference is shown, and approving says Dovo texts its pay link", async ({
    page,
  }) => {
    await fakeServices(
      page,
      finalPrice(HIGHER, {
        [`${OB}/answerFinalQuote`]: {
          body: { ref: "B2210", status: "FINAL_APPROVED", next: "pay_link_texted" },
        },
      }),
    );
    await page.goto(PAGE);
    await heading(page, en.finalTitle);
    await expect(page.getByText(en.finalApproved, { exact: true })).toBeVisible();
    await expect(page.locator(".sp-fees__list--total", { hasText: en.finalExtra })).toContainText(
      "$45.20",
    );
    await page.getByRole("button", { name: "Approve $183.63" }).click();
    await heading(page, en.finalPayTitle);
    await expect(page.getByText(fill(en.finalPayBody, { extra: "$45.20" }))).toBeVisible();
    // Never a payment page here: the difference's link goes by text (D-169 item 6).
    expect(page.url()).toContain("/l/");
    await expectAccessible(page);
  });

  test("a total lower than approved is not offered (order-booking would charge the approved amount)", async ({
    page,
  }) => {
    await fakeServices(
      page,
      finalPrice({
        ...QUOTE,
        totals: { ...QUOTE.totals, totalCents: 12000 },
        approvedCents: 13843,
      }),
    );
    await page.goto(PAGE);
    await heading(page, en.finalNotApprovableTitle);
    await expect(page.getByRole("button", { name: /Approve/ })).toHaveCount(0);
  });

  // The owner, 2026-12-08 (review M4 of D-186): "yes ask are you sure". Decline opens Astryx's
  // AlertDialog saying what declining does; only "Yes, decline" sends the answer.
  const answers = (gw: { calls: { path: string; body: unknown }[] }) =>
    gw.calls.filter((c) => c.path === `${OB}/answerFinalQuote`);

  for (const [revision, body] of [
    [1, en.finalDeclineConfirmRevisable],
    [2, fill(en.finalDeclineConfirmFinal, { approved: "$138.43" })],
  ] as const) {
    test(`revision ${String(revision)}: Decline asks first; Go back and Escape send nothing`, async ({
      page,
    }) => {
      const csp = await watchCsp(page);
      const gw = await fakeServices(page, finalPrice({ ...QUOTE, revision }));
      await page.goto(PAGE);
      const decline = page.getByRole("button", { name: en.finalDecline, exact: true });
      await decline.click();
      const dialog = page.getByRole("alertdialog", { name: en.finalDeclineConfirmTitle });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAccessibleDescription(body);
      // Focus moves into the dialog, on the least destructive choice.
      await expect(dialog.getByRole("button", { name: en.finalDeclineConfirmBack })).toBeFocused();
      await expectAccessible(page);
      await dialog.getByRole("button", { name: en.finalDeclineConfirmBack }).click();
      await expect(dialog).toBeHidden();
      await heading(page, en.finalTitle);
      // By keyboard (WebKit, as Safari, never focuses a clicked button, so focus is checked on the
      // keyboard path): Go back returns focus to Decline, and Escape is Go back.
      await decline.focus();
      await page.keyboard.press("Enter");
      await expect(dialog.getByRole("button", { name: en.finalDeclineConfirmBack })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(dialog).toBeHidden();
      await expect(decline).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(decline).toBeFocused();
      await heading(page, en.finalTitle);
      expect(answers(gw)).toHaveLength(0);
      await expectNoCspViolations(page, csp);
    });
  }

  // On a money screen the prices behind must never read through the confirm (D-192 review). Once
  // its entrance has run, the panel is opaque white: every box from the dialog down is fully
  // opaque, and the dialog's own fill is the theme's white surface.
  test("the decline confirm is an opaque white panel once it has opened", async ({ page }) => {
    await fakeServices(page, finalPrice({ ...QUOTE, revision: 2 }));
    await page.goto(PAGE);
    await page.getByRole("button", { name: en.finalDecline, exact: true }).click();
    const dialog = page.getByRole("alertdialog", { name: en.finalDeclineConfirmTitle });
    await expect(dialog).toBeVisible();
    // The phone's entrance is a script-driven spring that replaces its own animations, so the
    // look is polled until the entrance has run (well under the timeout).
    const look = () =>
      dialog.evaluate((el) => ({
        fill: getComputedStyle(el).backgroundColor,
        see: [el, ...el.querySelectorAll("*")]
          .map((node) => getComputedStyle(node).opacity)
          .filter((o) => o !== "1"),
      }));
    await expect.poll(look, { timeout: 2_000 }).toEqual({ fill: "rgb(255, 255, 255)", see: [] });
  });

  test("revision 1: Yes, decline sends once, and the pro may revise", async ({ page }) => {
    const gw = await fakeServices(
      page,
      finalPrice(QUOTE, {
        [`${OB}/answerFinalQuote`]: { body: { ref: "B2210", status: "STARTED", next: "none" } },
      }),
    );
    await page.goto(PAGE);
    await page.getByRole("button", { name: en.finalDecline, exact: true }).click();
    await page.getByRole("button", { name: en.finalDeclineConfirmYes }).click();
    await heading(page, en.finalDeclinedTitle);
    await expect(
      page.getByText(fill(en.finalDeclinedBody, { pro: QUOTE.vendorName })),
    ).toBeVisible();
    expect(answers(gw)).toHaveLength(1);
    expect(answers(gw)[0]?.body).toMatchObject({ answer: "decline", summaryHash: HASH });
    await expectAccessible(page);
  });

  test("Go back, then Yes: one answer, with the same key as before", async ({ page }) => {
    const gw = await fakeServices(
      page,
      finalPrice(QUOTE, {
        [`${OB}/answerFinalQuote`]: (_b, n) =>
          n === 1 ? DROPPED : { body: { ref: "B2210", status: "STARTED", next: "none" } },
      }),
    );
    await page.goto(PAGE);
    const decline = page.getByRole("button", { name: en.finalDecline, exact: true });
    await decline.click();
    await page.getByRole("button", { name: en.finalDeclineConfirmBack }).click();
    await decline.click();
    await page.getByRole("button", { name: en.finalDeclineConfirmYes }).click();
    await page.getByRole("button", { name: en.tryAgain }).click();
    await heading(page, en.finalDeclinedTitle);
    const keys = answers(gw).map((c) => (c.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  test("a second decline says only the call-out is charged", async ({ page }) => {
    const gw = await fakeServices(
      page,
      finalPrice(
        { ...QUOTE, revision: 2 },
        { [`${OB}/answerFinalQuote`]: { body: { ref: "B2210", status: "DONE", next: "none" } } },
      ),
    );
    await page.goto(PAGE);
    await page.getByRole("button", { name: en.finalDecline, exact: true }).click();
    await page.getByRole("button", { name: en.finalDeclineConfirmYes }).click();
    await expect(
      page.getByText(
        fill(en.finalDeclinedFinalBody, { pro: QUOTE.vendorName, approved: "$138.43" }),
      ),
    ).toBeVisible();
    expect(answers(gw)).toHaveLength(1);
    expect(answers(gw)[0]?.body).toMatchObject({ answer: "decline", summaryHash: HASH });
  });

  test("a dropped answer is sent again with the same key", async ({ page }) => {
    const gw = await fakeServices(
      page,
      finalPrice(QUOTE, {
        [`${OB}/answerFinalQuote`]: (_b, n) =>
          n === 1 ? DROPPED : { body: { ref: "B2210", status: "FINAL_APPROVED", next: "none" } },
      }),
    );
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Approve $138.43" }).click();
    await page.getByRole("button", { name: en.tryAgain }).click();
    await heading(page, en.finalApprovedTitle);
    const keys = gw.calls
      .filter((c) => c.path === `${OB}/answerFinalQuote`)
      .map((c) => (c.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  for (const [name, routes, title] of [
    [
      "a link for an older price: replaced",
      finalPrice(QUOTE, {}, { summaryHash: OLD_HASH }),
      en.finalReplacedTitle,
    ],
    [
      "approved already",
      finalPrice({ ...QUOTE, state: "approved" }),
      en.finalAnsweredApprovedTitle,
    ],
    [
      "declined already",
      finalPrice({ ...QUOTE, state: "declined" }),
      en.finalAnsweredDeclinedTitle,
    ],
    [
      "a price that needs the PIN",
      finalPrice({ ...HIGHER, needsPin: true, savedCard: { brand: "visa", last4: "4242" } }),
      en.finalNotApprovableTitle,
    ],
    [
      "a link amount that is not the difference",
      finalPrice(HIGHER, {}, { amountCents: 4519 }),
      en.finalNotApprovableTitle,
    ],
  ] as const) {
    test(`${name}: its state, and no answer offered`, async ({ page }) => {
      const csp = await watchCsp(page);
      const gw = await fakeServices(page, routes);
      await page.goto(PAGE);
      await heading(page, title);
      await expect(page.getByRole("button")).toHaveCount(1); // the language switch only
      expect(gw.calls.some((c) => c.path === `${OB}/answerFinalQuote`)).toBe(false);
      await expectAccessible(page);
      await expectNoCspViolations(page, csp);
    });
  }

  for (const [code, title] of [
    ["SUMMARY_CHANGED", en.finalReplacedTitle],
    ["INVALID_TRANSITION", en.finalClosedTitle],
    ["LINK_USED", en.usedTitle],
    ["LINK_EXPIRED", en.expiredTitle],
  ] as const) {
    test(`an answer refused with ${code} shows its state`, async ({ page }) => {
      await fakeServices(page, finalPrice(QUOTE, { [`${OB}/answerFinalQuote`]: err(code, 409) }));
      await page.goto(PAGE);
      await page.getByRole("button", { name: "Approve $138.43" }).click();
      await heading(page, title);
      if (code === "LINK_USED") await expect(page.getByText(en.finalUsedBody)).toBeVisible();
      await expectAccessible(page);
    });
  }

  test("a final_price link opens even with a locked PIN: the customer can always answer", async ({
    page,
  }) => {
    await fakeServices(page, {
      ...finalPrice(QUOTE),
      [`${AUTH}/resolveLink`]: view("final_price", { summaryHash: HASH, pinState: "locked" }),
    });
    await page.goto(PAGE);
    await heading(page, en.finalTitle);
  });

  test("in French", async ({ page }) => {
    await fakeServices(page, {
      ...finalPrice(HIGHER),
      [`${AUTH}/resolveLink`]: view("final_price", { summaryHash: HASH, locale: "fr" }),
    });
    await page.goto(PAGE);
    await heading(page, fr.finalTitle);
    await expect(page.getByRole("button", { name: /^Approuver 183,63\s\$$/ })).toBeVisible();
    await page.getByRole("button", { name: fr.finalDecline, exact: true }).click();
    const dialog = page.getByRole("alertdialog", { name: fr.finalDeclineConfirmTitle });
    await expect(dialog).toHaveAccessibleDescription(fr.finalDeclineConfirmRevisable);
    await expect(dialog.getByRole("button", { name: fr.finalDeclineConfirmYes })).toBeVisible();
    await expect(dialog.getByRole("button", { name: fr.finalDeclineConfirmBack })).toBeFocused();
    await expectAccessible(page);
  });

  test("in French, a revised price says the job ends at the approved amount", async ({ page }) => {
    await fakeServices(page, {
      ...finalPrice({ ...QUOTE, revision: 2 }),
      [`${AUTH}/resolveLink`]: view("final_price", { summaryHash: HASH, locale: "fr" }),
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: fr.finalDecline, exact: true }).click();
    const dialog = page.getByRole("alertdialog", { name: fr.finalDeclineConfirmTitle });
    await expect(dialog).toContainText(/138,43\s\$/);
    await expectAccessible(page);
  });
});

function lateCancel(extra: Routes = {}, link: Record<string, unknown> = {}): Routes {
  return {
    [`${AUTH}/resolveLink`]: view("late_cancel", { amountCents: 13843, ...link }),
    [`${OB}/getStatus`]: { body: BOOKING },
    ...extra,
  };
}

test.describe("late cancel", () => {
  test("the booking and what is kept, then the PIN confirms; no card is sent", async ({ page }) => {
    const csp = await watchCsp(page);
    const gw = await fakeServices(
      page,
      lateCancel({
        [`${AUTH}/verifyPin`]: (body) =>
          (body as { pin: string }).pin === "4826" ? { body: { ok: true } } : err("PIN_INCORRECT"),
      }),
    );
    await page.goto(PAGE);
    await heading(page, en.lateTitle);
    await expect(page.getByText(fill(en.lateBody, { amount: "$138.43" }))).toBeVisible();
    await expect(page.getByText("Leaking kitchen tap")).toBeVisible();
    await expectAccessible(page);
    await page.getByRole("button", { name: en.lateCancel }).click();
    await heading(page, en.approvePinTitle);
    const pin = page.getByLabel(en.pinLabel, { exact: true });
    await pin.fill("1111");
    await page.getByRole("button", { name: en.latePinButton }).click();
    await expect(page.locator("main").getByText(en.pinIncorrect)).toBeVisible();
    await pin.fill("4826");
    await page.getByRole("button", { name: en.latePinButton }).click();
    await heading(page, en.lateDoneTitle);
    const pins = gw.calls.filter((c) => c.path === `${AUTH}/verifyPin`);
    expect(pins.map((c) => c.body)).toEqual([{ pin: "1111" }, { pin: "4826" }]);
    await expectAccessible(page);
    await expectNoCspViolations(page, csp);
  });

  test("Keep my booking changes nothing", async ({ page }) => {
    const gw = await fakeServices(page, lateCancel());
    await page.goto(PAGE);
    await page.getByRole("button", { name: en.lateKeep }).click();
    await heading(page, en.lateKeptTitle);
    expect(gw.calls.some((c) => c.path === `${AUTH}/verifyPin`)).toBe(false);
  });

  for (const [name, routes] of [
    ["an amount that is not the booking's total", lateCancel({}, { amountCents: 100 })],
    [
      "a booking already started",
      lateCancel({ [`${OB}/getStatus`]: { body: { ...BOOKING, status: "STARTED" } } }),
    ],
  ] as const) {
    test(`${name}: can't be cancelled here, no PIN asked`, async ({ page }) => {
      await fakeServices(page, routes);
      await page.goto(PAGE);
      await heading(page, en.lateNotCancellableTitle);
      await expect(page.getByLabel(en.pinLabel, { exact: true })).toHaveCount(0);
      await expectAccessible(page);
    });
  }

  test("a locked PIN says to ask Dovo, with no reset link to text", async ({ page }) => {
    await fakeServices(page, lateCancel({}, { pinState: "locked" }));
    await page.goto(PAGE);
    await heading(page, en.lockedTitle);
    await expect(page.getByText(en.lateLockedBody)).toBeVisible();
    await expect(page.getByRole("button", { name: en.lockedAction })).toHaveCount(0);
    await expectAccessible(page);
  });
});

test.describe("tracking a booking", () => {
  test("the service, the pro and the time, and how to cancel while it can be", async ({ page }) => {
    const csp = await watchCsp(page);
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("track"),
      [`${OB}/getStatus`]: { body: BOOKING },
    });
    await page.goto(PAGE);
    await heading(page, fill(en.trackTitleBooking, { ref: "B2210" }));
    await expect(page.getByText("Leaking kitchen tap")).toBeVisible();
    await expect(page.getByText(en.bookingWhen)).toBeVisible();
    await expect(page.getByText(en.trackCancelTitle)).toBeVisible();
    await expect(page.getByText(en.trackReportTitle)).toHaveCount(0);
    await expect(page.getByText(en.summaryDelivery)).toHaveCount(0);
    await expectAccessible(page);
    await expectNoCspViolations(page, csp);
  });

  // The owner, 2026-12-08: once the service is rendered it can only be disputed, never cancelled.
  for (const status of ["STARTED", "FINAL_QUOTE_PENDING", "DONE", "NO_SHOW"]) {
    test(`${status}: no cancel, report a problem instead`, async ({ page }) => {
      await fakeServices(page, {
        [`${AUTH}/resolveLink`]: view("track"),
        [`${OB}/getStatus`]: {
          body: {
            ...BOOKING,
            status,
            timeline: [...BOOKING.timeline, { status, at: "2026-12-09T19:10:00Z" }],
          },
        },
      });
      await page.goto(PAGE);
      await heading(page, fill(en.trackTitleBooking, { ref: "B2210" }));
      await expect(page.getByText(en.trackReportTitle)).toBeVisible();
      await expect(page.getByText(en.trackCancelTitle)).toHaveCount(0);
      await expect(page.getByRole("button", { name: /cancel/i })).toHaveCount(0);
      await expectAccessible(page);
    });
  }

  // order-booking's getStatus does not send the booking view yet (docs/PENDING.md): the pro and
  // the price only.
  test("without the booking view: the pro and the price only", async ({ page }) => {
    const { booking: _omit, ...noView } = BOOKING;
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("track"),
      [`${OB}/getStatus`]: { body: { ...noView, status: "DONE" } },
    });
    await page.goto(PAGE);
    await heading(page, fill(en.trackTitleBooking, { ref: "B2210" }));
    await expect(page.getByText(BOOKING.vendorName)).toBeVisible();
    await expect(page.getByText(en.bookingWhen)).toHaveCount(0);
    await expect(page.getByText("$138.43")).toBeVisible();
  });

  test("after an approved higher price, the total is the final price", async ({ page }) => {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("track"),
      [`${OB}/getStatus`]: {
        body: {
          ...BOOKING,
          status: "DONE",
          booking: {
            ...BOOKING.booking,
            finalQuote: {
              totals: HIGHER.totals,
              approvedCents: 13843,
              state: "approved",
              revision: 1,
            },
          },
        },
      },
    });
    await page.goto(PAGE);
    await heading(page, fill(en.trackTitleBooking, { ref: "B2210" }));
    await expect(page.getByText("$183.63")).toBeVisible();
    await expect(page.getByText("$138.43")).toHaveCount(0);
  });
});
