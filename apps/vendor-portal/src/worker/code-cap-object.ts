import { DurableObject } from "cloudflare:workers";

import { type CapStorage, CodeCap, type Try } from "./code-cap";

/**
 * VP_CODE_CAP (D-257): one object per signed-in session, named by the SHA-256 of its session id
 * (portal-worker.ts), that counts its wrong codes. The rule is in code-cap.ts; this only gives it
 * the object's storage and alarm. Exported by worker.ts, declared in wrangler.jsonc.
 */
export class CodeCapObject extends DurableObject {
  readonly #cap = new CodeCap(this.ctx.storage as CapStorage);

  take(): Promise<Try> {
    return this.#cap.take();
  }

  giveBack(at: number): void {
    this.#cap.giveBack(at);
  }

  alarm(): Promise<void> {
    return this.#cap.expire();
  }
}
