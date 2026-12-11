/**
 * Detects the one error class that means "this tab is running an older build
 * than the backend it is talking to."
 *
 * The failure mode this exists for: a Convex deploy lands while an installed
 * PWA is still serving its previous precache. The old client calls a function
 * whose validator or name has since changed, Convex rejects it, `useQuery`
 * throws the rejection during render, and the root ErrorBoundary catches it.
 * Nothing is actually broken — the client just needs the build that matches.
 * Force-closing the PWA fixed it only because that let the waiting service
 * worker take over; `recoverFromStaleBuild` in pwa-update.ts does the same
 * thing without the user having to know that.
 *
 * Matching is on message text because that is all the client gets: Convex
 * relays the server's `errorMessage` string (see QueryFailed handling in
 * convex/browser/sync/remote_query_set) with no machine-readable code for
 * "your client is out of date". The patterns below are therefore deliberately
 * narrow — a false positive costs a needless reload, so nothing generic like
 * "server error" belongs here.
 */

/** Substrings that only appear when client and server disagree about the API. */
const STALE_BUILD_PATTERNS = [
  // Convex: the client called a function this deployment no longer publishes.
  "could not find public function",
  "could not find function",
  // Convex: the function exists, but its argument validator has moved on.
  "argumentvalidationerror",
  "is not in the validator",
  "missing the required field",
  // Vite: a lazy chunk (Insights, album detail, Look It Up) whose hashed
  // filename is gone from the deploy. The last two are what a browser says
  // when it gets index.html back in place of the missing .js.
  "failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "importing a module script failed",
  "expected a javascript module script",
];

/**
 * True when `err` says the running build no longer matches the backend, and a
 * reload onto the current build should therefore fix it.
 */
export function isStaleBuildError(err: unknown): boolean {
  const message = staleErrorMessage(err);
  if (!message) return false;
  const haystack = message.toLowerCase();
  return STALE_BUILD_PATTERNS.some((pattern) => haystack.includes(pattern));
}

/** Pulls a message out of the several shapes a thrown value arrives in. */
function staleErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return `${err.message}\n${err.stack ?? ""}`;
  if (err && typeof err === "object" && "message" in err) {
    const { message } = err as { message: unknown };
    return typeof message === "string" ? message : "";
  }
  return "";
}

/**
 * The redacted case. Production Convex replaces every server error message
 * with "Server Error", so a deleted function (DW-04e removed
 * `collection:getByUsername`) reaches an old tab as
 * `[CONVEX Q(collection:getByUsername)] Server Error`: none of the patterns
 * above can match it, and it is indistinguishable from a real server bug.
 *
 * So the boundary asks the deploy instead of the message: is the index.html
 * being served right now pointing at a different entry script than the one
 * this tab booted from? Only a positive "yes, it's a different build" answers
 * true. A network failure, a missing script tag, or dev mode (where both say
 * /src/main.tsx) all answer false, so a real server error on the current build
 * still lands on the trace and still gets reported.
 *
 * The fetch carries a throwaway query string as well as `cache: "no-store"`:
 * the service worker precaches `/index.html` and would otherwise answer with
 * the same stale copy this tab is running. Workbox's precache only ignores
 * utm_* and fbclid params, so `?build-check=` misses it and goes to the
 * network, where vercel.json already serves index.html uncached.
 */
export async function isNewerBuildDeployed(
  deps: {
    fetchHtml?: () => Promise<string>;
    runningEntry?: () => string | null;
  } = {}
): Promise<boolean> {
  const fetchHtml = deps.fetchHtml ?? fetchLiveIndexHtml;
  const runningEntry = deps.runningEntry ?? runningEntryScript;
  try {
    const running = runningEntry();
    if (!running) return false;
    const live = entryScriptFromHtml(await fetchHtml());
    if (!live) return false;
    return entryPath(live) !== entryPath(running);
  } catch {
    return false;
  }
}

/** The `src` of the first module script in an HTML document, or null. */
export function entryScriptFromHtml(html: string): string | null {
  for (const match of html.matchAll(/<script\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/\btype\s*=\s*["']module["']/i.test(tag)) continue;
    const src = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    if (src) return src[1];
  }
  return null;
}

/** Compares by pathname so "/assets/x.js" and "https://host/assets/x.js" agree. */
function entryPath(src: string): string {
  try {
    return new URL(src, "https://holygrails.invalid/").pathname;
  } catch {
    return src;
  }
}

function runningEntryScript(): string | null {
  if (typeof document === "undefined") return null;
  const script = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
  return script?.getAttribute("src") ?? null;
}

async function fetchLiveIndexHtml(): Promise<string> {
  const res = await fetch(`/index.html?build-check=${Date.now()}`, {
    cache: "no-store",
    credentials: "same-origin",
  });
  if (!res.ok) throw new Error(`index.html ${res.status}`);
  return res.text();
}
