import { describe, expect, it, vi } from "vitest";

import type { ApiResult } from "../src/lib/api";
import { PIN_CALL, type RunDeps, asksPinAgain, runCall } from "../src/lib/run";

/**
 * What a step does with each answer (src/lib/run.ts, behind `useAction`): the rules every secure
 * page follows, run in CI without a browser. A PIN is never sent again by itself after a lost
 * answer (D-156 item 9), the texted code's run again included.
 */

type Answer = ApiResult<{ ok: true }>;
const OK: Answer = { ok: true, data: { ok: true } };
const refused = (code: string): Answer => ({ ok: false, code });

function deps() {
  const d = {
    setBusy: vi.fn(),
    setError: vi.fn(),
    fail: vi.fn(),
    requireOtp: vi.fn(),
    pause: vi.fn(),
  } satisfies RunDeps;
  return d;
}

/** A call answering each try in turn. */
function answers(first: Answer, ...rest: Answer[]) {
  const list = [first, ...rest];
  let i = 0;
  return vi.fn(() => Promise.resolve(list[Math.min(i++, list.length - 1)] ?? first));
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("runCall", () => {
  it("an answer: busy while it runs, then onOk", async () => {
    const d = deps();
    const onOk = vi.fn();
    expect(await runCall(d, answers(OK), onOk)).toBe(true);
    expect(d.setBusy.mock.calls).toEqual([[true], [false]]);
    expect(onOk).toHaveBeenCalledWith({ ok: true });
  });

  it("a lost answer to a PIN call asks for the PIN again and holds no retry", async () => {
    const d = deps();
    const call = answers(refused("NETWORK"));
    await runCall(d, call, vi.fn(), [], undefined, PIN_CALL);
    expect(d.setError).toHaveBeenLastCalledWith("PIN_RESEND");
    expect(d.pause).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["TURNSTILE", "PIN_UNCHECKED"],
    ["TURNSTILE_FAILED", "PIN_UNCHECKED"],
    ["TURNSTILE_SILENT", "PIN_CHECK_SILENT"],
  ])(
    "a PIN call whose check ended in %s asks for the PIN again, says why, and holds no retry (D-262)",
    async (code, error) => {
      const d = deps();
      const call = answers(refused(code));
      await runCall(d, call, vi.fn(), [], undefined, PIN_CALL);
      expect(d.setError).toHaveBeenLastCalledWith(error);
      expect(asksPinAgain(error)).toBe(true);
      expect(d.pause).not.toHaveBeenCalled();
      expect(call).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["TURNSTILE", "unchecked"],
    ["TURNSTILE_SILENT", "check_silent"],
  ])("any other call whose check ended in %s offers 'Try again'", async (code, state) => {
    const d = deps();
    const call = answers(refused(code), OK);
    const onOk = vi.fn();
    await runCall(d, call, onOk);
    expect(d.pause).toHaveBeenCalledExactlyOnceWith(state, expect.any(Function));
    (d.pause.mock.calls[0]?.[1] as () => void)();
    await settle();
    expect(call).toHaveBeenCalledTimes(2);
    expect(onOk).toHaveBeenCalledOnce();
  });

  it("only a call to be typed again asks for the PIN again", () => {
    expect(asksPinAgain("PIN_RESEND")).toBe(true);
    for (const code of [undefined, "PIN_INCORRECT", "PIN_WEAK", "FORMAT_PIN"])
      expect(asksPinAgain(code)).toBe(false);
  });

  it("after the texted code, a lost answer to the PIN call still asks for the PIN (D-156 item 9)", async () => {
    const d = deps();
    const call = answers(refused("OTP_REQUIRED"), refused("UNAVAILABLE"));
    await runCall(d, call, vi.fn(), [], undefined, PIN_CALL);
    expect(d.requireOtp).toHaveBeenCalledTimes(1);
    // The code is verified: the step runs the call again.
    const again = d.requireOtp.mock.calls[0]?.[0] as () => void;
    again();
    await settle();
    expect(call).toHaveBeenCalledTimes(2);
    expect(d.setError).toHaveBeenLastCalledWith("PIN_RESEND");
    expect(d.pause).not.toHaveBeenCalled();
  });

  it("a PIN call slowed by the rate limit says to wait; Try again asks for the PIN, never sends it", async () => {
    const d = deps();
    const call = answers(refused("RATE_LIMITED"));
    await runCall(d, call, vi.fn(), [], undefined, PIN_CALL);
    expect(d.pause).toHaveBeenCalledTimes(1);
    const [state, retry] = d.pause.mock.calls[0] as [string, () => void];
    expect(state).toBe("slow_down");
    retry();
    await settle();
    expect(call).toHaveBeenCalledTimes(1);
    expect(d.setError).toHaveBeenLastCalledWith("PIN_RESEND");
  });

  it("a lost answer to any other call offers 'Try again' with the same call", async () => {
    const d = deps();
    const onOk = vi.fn();
    const call = answers(refused("RATE_LIMITED"), OK);
    await runCall(d, call, onOk);
    expect(d.pause).toHaveBeenCalledTimes(1);
    const [state, retry] = d.pause.mock.calls[0] as [string, () => void];
    expect(state).toBe("slow_down");
    retry();
    await settle();
    expect(call).toHaveBeenCalledTimes(2);
    expect(onOk).toHaveBeenCalledTimes(1);
  });

  it("after the texted code, a lost answer to a call without a PIN offers 'Try again'", async () => {
    const d = deps();
    const call = answers(refused("OTP_REQUIRED"), refused("NETWORK"));
    await runCall(d, call, vi.fn());
    (d.requireOtp.mock.calls[0]?.[0] as () => void)();
    await settle();
    expect(d.pause).toHaveBeenCalledTimes(1);
    expect(d.setError).not.toHaveBeenCalledWith("PIN_RESEND");
  });

  it("a code the step handles goes to it; a wrong PIN stays by the field; anything else is a page state", async () => {
    const handled = deps();
    const onHandled = vi.fn();
    await runCall(handled, answers(refused("OPEN_HOLDS")), vi.fn(), ["OPEN_HOLDS"], onHandled);
    expect(onHandled).toHaveBeenCalledWith("OPEN_HOLDS");
    expect(handled.fail).not.toHaveBeenCalled();

    const inline = deps();
    await runCall(inline, answers(refused("PIN_INCORRECT")), vi.fn(), [], undefined, PIN_CALL);
    expect(inline.setError).toHaveBeenLastCalledWith("PIN_INCORRECT");

    const page = deps();
    await runCall(page, answers(refused("LINK_EXPIRED")), vi.fn());
    expect(page.fail).toHaveBeenCalledWith("expired");
  });
});
