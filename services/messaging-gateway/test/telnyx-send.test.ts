import { describe, expect, it } from "vitest";

import { telnyxSender } from "../src/telnyx-send";
import type { Fetch, SenderConfig } from "../src/telnyx-send";
import { FAKE_OUR_NUMBER, FAKE_PROFILE_ID, FAKE_TELNYX_API_KEY } from "./fake-keys";
import { NUMBER, asWorkerd } from "./helpers";

const LINK = "https://heydovo.com/l/abcdefghijABCDEFGHIJ0123456789_-abcdefghijk";
const CONFIG: SenderConfig = {
  apiKey: FAKE_TELNYX_API_KEY,
  from: FAKE_OUR_NUMBER,
  messagingProfileId: FAKE_PROFILE_ID,
  rcsAgentId: "fake_agent_01",
};

/** Telnyx stand-in: records requests, answers with `status` and `body`. */
function recorder(status = 200, body: unknown = { data: { id: "tx-1", type: "RCS" } }) {
  const requests: { url: string; init: RequestInit; json: Record<string, unknown> }[] = [];
  const fetcher: Fetch = (url, init) => {
    requests.push({ url, init, json: JSON.parse(init.body as string) as Record<string, unknown> });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  return { requests, fetcher: asWorkerd(fetcher) };
}

describe("RCS with SMS fallback", () => {
  it("sends the complete plain text as the fallback, link included, with suggestions", async () => {
    const r = recorder();
    const outcome = await telnyxSender(CONFIG, r.fetcher).rcs({
      to: NUMBER,
      text: "New order D4821: 2 items. Accept it?",
      buttons: [
        { id: "va:AAAAAAAAAAAAAAAAAAAAAA", label: "Accept" },
        { id: "va:BBBBBBBBBBBBBBBBBBBBBB", label: "Decline" },
      ],
      linkButton: { label: "Mark ready", url: LINK },
    });
    expect(outcome).toEqual({ ok: true, providerMessageId: "tx-1", channel: "rcs" });
    const [request] = r.requests;
    expect(request?.url).toBe("https://api.telnyx.com/v2/messages/rcs");
    const fallback = request?.json["sms_fallback"] as { from: string; text: string };
    expect(fallback.from).toBe(FAKE_OUR_NUMBER);
    expect(fallback.text).toBe(`New order D4821: 2 items. Accept it?\nMark ready: ${LINK}`);
    expect(request?.json["agent_message"]).toEqual({
      content_message: {
        text: fallback.text,
        suggestions: [
          { reply: { text: "Accept", postback_data: "va:AAAAAAAAAAAAAAAAAAAAAA" } },
          { reply: { text: "Decline", postback_data: "va:BBBBBBBBBBBBBBBBBBBBBB" } },
          {
            action: {
              text: "Mark ready",
              postback_data: "open_link",
              open_url_action: { url: LINK },
            },
          },
        ],
      },
    });
    expect(new Headers(request?.init.headers).get("authorization")).toBe(
      `Bearer ${FAKE_TELNYX_API_KEY}`,
    );
  });

  it("does not repeat a link the text already has; reports SMS when Telnyx fell back", async () => {
    const r = recorder(200, { data: { id: "tx-2", type: "SMS" } });
    const outcome = await telnyxSender(CONFIG, r.fetcher).rcs({
      to: NUMBER,
      text: `Approve with your PIN: ${LINK}`,
      linkButton: { label: "Approve", url: LINK },
    });
    expect((r.requests[0]?.json["sms_fallback"] as { text: string }).text).toBe(
      `Approve with your PIN: ${LINK}`,
    );
    expect(outcome).toMatchObject({ ok: true, channel: "sms" });
  });

  it("goes by SMS while no RCS agent is approved", async () => {
    const r = recorder(200, { data: { id: "tx-3", type: "SMS" } });
    await telnyxSender({ ...CONFIG, rcsAgentId: "" }, r.fetcher).rcs({
      to: NUMBER,
      text: "Ready",
      linkButton: { label: "Track", url: LINK },
    });
    expect(r.requests[0]?.url).toBe("https://api.telnyx.com/v2/messages");
    expect(r.requests[0]?.json).toEqual({
      from: FAKE_OUR_NUMBER,
      to: NUMBER,
      text: `Ready\nTrack: ${LINK}`,
      messaging_profile_id: FAKE_PROFILE_ID,
    });
  });
});

describe("WhatsApp", () => {
  it("reply buttons as an interactive message carrying our id", async () => {
    const r = recorder(200, { data: { id: "tx-4", type: "WHATSAPP" } });
    await telnyxSender(CONFIG, r.fetcher).whatsapp(
      { to: NUMBER, text: "Place it?", buttons: [{ id: "confirm:x", label: "Place order" }] },
      "00000000-0000-7000-8000-000000000009",
    );
    expect(r.requests[0]?.url).toBe("https://api.telnyx.com/v2/messages/whatsapp");
    expect(r.requests[0]?.json["whatsapp_message"]).toEqual({
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: "Place it?" },
        action: { buttons: [{ type: "reply", reply: { id: "confirm:x", title: "Place order" } }] },
      },
      biz_opaque_callback_data: "00000000-0000-7000-8000-000000000009",
    });
  });

  it("a link button, a list, a location request, and plain text when too long", async () => {
    const r = recorder();
    const s = telnyxSender(CONFIG, r.fetcher);
    await s.whatsapp({ to: NUMBER, text: "Pay", linkButton: { label: "Pay now", url: LINK } }, "i");
    await s.whatsapp(
      {
        to: NUMBER,
        text: "Which?",
        list: { buttonLabel: "Choose", rows: [{ id: "v:1", title: "Shop" }] },
      },
      "i",
    );
    await s.whatsapp({ to: NUMBER, text: "Where?", locationRequest: true }, "i");
    await s.whatsapp(
      { to: NUMBER, text: "x".repeat(1100), buttons: [{ id: "a", label: "A" }] },
      "i",
    );
    const types = r.requests.map((q) => {
      const m = q.json["whatsapp_message"] as { type: string; interactive?: { type: string } };
      return m.interactive?.type ?? m.type;
    });
    expect(types).toEqual(["cta_url", "list", "location_request_message", "text"]);
    // The link is in the body text too.
    expect(JSON.stringify(r.requests[0]?.json)).toContain(`Pay\\nPay now: ${LINK}`);
  });

  it("a template with its language and body parameters", async () => {
    const r = recorder();
    await telnyxSender(CONFIG, r.fetcher).whatsappTemplate(
      NUMBER,
      { name: "order_ready_pickup", language: "fr", params: ["Shop", "12,50 $"] },
      "id-1",
    );
    expect(r.requests[0]?.json["whatsapp_message"]).toEqual({
      type: "template",
      biz_opaque_callback_data: "id-1",
      template: {
        name: "order_ready_pickup",
        language: { policy: "deterministic", code: "fr" },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: "Shop" },
              { type: "text", text: "12,50 $" },
            ],
          },
        ],
      },
    });
  });
});

