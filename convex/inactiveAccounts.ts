/**
 * Inactive accounts (Discogs audit D-06 / Q6, decided 2026-12-09): after 12
 * months without use, delete what an account got FROM Discogs: its caches,
 * its OAuth token, and its login sessions. What the person made here
 * (verdicts, plays, sessions, priorities, follows, settings) stays, so
 * logging in again and syncing puts everything back.
 *
 * This deletes real people's data on a timer, so:
 *   - It is OFF unless `HG_INACTIVE_CLEANUP` says otherwise. "report" logs
 *     what it would clear and writes nothing; "clear" does it; unset or
 *     anything else does nothing.
 *   - "clear" also needs HG_EVERY_COPY on (see clearingEnabled).
 *   - The price drip's account and the admins are never touched.
 *   - Every step decides again, inside its own transaction, whether it may
 *     go on: the switch, the protected names, and when the account was last
 *     used. Logging in inserts a session row the step has read, so Convex
 *     serializes the two: a step either lands before the login or sees it
 *     and stops.
 *
 * Shape: `run` (the monthly cron, also runnable by hand) is an action that
 * finds the accounts that are due and drives `clearStep` for at most
 * MAX_ACCOUNTS_PER_RUN of them. Each step is one transaction of at most
 * CLEAR_BATCH deletes, the same reasoning as USER_DATA_TABLES in users.ts.
 * Stopping anywhere is safe: the token goes in the first step, the sessions
 * (the evidence of when the account was last used) go in the last, and an
 * unfinished account is simply due again on the next run.
 *
 * Everything here is internal. Turning it on: CLAUDE.md, "Inactive accounts".
 */

import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id, TableNames } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { isAdminUsername } from "./admin";
import { everyCopyEnabled } from "./cacheRows";

/** Months without use before an account is cleared. The privacy policy states
 *  this number; change them together. */
export const INACTIVE_MONTHS = 12;
/** Accounts one run may clear. The rest wait for the next run. */
export const MAX_ACCOUNTS_PER_RUN = 3;
/** Documents one step may delete. Far under the per-mutation limits. */
export const CLEAR_BATCH = 1000;
/** following_feed rows carry up to 100 releases each, so smaller bites. */
const HEAVY_ROW_BATCH = 100;
/** Users read per page while looking for accounts that are due. */
export const SCAN_PAGE_SIZE = 100;
/** Safety valve per account and run. The next run carries on. */
const MAX_STEPS_PER_ACCOUNT = 500;

// ─── The switch ───

export type CleanupMode = "off" | "report" | "clear";

/** Only the exact words turn anything on; a typo is "off". */
export function cleanupMode(raw: string | undefined): CleanupMode {
  const value = raw?.trim().toLowerCase();
  return value === "report" || value === "clear" ? value : "off";
}

/**
 * Whether rows may actually be deleted. "clear" is not enough on its own: with
 * HG_EVERY_COPY off, the sync keeps one copy per release and remembers which
 * one by looking at the cache. Delete the cache and it falls back to the
 * lowest instance id, which may not be the copy the verdict and plays are on.
 * With it on, every copy comes back under its own instance id.
 */
function clearingEnabled(): boolean {
  return (
    cleanupMode(process.env.HG_INACTIVE_CLEANUP) === "clear" &&
    everyCopyEnabled(process.env.HG_EVERY_COPY)
  );
}

/** The drip's account (its token prices everyone's releases) and the admins. */
function isProtected(username: string): boolean {
  const drip = process.env.HG_DRIP_USERNAME?.trim().toLowerCase();
  return username.trim().toLowerCase() === drip || isAdminUsername(username);
}

// ─── When was it last used? ───

type SessionTimes = { created_at: number; last_seen_at?: number };
type UserTimes = { created_at?: number; last_synced_at?: number; session_created_at?: number };

/**
 * The newest sign of use: any login session (expired ones too, since they
 * still say when the account was last used), the last sync, or the account's
 * creation. Null when nothing usable says.
 */
