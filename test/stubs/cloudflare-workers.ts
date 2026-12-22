// Stand-in for the "cloudflare:workers" module, which only exists inside
// workerd. vitest.config.ts aliases it here. A Durable Object class only
// needs its ctx and env from the base class.
export class DurableObject<E = unknown> {
  constructor(
    protected ctx: DurableObjectState,
    protected env: E
  ) {}
}
