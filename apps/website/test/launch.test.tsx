import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { SecurityPolicyPage } from "../src/components/SecurityPolicyPage";
import { StopPage } from "../src/components/StopPage";
import { LandingPage } from "../src/components/landing/LandingPage";
import { StartPage } from "../src/components/start/StartPage";
import { CHANNELS, type ChannelDefinition } from "../src/config/channels";
import {
  CLAIMS,
  type LaunchClaim,
  assertLaunchReady,
  channelsFor,
  launchBlockers,
  marksShownInProduction,
} from "../src/config/launch";
import { placeholdersInUse } from "../src/config/site";
import { en } from "../src/content/en";
import { fr } from "../src/content/fr";
import { startView } from "../src/lib/start-page";

vi.mock("next/font/local", () => ({
  default: () => ({ className: "font", variable: "font-variable", style: {} }),
}));

const ANDROID =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * The markup of the pages that make product claims (the landing page, `/start` on a phone and a
 * computer, the security note and `/stop`), with the channels a build shows: by default every one, as
 * local and staging do.
 */
function pagesMarkup(lang: "en" | "fr", channels?: readonly ChannelDefinition[]): string {
  const landing = renderToStaticMarkup(
    <LandingPage copy={lang === "fr" ? fr : en} {...(channels ? { channels } : {})} />,
  );
  const starts = [ANDROID, DESKTOP].map((ua) =>
    renderToStaticMarkup(
      <StartPage
        lang={lang}
        {...startView(lang, {}, new Headers({ "user-agent": ua }))}
        {...(channels ? { channels } : {})}
      />,
    ),
  );
  const security = renderToStaticMarkup(<SecurityPolicyPage lang={lang} />);
  const stop = renderToStaticMarkup(<StopPage lang={lang} device="desktop" />);
  return [landing, ...starts, security, stop].join(" ");
}

const textOf = (html: string): string => html.replace(/<[^>]+>/g, " ");

const markup = { en: pagesMarkup("en"), fr: pagesMarkup("fr") };
const text = { en: textOf(markup.en), fr: textOf(markup.fr) };

/** The claims with some made ready, for the cases the real register cannot show yet. */
function withReady(...ids: string[]): LaunchClaim[] {
  return CLAIMS.map((c) => (ids.includes(c.id) ? { ...c, ready: true } : c));
}

/** The channels with WhatsApp shown as its name alone (no glyph). */
const WHATSAPP_WORD_ONLY: readonly ChannelDefinition[] = CHANNELS.map((c) =>
  c.id === "whatsapp" ? { ...c, icon: { kind: "none" } } : c,
);

const claimBlockers = (blockers: string[]): string[] =>
  blockers.filter((b) => b.startsWith("claim not yet true: "));