export function lastUsedAt(user: UserTimes, sessions: SessionTimes[]): number | null {
  const signs = [
    user.created_at,
    user.last_synced_at,
    user.session_created_at, // the legacy single-token login
    ...sessions.flatMap((s) => [s.created_at, s.last_seen_at]),
  ].filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t > 0);
  return signs.length ? Math.max(...signs) : null;
}

/** The moment an account becomes inactive: 12 calendar months (UTC) after its
 *  last use. Calendar months, not 365 days, so a leap year can't make it a
 *  day early. */
export function inactiveFrom(lastUsed: number): number {
  const d = new Date(lastUsed);
  d.setUTCMonth(d.getUTCMonth() + INACTIVE_MONTHS);
  return d.getTime();
}

type Verdict = "protected" | "unknown" | "active" | "cleared" | "due";

async function judge(
  ctx: QueryCtx,
  user: Doc<"users">
): Promise<{ verdict: Verdict; lastUsed: number | null; sessions: Doc<"auth_sessions">[] }> {
  const sessions = await ctx.db
    .query("auth_sessions")
    .withIndex("by_username", (q) => q.eq("discogs_username", user.discogs_username))
    .collect();
  const lastUsed = lastUsedAt(user, sessions);
  const verdict = ((): Verdict => {
    if (isProtected(user.discogs_username)) return "protected";
    if (lastUsed === null) return "unknown";
    // Negated so an unrepresentable date (NaN) reads as active, never as due.
    if (!(Date.now() >= inactiveFrom(lastUsed))) return "active";
    // A stored token means they logged in again after an earlier clear.
    if (user.discogs_cleared?.done && !user.access_token) return "cleared";
    return "due";
  })();
  return { verdict, lastUsed, sessions };
}

/**
 * True from the moment a clear starts until the next completed sync: the
 * collection cache is missing or partial and says nothing about what the
 * person owns. stacks.getShared uses it, so a shared link doesn't show an
 * empty or half-empty session.
 */
export function isCacheCleared(user: Pick<Doc<"users">, "discogs_cleared" | "last_synced_at">): boolean {
  if (!user.discogs_cleared) return false;
  return (user.last_synced_at ?? 0) <= user.discogs_cleared.at;
}

// ─── What goes ───

type CacheTable = {
  name: TableNames;
  cap: number;
  rows: (ctx: QueryCtx, username: string, n: number) => Promise<{ _id: Id<TableNames> }[]>;
};

/** The caches filled from Discogs, each read only under the account's own
 *  name. Someone else's cache OF this account is theirs and stays. */
const CACHE_TABLES: CacheTable[] = [
  {
    name: "collection",
    cap: CLEAR_BATCH,
    rows: (ctx, u, n) =>
      ctx.db.query("collection").withIndex("by_username", (q) => q.eq("discogsUsername", u)).take(n),
  },
  {
    name: "wantlist",
    cap: CLEAR_BATCH,
    rows: (ctx, u, n) =>
      ctx.db.query("wantlist").withIndex("by_username", (q) => q.eq("discogs_username", u)).take(n),
  },
  {
    name: "collection_removals",
    cap: CLEAR_BATCH,
    rows: (ctx, u, n) =>
      ctx.db
        .query("collection_removals")
        .withIndex("by_username_and_removedAt", (q) => q.eq("discogsUsername", u))
        .take(n),
  },
  {
    name: "following_feed",
    cap: HEAVY_ROW_BATCH,
    rows: (ctx, u, n) =>
      ctx.db.query("following_feed").withIndex("by_follower", (q) => q.eq("follower_username", u)).take(n),
  },
  {
    name: "followed_items",
    cap: CLEAR_BATCH,
    rows: (ctx, u, n) =>
      ctx.db
        .query("followed_items")
        .withIndex("by_follower_followed", (q) => q.eq("follower_username", u))
        .take(n),
  },
];

/**
 * The first step's writes: the token, and every Discogs value on the user row.
 * `last_synced_at` and `created_at` stay, because they say when the account
 * was last used. The counts go so that a person who returns halfway through
 * gets a full sync from both apps' launch probes, whatever is left cached.
 */