describe("Telnyx's answers", () => {
  it("keeps the error code only; 429 and 503 are retried, no answer is ambiguous", async () => {
    const refused = recorder(403, {
      errors: [{ code: "40300", title: "Blocked", detail: `+12045550123 sent STOP` }],
    });
    const outcome = await telnyxSender(CONFIG, refused.fetcher).sms({ to: NUMBER, text: "x" });
    expect(outcome).toEqual({ ok: false, code: "40300", transient: false });
    expect(JSON.stringify(outcome)).not.toContain("2045550123");
    expect(
      await telnyxSender(CONFIG, recorder(503, {}).fetcher).sms({ to: NUMBER, text: "x" }),
    ).toEqual({ ok: false, code: "http_503", transient: true });
    expect(
      await telnyxSender(CONFIG, recorder(429, {}).fetcher).sms({ to: NUMBER, text: "x" }),
    ).toMatchObject({ transient: true });
    const down: Fetch = () => Promise.reject(new Error("network"));
    expect(await telnyxSender(CONFIG, down).sms({ to: NUMBER, text: "x" })).toEqual({
      ok: false,
      code: "provider_unreachable",
      transient: false,
      ambiguous: true,
    });
  });

  it("never follows a redirect: the body and key go only to api.telnyx.com; a 3xx is a plain failure", async () => {
    const moved = recorder(301, {});
    const outcome = await telnyxSender(CONFIG, moved.fetcher).sms({ to: NUMBER, text: "x" });
    expect(outcome).toEqual({ ok: false, code: "http_301", transient: false });
    expect(moved.requests).toHaveLength(1);
    expect(new URL(moved.requests[0]?.url ?? "").host).toBe("api.telnyx.com");
    expect(moved.requests[0]?.init.redirect).toBe("manual");
  });

  it("accepted without a readable id is still sent (its receipts cannot be matched)", async () => {
    const outcome = await telnyxSender(CONFIG, recorder(200, { data: {} }).fetcher).sms({
      to: NUMBER,
      text: "x",
    });
    expect(outcome).toEqual({ ok: true, providerMessageId: undefined, channel: "sms" });
  });
});