describe("the claims register (src/config/launch.ts)", () => {
  it.each(CLAIMS.map((c) => [c.id, c] as const))(
    "%s is still on the page in both languages (remove it here when the copy drops it)",
    (_id, claim) => {
      // A permission to show a file (a mark, the mascot) names the file; every other claim, words.
      const where = claim.mark !== undefined || claim.evidenceIn === "markup" ? markup : text;
      expect(where.en).toMatch(claim.evidence.en);
      expect(where.fr).toMatch(claim.evidence.fr);
      expect(claim.steps.length).toBeGreaterThan(0);
      for (const step of claim.steps) expect(step).toBeGreaterThan(4);
    },
  );

  it("blocks production on the example phone's RCS card and on the mascot images' terms (D-155)", () => {
    const blockers = claimBlockers(launchBlockers());
    // iPhones get RCS only where the carrier supports business RCS (docs/OPEN_ITEMS.md).
    expect(blockers).toContain("claim not yet true: rcs-rich-card (step 8, 16)");
    expect(blockers).toContain("claim not yet true: mascot-image-rights (step 23)");
  });

  it("gives every channel a claim, and every mark a channel shows one permission claim", () => {
    const ids = new Set(CLAIMS.map((c) => c.id));
    for (const channel of CHANNELS) {
      expect(ids.has(channel.claim), channel.id).toBe(true);
      if (channel.icon.kind === "mark") {
        const { mark } = channel.icon;
        expect(
          CLAIMS.filter((c) => c.mark === mark),
          mark,
        ).toHaveLength(1);
      }
    }
  });

  it("withholds only claims whose words appear nowhere but in what production leaves out", () => {
    const withheld = CLAIMS.filter((c) => c.whileNotReady === "withhold");
    expect(withheld.map((c) => c.id)).toEqual(["meta-muse"]);
    const production = {
      en: pagesMarkup("en", channelsFor("production")),
      fr: pagesMarkup("fr", channelsFor("production")),
    };
    for (const claim of withheld) {
      expect(claim.ready).toBe(false);
      expect(textOf(production.en)).not.toMatch(claim.evidence.en);
      expect(textOf(production.fr)).not.toMatch(claim.evidence.fr);
    }
  });

  it("keeps security@heydovo.com out of production until its forward is confirmed (D-067)", () => {
    const claim = CLAIMS.find((c) => c.id === "security-contact");
    expect(claim?.ready).toBe(false);
    expect(launchBlockers()).toContain("claim not yet true: security-contact (step 23)");
  });

  it("keeps what `/stop` says of STOP out of production until the code does it (D-253)", () => {
    const blockers = claimBlockers(launchBlockers());
    expect(blockers).toContain("claim not yet true: stop-is-everything (step 8)");
    expect(blockers).toContain("claim not yet true: stop-cancels-waiting (step 13, 16)");
  });

  it("has unique ids", () => {
    expect(new Set(CLAIMS.map((c) => c.id)).size).toBe(CLAIMS.length);
  });
});

describe("the launch gate", () => {
  it("lists every placeholder and every claim not yet true that production cannot leave out", () => {
    const blockers = launchBlockers();
    for (const name of placeholdersInUse()) expect(blockers).toContain(`placeholder: ${name}`);
    const marks = marksShownInProduction();
    for (const claim of CLAIMS.filter((c) => !c.ready)) {
      const blocks =
        claim.mark !== undefined ? marks.has(claim.mark) : claim.whileNotReady !== "withhold";
      expect(
        blockers.some((b) => b.startsWith(`claim not yet true: ${claim.id} `)),
        claim.id,
      ).toBe(blocks);
    }
  });

  it("refuses production while anything is left, and lets local and staging builds through", () => {
    expect(launchBlockers().length).toBeGreaterThan(0);
    expect(() => {
      assertLaunchReady("production");
    }).toThrow(/not ready for production/);
    expect(() => {
      assertLaunchReady("staging");
    }).not.toThrow();
    expect(() => {
      assertLaunchReady("local");
    }).not.toThrow();
  });

  it("fails closed: a build with ENVIRONMENT missing or misspelled never passes", () => {
    for (const environment of [undefined, "", "prod", "Production", "dev"]) {
      expect(() => {
        assertLaunchReady(environment);
      }).toThrow(/ENVIRONMENT must be one of local, staging, production/);
    }
  });

  it.runIf(process.env["ENVIRONMENT"] === "production")(
    "has no placeholder or unbuilt claim left (ENVIRONMENT=production)",
    () => {
      expect(launchBlockers()).toEqual([]);
    },
  );
});

