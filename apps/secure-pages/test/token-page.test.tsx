import { isValidElement } from "react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `/l/[token]`'s server page (src/app/[token]/page.tsx): the Vault page's flag reaches the client
 * page only from the header the Worker sets, `on` meaning on and anything else off (D-156 owner
 * amendment 2026-12-07, item 4). The parts are unit-tested on their own (test/vault-page.test.ts,
 * test/flow.test.ts); this checks the page wires them together, which only the e2e did before.
 */

const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));

vi.mock("next/headers", () => ({
  headers: () => Promise.resolve(requestHeaders.current),
}));

const { default: LinkPage } = await import("../src/app/[token]/page");
const { SecurePage } = await import("../src/components/SecurePage");

interface PageProps {
  initialLocale: string;
  vaultPage: boolean;
}

async function render(init: Record<string, string>): Promise<ReactElement<PageProps>> {
  requestHeaders.current = new Headers(init);
  const element = await LinkPage();
  if (!isValidElement<PageProps>(element)) throw new Error("not an element");
  return element;
}

describe("the [token] page's Vault flag", () => {
  beforeEach(() => {
    requestHeaders.current = new Headers();
  });

  it("renders SecurePage with the flag on when the Worker says on", async () => {
    const element = await render({ "x-heydovo-vault-page": "on" });
    expect(element.type).toBe(SecurePage);
    expect(element.props.vaultPage).toBe(true);
  });

  it.each([
    ["off", { "x-heydovo-vault-page": "off" }],
    ["absent (next dev, outside the Worker)", {}],
    ["true", { "x-heydovo-vault-page": "true" }],
    ["ON", { "x-heydovo-vault-page": "ON" }],
    ["empty", { "x-heydovo-vault-page": "" }],
    ["another header saying on", { "x-vault-page": "on" }],
  ])("keeps the flag off when the header is %s", async (_label, init) => {
    const element = await render(init);
    expect(element.type).toBe(SecurePage);
    expect(element.props.vaultPage).toBe(false);
  });

  it("keeps the language from Accept-Language beside the flag", async () => {
    const element = await render({
      "accept-language": "fr-CA,fr;q=0.9",
      "x-heydovo-vault-page": "on",
    });
    expect(element.props).toEqual({ initialLocale: "fr", vaultPage: true });
  });
});
