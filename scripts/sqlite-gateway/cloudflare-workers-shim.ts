/**
 * Minimal `cloudflare:workers` compatibility shim used only when bundling the
 * standalone Node SQLite gateway via esbuild.
 */
export class DurableObject<TEnv = unknown> {
  protected readonly ctx: DurableObjectState;
  protected readonly env: TEnv;

  constructor(ctx: DurableObjectState, env: TEnv) {
    this.ctx = ctx;
    this.env = env;
  }
}

export const env: Record<string, unknown> = process.env;
