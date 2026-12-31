import type { CodeCaps } from "../src/worker/code-cap";

/**
 * The Worker of test/code-cap-object.test.ts: the portal's real counter object, called over RPC as
 * the portal calls it, with a clock the test can move. Only a test runs it.
 */
export { CodeCapObject } from "../src/worker/code-cap-object";

const real = Date.now.bind(Date);
let moved = 0;
Date.now = () => real() + moved;

export default {
  /** `times` tries on `name`'s counter, all at once, `ms` from now; `right` gives the first back. */
  async fetch(request: Request, env: { VP_CODE_CAP: CodeCaps }): Promise<Response> {
    const asked = new URL(request.url).searchParams;
    moved = Number(asked.get("ms"));
    const cap = env.VP_CODE_CAP.getByName(asked.get("name") ?? "");
    const tries = await Promise.all(
      Array.from({ length: Number(asked.get("times")) }, () => cap.take()),
    );
    moved = 0;
    const [first] = tries;
    if (asked.has("right") && first?.isAllowed === true) await cap.giveBack(first.at);
    return Response.json(tries.filter((t) => t.isAllowed).length);
  },
};