describe("channels in production (D-071)", () => {
  it("renders every channel on local and staging builds, in the decided order", () => {
    for (const environment of ["local", "staging"] as const) {
      expect(channelsFor(environment).map((c) => c.id)).toEqual([
        "text",
        "whatsapp",
        "muse",
        "call",
      ]);
    }
  });

  it("renders in production only the channels whose claim is ready", () => {
    expect(channelsFor("production")).toEqual([]);
    expect(
      channelsFor("production", { claims: withReady("order-by-text", "whatsapp") }).map(
        (c) => c.id,
      ),
    ).toEqual(["text", "whatsapp"]);
    expect(
      channelsFor("production", {
        claims: withReady("order-by-text", "whatsapp", "phone-calls"),
      }).map((c) => c.id),
    ).toEqual(["text", "whatsapp", "call"]);
    expect(
      channelsFor("production", {
        claims: withReady("order-by-text", "whatsapp", "phone-calls", "meta-muse"),
      }).map((c) => c.id),
    ).toEqual(["text", "whatsapp", "muse", "call"]);
  });

  it("fails loudly when a channel names a claim that does not exist", () => {
    const broken: ChannelDefinition[] = [
      { id: "text", claim: "no-such-claim", icon: { kind: "none" } },
    ];
    expect(() => channelsFor("production", { channels: broken })).toThrow(/no-such-claim/);
    expect(() => launchBlockers({ channels: broken })).toThrow(/no-such-claim/);
  });

  it("keeps Muse out of production while meta-muse is not ready, without blocking the build", () => {
    expect(channelsFor("production").some((c) => c.id === "muse")).toBe(false);
    expect(claimBlockers(launchBlockers()).join("\n")).not.toMatch(/meta-muse|muse-mark/);
    // With every other claim and permission ready, only placeholders and legal text would remain.
    const others = CLAIMS.filter((c) => !c.id.includes("muse")).map((c) => c.id);
    expect(claimBlockers(launchBlockers({ claims: withReady(...others) }))).toEqual([]);
    const production = pagesMarkup(
      "en",
      channelsFor("production", { claims: withReady(...others) }),
    );
    expect(production).toContain('data-channel="whatsapp"');
    expect(production).not.toContain('data-channel="muse"');
    expect(production).not.toContain("/images/muse-mark.svg");
    expect(textOf(production)).not.toMatch(/\bMuse\b/);
  });

  it("blocks production while WhatsApp's glyph is shown without the owner's confirmation", () => {
    expect(marksShownInProduction().has("whatsapp")).toBe(true);
    expect(launchBlockers()).toContain("claim not yet true: whatsapp-mark-permission (step 8)");
    expect(() => {
      assertLaunchReady("production");
    }).toThrow(/whatsapp-mark-permission/);
    // Confirmed: no longer a blocker.
    expect(
      claimBlockers(launchBlockers({ claims: withReady("whatsapp-mark-permission") })).join("\n"),
    ).not.toContain("whatsapp-mark-permission");
    // The name alone, without the glyph (channels-v1.md path B): no permission needed.
    expect(marksShownInProduction({ channels: WHATSAPP_WORD_ONLY }).has("whatsapp")).toBe(false);
    expect(
      claimBlockers(launchBlockers({ channels: WHATSAPP_WORD_ONLY })).join("\n"),
    ).not.toContain("whatsapp-mark-permission");
  });

  it("blocks production on Muse's mark only once Muse would be shown there", () => {
    const permission = "claim not yet true: muse-mark-permission (step 22)";
    expect(marksShownInProduction().has("muse")).toBe(false);
    expect(launchBlockers()).not.toContain(permission);
    // Muse built: its mark would be on the page, so the owner's confirmation is needed.
    const built = withReady("meta-muse");
    expect(marksShownInProduction({ claims: built }).has("muse")).toBe(true);
    expect(launchBlockers({ claims: built })).toContain(permission);
    expect(
      launchBlockers({ claims: withReady("meta-muse", "muse-mark-permission") }),
    ).not.toContain(permission);
    // Muse built and shown by its name alone: no permission needed.
    const wordOnly = CHANNELS.map((c) =>
      c.id === "muse" ? { ...c, icon: { kind: "none" } as const } : c,
    );
    expect(launchBlockers({ claims: built, channels: wordOnly })).not.toContain(permission);
  });

  it("renders /start without the channels production leaves out", () => {
    const view = startView("en", {}, new Headers({ "user-agent": ANDROID }));
    const textOnly = channelsFor("production", { claims: withReady("order-by-text") });
    const html = renderToStaticMarkup(<StartPage lang="en" {...view} channels={textOnly} />);
    expect(html).toContain('data-start="messages"');
    expect(html).not.toContain('data-start="whatsapp"');
    expect(html).not.toContain("/images/whatsapp-glyph-56.png");
    expect(html).not.toContain('href="tel:');
    const desktop = renderToStaticMarkup(
      <StartPage
        lang="en"
        {...startView("en", {}, new Headers({ "user-agent": DESKTOP }))}
        channels={textOnly}
      />,
    );
    expect(desktop).not.toContain('data-start="whatsapp"');
    expect(desktop).not.toContain("wa.me");
  });
});