async function beginClear(ctx: MutationCtx, user: Doc<"users">) {
  await ctx.db.patch(user._id, {
    access_token: undefined,
    token_secret: undefined,
    discogs_avatar_url: undefined,
    collection_value: undefined,
    collection_value_synced_at: undefined,
    last_collection_count: undefined,
    last_wantlist_count: undefined,
    collection_private: undefined,
    wantlist_private: undefined,
    discogs_cleared: { at: Date.now(), done: false },
  });
  // The follows stay. Their "cached at" stamp goes with the cache it
  // describes, or a followed profile would open as an empty collection
  // instead of loading.
  const follows = await ctx.db
    .query("following")
    .withIndex("by_username", (q) => q.eq("discogs_username", user.discogs_username))
    .collect();
  for (const f of follows) {
    if (f.collection_synced_at !== undefined) {
      await ctx.db.patch(f._id, { collection_synced_at: undefined });
    }
  }
}

/**
 * One transaction of one account's clear. "more": call again. "done": it's
 * cleared. "stopped": it may not be cleared (any more), and nothing was
 * written.
 */
export const clearStep = internalMutation({
  args: { userId: v.id("users") },
  handler: async (
    ctx,
    args
  ): Promise<{ result: "more" | "done" | "stopped"; reason?: string; deleted: number }> => {
    const stopped = (reason: string) => ({ result: "stopped" as const, reason, deleted: 0 });
    if (!clearingEnabled()) return stopped("switched off");
    const user = await ctx.db.get(args.userId);
    if (!user) return stopped("account deleted");
    const { verdict, sessions } = await judge(ctx, user);
    if (verdict !== "due") return stopped(verdict);

    if (user.access_token !== undefined || user.token_secret !== undefined || !user.discogs_cleared) {
      await beginClear(ctx, user);
    }

    let budget = CLEAR_BATCH;
    for (const table of CACHE_TABLES) {
      const want = Math.min(budget, table.cap);
      const rows = await table.rows(ctx, user.discogs_username, want);
      for (const row of rows) await ctx.db.delete(row._id);
      budget -= rows.length;
      // A full bite means there may be more, or the budget is spent.
      if (rows.length === want) return { result: "more", deleted: CLEAR_BATCH - budget };
    }

    // Every cache was seen empty in this transaction. The sessions go last:
    // until here they are what says the account is inactive.
    for (const s of sessions) await ctx.db.delete(s._id);
    const started = (await ctx.db.get(user._id))?.discogs_cleared?.at ?? Date.now();
    await ctx.db.patch(user._id, {
      session_token: undefined,
      session_created_at: undefined,
      discogs_cleared: { at: started, done: true },
    });
    return { result: "done", deleted: CLEAR_BATCH - budget };
  },
});

// ─── Finding and reporting ───

type Account = { userId: Id<"users">; username: string; verdict: Verdict; lastUsed: number | null };

/** A page of accounts with the verdict on each. Read-only. */
export const scanPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args): Promise<{ accounts: Account[]; cursor: string | null }> => {
    const page = await ctx.db
      .query("users")
      .withIndex("by_username")
      .paginate({ numItems: SCAN_PAGE_SIZE, cursor: args.cursor });
    const accounts: Account[] = [];
    for (const user of page.page) {
      const { verdict, lastUsed } = await judge(ctx, user);
      accounts.push({ userId: user._id, username: user.discogs_username, verdict, lastUsed });
    }
    return { accounts, cursor: page.isDone ? null : page.continueCursor };
  },
});

/** How much a clear would delete, per table. Counts stop at the table's batch
 *  size ("1000+"). Read-only. */
export const countCached = internalQuery({
  args: { username: v.string() },
  handler: async (ctx, args): Promise<string> => {
    const parts: string[] = [];
    for (const table of CACHE_TABLES) {
      const n = (await table.rows(ctx, args.username, table.cap)).length;
      parts.push(`${table.name} ${n}${n === table.cap ? "+" : ""}`);
    }
    return parts.join(", ");
  },
});

