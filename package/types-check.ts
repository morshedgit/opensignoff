// Issue #132: the package's hand-written worker/index.d.ts must describe
// worker/embed.ts. `tsc -p .` (part of `npm test`) fails here when either
// changes without the other. Never bundled or run.
import type * as Declared from "./worker/index.d.ts";
import * as Real from "../worker/embed.ts";

type Env = Declared.EmbedVars & { OS_DB: D1Database };

// Each way round, so neither side can grow an option the other lacks.
export const toDeclared: typeof Declared.opensignoff<Env> = Real.opensignoff<Env>;
export const toReal: typeof Real.opensignoff<Env> = null as unknown as typeof Declared.opensignoff<Env>;
export const options: Declared.OpensignoffOptions<Env> = null as unknown as Real.OpensignoffOptions<Env>;
export const realOptions: Real.OpensignoffOptions<Env> = null as unknown as Declared.OpensignoffOptions<Env>;
export const cron: typeof Declared.KERNEL_CRON = Real.KERNEL_CRON;
export const headers: typeof Declared.SHELL_HEADERS = Real.SHELL_HEADERS;

// Optional options are assignable either way when one side lacks them, so
// compare the option names and each option's type too.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type D = Declared.OpensignoffOptions<Env>;
type R = Real.OpensignoffOptions<Env>;
export const sameOptionNames: Same<keyof D, keyof R> = true;
export const sameOptionTypes: { [K in keyof D & keyof R]-?: Same<D[K], R[K]> } = { site: true, local: true, scheduled: true };
// Issue #361: callInbound and its types, each way round.
export const sameCallInbound: Same<typeof Declared.callInbound<Env>, typeof Real.callInbound<Env>> = true;
export const sameCallOptions: Same<Declared.CallInboundOptions, Real.CallInboundOptions> = true;
// Issue #368: the token for a form on the site's own page.
export const sameFormToken: Same<typeof Declared.inboundFormToken<Env>, typeof Real.inboundFormToken<Env>> = true;
export const sameCallAnswer: Same<Declared.CallInboundAnswer, Real.CallInboundAnswer> = true;
export const sameJson: Same<Declared.JsonValue, import("../contract/v0/types.ts").JsonValue> = true;
export const sameVars: Same<Declared.EmbedVars, import("../worker/kernel/host-dispatch.ts").EmbedVars> = true;
