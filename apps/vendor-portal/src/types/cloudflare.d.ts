/** The one thing the portal uses of the Workers runtime's own module (no types package here). */
declare module "cloudflare:workers" {
  export class DurableObject {
    constructor(ctx: unknown, env: unknown);
    protected readonly ctx: { readonly storage: unknown };
  }
}
