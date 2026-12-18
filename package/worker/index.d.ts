// Types for `opensignoff/worker`, the embedded-mode dispatcher (docs/embed.md
// sections 4.4 and 5). Hand-written, because the kernel's own types reach
// modules the package does not ship. package/types-check.ts fails `npm test`
// when worker/embed.ts and this file disagree.

// The site's own handler, for example the adapter's cf() helper.
export type Handler<E> = (request: Request, env: E, ctx: ExecutionContext) => Response | Promise<Response>;
export type ScheduledHandler<E> = (controller: ScheduledController, env: E, ctx: ExecutionContext) => void | Promise<void>;

// The vars and the binding the dispatcher reads from the site's env.
export type EmbedVars = {
  OS_APP_HOST?: string;
  OS_PUBLIC_ORIGIN?: string;
  OS_PUBLIC_ALIASES?: string;
  ASSETS?: Fetcher;
};

// The local hosts under astro dev (docs/embed.md section 4.5); null in every build.
export type LocalHosts = { appHost: string; publicOrigin: string };

export type OpensignoffOptions<E> = {
  site: Handler<E>;
  local?: LocalHosts | null;
  scheduled?: ScheduledHandler<E>;
};

export declare function opensignoff<E extends EmbedVars>(options: OpensignoffOptions<E>): {
  fetch(request: Request, env: E, ctx: ExecutionContext): Promise<Response>;
  scheduled(controller: ScheduledController, env: E, ctx: ExecutionContext): Promise<void>;
};

// Issue #361: a plugin's inbound action, called in-process by the site's own
// server code in the same deploy, without a key (docs/embed.md section 5.4).
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type CallInboundOptions = {
  // "POST" (the default) or "GET". A GET sends no body.
  method?: "GET" | "POST";
  // As Idempotency-Key on a key call: a repeat within 24 hours gets the
  // stored answer without the action running again.
  idempotencyKey?: string;
  // The visitor's request the site is answering. Pass it: only its
  // cf-connecting-ip is read, to limit each visitor (10 a minute) and give
  // the plugin `client`. Without it all calls share the plugin's limit.
  request?: Request;
};
// The answer a key call gets: status, JSON body (null when none), headers.
export type CallInboundAnswer = { status: number; body: JsonValue; headers: Record<string, string> };
// `env` is the Worker's own env (import { env } from "cloudflare:workers");
// `path` is the rest of the address after /_os/h/<plugin>, such as "/contact-form".
export declare function callInbound<E extends object>(env: E, plugin: string, path: string, body?: JsonValue, options?: CallInboundOptions): Promise<CallInboundAnswer>;
// Issue #368: a token for a form on the site's own page that a visitor's
// browser sends to a plugin without a key, as the hidden field _os_t (with
// an empty honeypot field _os_hp). For that plugin and path, once, from 3
// seconds to 2 hours after it was made.
export declare function inboundFormToken<E extends object>(env: E, plugin: string, path: string): Promise<string>;

// The kernel's own cron expression; a site cron never runs the kernel's work.
export declare const KERNEL_CRON: string;
// The headers the dispatcher sets on every shell answer.
export declare const SHELL_HEADERS: Readonly<Record<string, string>>;