const day = (t: number | null) => (t === null ? "unknown" : new Date(t).toISOString().slice(0, 10));
const LOG = "[inactiveAccounts]";

type Summary = {
  mode: CleanupMode;
  checked: number;
  /** Inactive and not yet cleared, longest unused first. */
  due: string[];
  cleared: string[];
  /** The next account to become inactive, if nobody uses it before then. */
  next: { username: string; on: string } | null;
};

/**
 * The monthly run. By hand: `npx convex run inactiveAccounts:run`. Does what
 * HG_INACTIVE_CLEANUP says and returns a summary of it.
 */
export const run = internalAction({
  args: {},
  handler: async (ctx): Promise<Summary> => {
    const raw = process.env.HG_INACTIVE_CLEANUP;
    let mode = cleanupMode(raw);
    if (mode === "off") {
      if (raw?.trim()) console.warn(`${LOG} HG_INACTIVE_CLEANUP is not "report" or "clear"; doing nothing`);
      return { mode, checked: 0, due: [], cleared: [], next: null };
    }
    if (mode === "clear" && !clearingEnabled()) {
      console.warn(`${LOG} HG_EVERY_COPY is off, so verdicts could come back on the wrong copy; reporting only`);
      mode = "report";
    }

    const accounts: Account[] = [];
    let cursor: string | null = null;
    do {
      const page: { accounts: Account[]; cursor: string | null } = await ctx.runQuery(
        internal.inactiveAccounts.scanPage,
        { cursor }
      );
      accounts.push(...page.accounts);
      cursor = page.cursor;
    } while (cursor !== null);

    const byLastUse = (a: Account, b: Account) => (a.lastUsed ?? 0) - (b.lastUsed ?? 0);
    const due = accounts.filter((a) => a.verdict === "due").sort(byLastUse);
    const nextUp = accounts.filter((a) => a.verdict === "active").sort(byLastUse)[0];
    const count = (verdict: Verdict) => accounts.filter((a) => a.verdict === verdict).length;
    console.log(
      `${LOG} ${mode}: ${accounts.length} accounts, ${due.length} due, ${count("active")} active, ` +
        `${count("cleared")} already cleared, ${count("protected")} protected, ${count("unknown")} with no sign of use`
    );

    const cleared: string[] = [];
    for (const account of due.slice(0, MAX_ACCOUNTS_PER_RUN)) {
      const who = `@${account.username}, last used ${day(account.lastUsed)}`;
      if (mode === "report") {
        const counts: string = await ctx.runQuery(internal.inactiveAccounts.countCached, {
          username: account.username,
        });
        console.log(`${LOG} would clear ${who}: token, logins, ${counts}`);
        continue;
      }
      // One account's failure mustn't keep the others waiting a month.
      try {
        let deleted = 0;
        let outcome = "unfinished; the next run carries on";
        for (let i = 0; i < MAX_STEPS_PER_ACCOUNT; i++) {
          const step: { result: "more" | "done" | "stopped"; reason?: string; deleted: number } =
            await ctx.runMutation(internal.inactiveAccounts.clearStep, { userId: account.userId });
          deleted += step.deleted;
          if (step.result === "more") continue;
          if (step.result === "done") cleared.push(account.username);
          outcome = step.result === "done" ? "cleared" : `stopped (${step.reason})`;
          break;
        }
        console.log(`${LOG} ${who}: ${outcome}, ${deleted} cached rows deleted`);
      } catch (e) {
        console.error(`${LOG} ${who}: failed; the next run carries on`, e);
      }
    }
    if (due.length > MAX_ACCOUNTS_PER_RUN) {
      console.log(`${LOG} ${due.length - MAX_ACCOUNTS_PER_RUN} more due, left for later runs`);
    }

    return {
      mode,
      checked: accounts.length,
      due: due.map((a) => a.username),
      cleared,
      next: nextUp?.lastUsed
        ? { username: nextUp.username, on: day(inactiveFrom(nextUp.lastUsed)) }
        : null,
    };
  },
});
