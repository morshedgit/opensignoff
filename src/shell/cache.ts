// The shell's one client cache (issue #331). What every page reads around
// itself (the plugins and their screen definitions, the kinds, the business
// name, the appearance, the approval counts) is kept between routes, so a
// click does not ask for it again. Who is signed in is asked on every page,
// one light read, so a session ended elsewhere (another tab, an expiry)
// shows the sign-in form at once:
// - a value is kept for a short age (15 seconds), then read again;
// - two pages asking at once share one request;
// - any call that is not a known read (a save, an install, a decision, a
//   sign-in) clears the cache before and after it, so a change made here is
//   never hidden by a kept value. A method the cache does not know is taken
//   as a change: a new kernel method can never leave stale data behind;
// - a failure is never kept;
// - when the session ends (any 401 after someone was signed in), the cache
//   is cleared, so the next page asks who is signed in and shows the
//   sign-in form; `ended` is told.
// It knows nothing about any one screen or plugin and holds no DOM: it keys
// a read by the resource (the method and its arguments) and the cache's
// revision, which every change made through it moves on, so a read started
// before a change is never kept as the state after it. The views get the
// cached client from the shell. A plugin's actions (runAction) count as
// changes. Its query actions (runQueries: the actions its manifest calls
// queries) pass through as reads and clear nothing; the kernel does not
// check that a query writes nothing, so a plugin query that does is not
// seen as a change here. Neither is kept.
import { KernelApiError, type KernelClient } from "./client.ts";

export const CACHE_MAX_AGE_MS = 15_000;

// The reads kept between routes.
const KEPT: ReadonlySet<string> = new Set(["listPlugins", "getPluginUi", "listKinds", "getBusinessIdentity", "getAppearance", "approvalCounts"]);

// Reads that are not kept, and calls that change nothing the cache keeps
// (a notice dismissed, a failed frame logged). Every other call clears it.
const PASS: ReadonlySet<string> = new Set([
  "me",
  "kernelContract",
  "listUsers",
  "listMcpTokens",
  "listMcpGrants",
  "oauthConsent",
  "signinOptions",
  "mySignin",
  "signinSettings",
  "getPluginLog",
  "listSenders",
  "listKeptData",
  "listCatalog",
  "listFiles",
  "fileInfo",
  "experiences",
  "experienceFailed",
  "fileBytes",
  "mediaMounts",
  "contactMounts",
  "runQueries",
  "runRelated",
  "listApprovals",
  "listApprovalPage",
  // Issue #351: Settings, Backups reads fresh each time (a run moves on).
  "getBackups",
  "listBackupsAtDestination",
  "getBackupRun",
  "getApproval",
  "getEmailSettings",
  "findContacts",
  "getContact",
  "getContactConsent",
  "listSuppressions",
  "listSuppressionRemovals",
  "listContactDeletions",
  "checkDoNotContact",
  "listDoNotContactRemovals",
  "listThings",
  "getThing",
  "getCards",
  "getSendingLimits",
  "listActivity",
  "activitySummary",
  "dismissNotice",
]);

type Entry = { at: number; value: Promise<unknown> };

export class ClientCache {
  readonly #entries = new Map<string, Entry>();
  #revision = 0;
  readonly #maxAgeMs: number;
  readonly #now: () => number;

  constructor(o: { maxAgeMs?: number; now?: () => number } = {}) {
    this.#maxAgeMs = o.maxAgeMs ?? CACHE_MAX_AGE_MS;
    this.#now = o.now ?? (() => Date.now());
  }

  get<T>(method: string, args: readonly unknown[], load: () => Promise<T>): Promise<T> {
    const key = `${this.#revision}:${method}:${JSON.stringify(args)}`;
    const kept = this.#entries.get(key);
    if (kept && this.#now() - kept.at < this.#maxAgeMs) return kept.value as Promise<T>;
    const entry: Entry = { at: this.#now(), value: load() };
    this.#entries.set(key, entry);
    // A failure is not kept: the next read asks again.
    entry.value.catch(() => {
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
    });
    return entry.value as Promise<T>;
  }

  // How many changes the cache has seen.
  get revision(): number {
    return this.#revision;
  }

  clear(): void {
    this.#revision++;
    this.#entries.clear();
  }
}

// The client every view uses: `client` with the cache in front. `ended`
// runs when a signed-in session turns out to have ended.
export function cachedClient(client: KernelClient, cache: ClientCache, ended: () => void = () => {}): KernelClient {
  let signedIn = false;
  const watch = <T>(p: Promise<T>): Promise<T> =>
    p.catch((err) => {
      if (err instanceof KernelApiError && err.status === 401 && signedIn) {
        signedIn = false;
        cache.clear();
        ended();
      }
      throw err;
    });
  return new Proxy(client, {
    get(target, prop) {
      const value = (target as unknown as Record<PropertyKey, unknown>)[prop];
      if (typeof value !== "function" || typeof prop !== "string") return value;
      const call = (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, args);
      if (KEPT.has(prop)) return (...args: unknown[]) => watch(cache.get(prop, args, () => call(...args) as Promise<unknown>));
      if (PASS.has(prop)) {
        return (...args: unknown[]) => {
          const out = call(...args);
          if (!(out instanceof Promise)) return out;
          return prop === "me" ? watch(out).then((u) => ((signedIn = u !== null && u !== undefined), u)) : watch(out);
        };
      }
      return (...args: unknown[]) => {
        cache.clear();
        const out = call(...args);
        if (!(out instanceof Promise)) return out;
        return watch(out.finally(() => cache.clear()));
      };
    },
  }) as KernelClient;
}
