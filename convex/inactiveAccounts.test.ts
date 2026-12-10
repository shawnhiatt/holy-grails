// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest, type TestConvex } from "convex-test";
import { api, internal } from "./_generated/api";
import type { TableNames } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import {
  CLEAR_BATCH,
  cleanupMode,
  inactiveFrom,
  lastUsedAt,
  MAX_ACCOUNTS_PER_RUN,
  SCAN_PAGE_SIZE,
} from "./inactiveAccounts";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

/**
 * Inactive accounts (audit D-06): after 12 months without use, an account's
 * cached Discogs data, token and logins are deleted, and what the person made
 * stays. It deletes real people's data on a timer, so most of these prove what
 * it must NOT do. Never weaken them to make a change pass.
 */

type T = TestConvex<typeof schema>;
const makeT = (): T => convexTest(schema, modules);

const NOW = Date.UTC(2027, 5, 15, 12);
const LAST_USE = Date.UTC(2026, 5, 15, 12); // exactly 12 months before NOW
const LONG_AGO = Date.UTC(2026, 0, 1);
const DAY = 24 * 60 * 60 * 1000;

const TABLES = Object.keys(schema.tables) as TableNames[];
/** Deleted by a clear. `auth_sessions` too, but those are logins, not cache. */
const CACHES = ["collection", "wantlist", "collection_removals", "following_feed", "followed_items"];

const copy = (username: string, releaseId: number, instanceId: number) => ({
  discogsUsername: username,
  releaseId,
  instanceId,
  artist: `Artist ${releaseId}`,
  title: `Title ${releaseId}`,
  year: 1990,
  thumb: "t",
  cover: "c",
  folder: "Uncategorized",
  label: "L",
  catalogNumber: "CAT",
  format: "Vinyl",
  mediaCondition: "",
  sleeveCondition: "",
  notes: "",
  dateAdded: "2024-01-01",
});

const followed = (follower: string, whose: string, id: number) => ({
  follower_username: follower,
  followed_username: whose,
  kind: "collection" as const,
  release_id: id,
  title: "T",
  artist: "A",
  year: 1990,
  cover: "c",
  label: "L",
  dateAdded: "2024-01-01",
});

type Times = { created?: number; synced?: number; sessions?: { created_at: number; last_seen_at?: number }[] };

/** An account with a row in every table, last used at LAST_USE unless told
 *  otherwise. It owns release 1 twice (copies 10 and 11) and release 2 once;
 *  the verdict and the play are on copy 11, the higher of the two. */
async function seedAccount(ctx: MutationCtx, username: string, times: Times = {}) {
  const at = LONG_AGO;
  const { created = LONG_AGO, synced, sessions = [{ created_at: LONG_AGO, last_seen_at: LAST_USE }] } = times;
  const userId = await ctx.db.insert("users", {
    discogs_username: username,
    discogs_avatar_url: "https://img/avatar.jpg",
    access_token: `token-${username}`,
    token_secret: `secret-${username}`,
    session_token: `legacy-${username}`,
    session_created_at: LONG_AGO,
    created_at: created,
    last_synced_at: synced,
    collection_value: "{}",
    collection_value_synced_at: at,
    last_collection_count: 3,
    last_wantlist_count: 1,
    collection_private: false,
    wantlist_private: false,
    shareActivity: true,
  });
  for (const [i, s] of sessions.entries()) {
    await ctx.db.insert("auth_sessions", { session_token: `${username}-${i}`, discogs_username: username, ...s });
  }
  for (const [release, instance] of [[1, 10], [1, 11], [2, 20]]) {
    await ctx.db.insert("collection", copy(username, release, instance));
  }
  await ctx.db.insert("wantlist", {
    discogs_username: username, release_id: 5, title: "W", artist: "A", year: 1990, cover: "c", label: "L", priority: false,
  });
  await ctx.db.insert("collection_removals", { discogsUsername: username, releaseId: 9, instanceId: 90, removedAt: at });
  await ctx.db.insert("following", {
    discogs_username: username, following_username: "friend", followed_at: at, avatar_url: "a", collection_synced_at: at,
  });
  await ctx.db.insert("following_feed", {
    follower_username: username, followed_username: "friend", lastSyncedAt: at, recent_albums: [],
  });
  await ctx.db.insert("followed_items", followed(username, "friend", 1));

  await ctx.db.insert("purge_tags", { discogs_username: username, release_id: 1, instance_id: 11, tag: "cut", tagged_at: at });
  await ctx.db.insert("last_played", { discogs_username: username, release_id: 1, instance_id: 11, played_at: at });
  const stack = { discogs_username: username, created_at: at, last_modified: at };
  await ctx.db.insert("stacks", {
    ...stack, stack_id: "manual", name: "Late night", album_ids: [1, 2], copy_ids: [11, 20], share_id: `share-${username}`,
  });
  await ctx.db.insert("stacks", {
    ...stack, stack_id: "auto", name: "Everything old", album_ids: [], kind: "auto", share_id: `auto-${username}`,
    rule: { match: "all", conditions: [{ field: "year", op: "before", value: 2000 }], sort: "artist-az", rotation: "off" },
  });
  await ctx.db.insert("want_priorities", { discogs_username: username, release_id: 5, is_priority: true });
  await ctx.db.insert("preferences", { discogs_username: username, theme: "dark", hide_purge_indicators: false });
  await ctx.db.insert("bug_reports", {
    discogs_username: username, kind: "bug", message: "m", status: "new", created_at: at, diagnostics: [],
  });
  return userId;
}

const seed = (t: T, username: string, times?: Times) => t.run((ctx) => seedAccount(ctx, username, times));

/** Every row an account owns, by table. With no name, the whole database. */
async function dump(t: T, username?: string) {
  return t.run(async (ctx) => {
    const out: Record<string, Record<string, unknown>[]> = {};
    for (const table of TABLES) {
      const rows = (await ctx.db.query(table).collect()) as Record<string, unknown>[];
      out[table] = rows.filter(
        (r) => !username || [r.discogs_username, r.discogsUsername, r.follower_username].includes(username)
      );
    }
    return out;
  });
}

const run = (t: T) => t.action(internal.inactiveAccounts.run, {});
const step = (t: T, userId: Awaited<ReturnType<typeof seed>>) =>
  t.mutation(internal.inactiveAccounts.clearStep, { userId });
const login = (t: T, username: string) =>
  t.mutation(internal.users.upsert, {
    discogs_username: username,
    discogs_avatar_url: "https://img/new.jpg",
    access_token: "new-token",
    token_secret: "new-secret",
  });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubEnv("HG_INACTIVE_CLEANUP", "clear");
  vi.stubEnv("HG_EVERY_COPY", "1");
  vi.stubEnv("HG_DRIP_USERNAME", "");
  vi.stubEnv("HG_ADMIN_USERNAMES", "");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the 12 months", () => {
  it("clears at exactly 12 months, not a millisecond before", async () => {
    const t = makeT();
    await seed(t, "me");
    vi.setSystemTime(NOW - 1);
    const before = await dump(t);
    expect((await run(t)).due).toEqual([]);
    expect(await dump(t)).toEqual(before);

    vi.setSystemTime(NOW);
    expect((await run(t)).cleared).toEqual(["me"]);
  });

  it("counts calendar months, so a leap year doesn't make it a day early", () => {
    expect(inactiveFrom(Date.UTC(2027, 5, 1))).toBe(Date.UTC(2028, 5, 1)); // 366 days
    expect(inactiveFrom(Date.UTC(2028, 1, 29))).toBe(Date.UTC(2029, 2, 1));
  });

  it.each<[string, Times]>([
    ["a login", { sessions: [{ created_at: LAST_USE + 1 }] }],
    ["a login used since", { sessions: [{ created_at: LONG_AGO, last_seen_at: LAST_USE + 1 }] }],
    [
      "any one of several logins",
      { sessions: [{ created_at: LONG_AGO }, { created_at: LONG_AGO, last_seen_at: LAST_USE + 1 }, { created_at: LONG_AGO }] },
    ],
    ["a sync", { sessions: [], synced: LAST_USE + 1 }],
    ["the account being new", { sessions: [], created: LAST_USE + 1 }],
  ])("%s inside the 12 months keeps the account, alone", async (_name, times) => {
    const t = makeT();
    const userId = await seed(t, "me", times);
    const before = await dump(t);
    expect((await run(t)).due).toEqual([]);
    expect(await step(t, userId)).toMatchObject({ result: "stopped", reason: "active" });
    expect(await dump(t)).toEqual(before);
    // And it was that sign doing it: a moment later the account is due.
    vi.setSystemTime(NOW + 1);
    expect((await run(t)).cleared).toEqual(["me"]);
  });

  it("the legacy single-token login counts too", () => {
    expect(lastUsedAt({ created_at: 5, session_created_at: 9 }, [])).toBe(9);
  });

  it("leaves an account alone when nothing says when it was last used", async () => {
    const t = makeT();
    const userId = await seed(t, "me", { created: 0, sessions: [] });
    await t.run((ctx) => ctx.db.patch(userId, { session_created_at: undefined }));
    const before = await dump(t);
    expect((await run(t)).due).toEqual([]);
    expect(await step(t, userId)).toMatchObject({ result: "stopped", reason: "unknown" });
    expect(await dump(t)).toEqual(before);
    expect(lastUsedAt({ created_at: NaN }, [])).toBeNull();
  });
});

describe("the switch", () => {
  it("only the two exact words turn it on", () => {
    expect(cleanupMode("report")).toBe("report");
    expect(cleanupMode(" Clear ")).toBe("clear");
    for (const raw of [undefined, "", "1", "true", "on", "clera", "clear!", "report,clear"]) {
      expect(cleanupMode(raw)).toBe("off");
    }
  });

  it.each([undefined, "", "1", "on", "clera"])("%j does nothing", async (value) => {
    vi.stubEnv("HG_INACTIVE_CLEANUP", value);
    const t = makeT();
    const userId = await seed(t, "me");
    const before = await dump(t);
    expect(await run(t)).toMatchObject({ mode: "off", checked: 0, due: [], cleared: [] });
    expect(await step(t, userId)).toMatchObject({ result: "stopped" });
    expect(await dump(t)).toEqual(before);
  });

  it("report names the account, the date and the rows, and changes nothing", async () => {
    vi.stubEnv("HG_INACTIVE_CLEANUP", "report");
    const t = makeT();
    const userId = await seed(t, "me");
    await seed(t, "recent", { synced: NOW - 10 * DAY });
    const before = await dump(t);
    expect(await run(t)).toEqual({
      mode: "report",
      checked: 2,
      due: ["me"],
      cleared: [],
      next: { username: "recent", on: "2028-06-05" },
    });
    const logged = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(logged).toContain("would clear @me, last used 2026-06-15");
    expect(logged).toContain("collection 3, wantlist 1");
    expect(logged).not.toContain("token-me");
    expect(await step(t, userId)).toMatchObject({ result: "stopped" });
    expect(await dump(t)).toEqual(before);
  });

  it("clear only reports while HG_EVERY_COPY is off", async () => {
    vi.stubEnv("HG_EVERY_COPY", "");
    const t = makeT();
    const userId = await seed(t, "me");
    const before = await dump(t);
    expect(await run(t)).toMatchObject({ mode: "report", due: ["me"], cleared: [] });
    expect(await step(t, userId)).toMatchObject({ result: "stopped" });
    expect(await dump(t)).toEqual(before);
  });
});

describe("clearing", () => {
  it("deletes the Discogs data, token and logins, and keeps what the person made", async () => {
    const t = makeT();
    await seed(t, "me");
    const before = await dump(t, "me");
    expect((await run(t)).cleared).toEqual(["me"]);
    const after = await dump(t, "me");

    for (const table of [...CACHES, "auth_sessions"]) {
      expect(before[table].length, table).toBeGreaterThan(0);
      expect(after[table], table).toEqual([]);
    }
    for (const table of ["purge_tags", "last_played", "stacks", "want_priorities", "preferences", "bug_reports"]) {
      expect(before[table].length, table).toBeGreaterThan(0);
      expect(after[table], table).toEqual(before[table]);
    }
    // The follow stays; only the stamp describing the deleted cache goes.
    const { collection_synced_at: _stamp, ...follow } = before.following[0];
    expect(after.following).toEqual([follow]);
    // The user row keeps its name, its dates and the sharing answer.
    expect(after.users).toEqual([
      {
        _id: before.users[0]._id,
        _creationTime: before.users[0]._creationTime,
        discogs_username: "me",
        created_at: LONG_AGO,
        shareActivity: true,
        discogs_cleared: { at: NOW, done: true },
      },
    ]);
  });

  it("never touches another account, or its cache of the cleared one", async () => {
    const t = makeT();
    await seed(t, "me");
    await seed(t, "other", { synced: NOW });
    await t.run((ctx) => ctx.db.insert("followed_items", followed("other", "me", 1)));
    const before = await dump(t, "other");
    expect(before.followed_items).toHaveLength(2);
    expect((await run(t)).cleared).toEqual(["me"]);
    expect(await dump(t, "other")).toEqual(before);
  });

  it("never touches the drip's account or an admin, however it is cased", async () => {
    vi.stubEnv("HG_DRIP_USERNAME", " DRIPPER ");
    vi.stubEnv("HG_ADMIN_USERNAMES", "someone, Boss");
    const t = makeT();
    const ids = [await seed(t, "dripper"), await seed(t, "boss")];
    const before = await dump(t);
    expect((await run(t)).due).toEqual([]);
    for (const id of ids) expect(await step(t, id)).toMatchObject({ result: "stopped", reason: "protected" });
    expect(await dump(t)).toEqual(before);
  });

  it("a second run does nothing, that month or any later one", async () => {
    const t = makeT();
    const userId = await seed(t, "me");
    await run(t);
    const before = await dump(t);
    for (const later of [0, 31 * DAY, 800 * DAY]) {
      vi.setSystemTime(NOW + later);
      expect(await run(t)).toMatchObject({ due: [], cleared: [] });
      expect(await step(t, userId)).toMatchObject({ result: "stopped", reason: "cleared" });
    }
    expect(await dump(t)).toEqual(before);
  });

  it("clears a few accounts per run, longest unused first, and the rest next time", async () => {
    const t = makeT();
    const names = Array.from({ length: MAX_ACCOUNTS_PER_RUN + 1 }, (_, i) => `user${i}`);
    for (const [i, name] of names.entries()) {
      await seed(t, name, { sessions: [{ created_at: LAST_USE - i * DAY }] });
    }
    const oldestFirst = [...names].reverse();
    expect(await run(t)).toMatchObject({ due: oldestFirst, cleared: oldestFirst.slice(0, MAX_ACCOUNTS_PER_RUN) });
    expect((await dump(t, names[0])).collection).toHaveLength(3);
    expect((await run(t)).cleared).toEqual([names[0]]);
  });

  it("finds an account past the first page of users", async () => {
    const t = makeT();
    await t.run(async (ctx) => {
      for (let i = 0; i < SCAN_PAGE_SIZE; i++) {
        await ctx.db.insert("users", { discogs_username: `a${i}`, created_at: NOW });
      }
    });
    await seed(t, "zed");
    expect(await run(t)).toMatchObject({ checked: SCAN_PAGE_SIZE + 1, cleared: ["zed"] });
  });
});

describe("a large account", () => {
  const ROWS = Math.ceil(CLEAR_BATCH * 1.3);
  async function seedLarge(t: T) {
    const userId = await seed(t, "me");
    await t.run(async (ctx) => {
      for (let i = 0; i < ROWS; i++) {
        await ctx.db.insert("collection", copy("me", 1000 + i, 10000 + i));
        await ctx.db.insert("followed_items", followed("me", `f${i % 3}`, i));
      }
      for (let i = 0; i < 150; i++) {
        await ctx.db.insert("following_feed", {
          follower_username: "me", followed_username: `f${i}`, lastSyncedAt: LONG_AGO, recent_albums: [],
        });
      }
    });
    return userId;
  }
  const cached = (rows: Awaited<ReturnType<typeof dump>>) => CACHES.reduce((n, table) => n + rows[table].length, 0);

  it("is cleared over several bounded steps in one run", async () => {
    const t = makeT();
    await seedLarge(t);
    expect((await run(t)).cleared).toEqual(["me"]);
    const after = await dump(t, "me");
    expect(cached(after)).toBe(0);
    expect(after.auth_sessions).toEqual([]);
  });

  it("stopped after any step, the token is gone and the next run finishes", async () => {
    const t = makeT();
    const userId = await seedLarge(t);
    const before = cached(await dump(t, "me"));
    expect(await step(t, userId)).toEqual({ result: "more", deleted: CLEAR_BATCH });
    const partway = await dump(t, "me");
    expect(cached(partway)).toBe(before - CLEAR_BATCH);
    expect(partway.users[0].access_token).toBeUndefined();
    expect(partway.auth_sessions).toHaveLength(1); // the evidence goes last

    vi.setSystemTime(NOW + 30 * DAY);
    expect((await run(t)).cleared).toEqual(["me"]);
    const after = await dump(t, "me");
    expect(cached(after)).toBe(0);
    expect(after.users[0].discogs_cleared).toEqual({ at: NOW, done: true });
  });

  it("switching it off stops a run at its next step", async () => {
    const t = makeT();
    const userId = await seedLarge(t);
    await step(t, userId);
    vi.stubEnv("HG_INACTIVE_CLEANUP", "");
    const before = await dump(t);
    expect(await step(t, userId)).toMatchObject({ result: "stopped" });
    expect(await dump(t)).toEqual(before);
  });

  it("someone who logs in mid-run keeps everything from there on", async () => {
    const t = makeT();
    const userId = await seedLarge(t);
    await step(t, userId);
    const { session_token } = await login(t, "me");
    const before = await dump(t);
    expect(await step(t, userId)).toMatchObject({ result: "stopped", reason: "active", deleted: 0 });
    expect((await run(t)).due).toEqual([]);
    expect(await dump(t)).toEqual(before);

    // Their new token works, and the missing counts make both apps' launch
    // probes run a full sync over the half-empty cache.
    expect(await t.query(internal.discogsHelpers.getUserCredentials, { sessionToken: session_token })).toEqual({
      username: "me", access_token: "new-token", token_secret: "new-secret",
    });
    const me = await t.query(api.users.getMe, { sessionToken: session_token });
    expect(me.last_collection_count).toBeUndefined();
    expect(me.last_wantlist_count).toBeUndefined();
    // Half a session is no better than none on the shared page.
    expect(await t.query(api.stacks.getShared, { share_id: "share-me" })).toBeNull();
  });
});

describe("readers of the token", () => {
  it("a session without a stored token is told to sign in again", async () => {
    const t = makeT();
    await t.run(async (ctx) => {
      await ctx.db.insert("users", { discogs_username: "me", created_at: NOW });
      await ctx.db.insert("auth_sessions", { session_token: "tok", discogs_username: "me", created_at: NOW });
    });
    await expect(t.query(internal.discogsHelpers.getUserCredentials, { sessionToken: "tok" })).rejects.toThrow("Unauthorized");
  });

  it("the price drip skips its run", async () => {
    const t = makeT();
    await t.run((ctx) => ctx.db.insert("users", { discogs_username: "me", created_at: NOW }));
    expect(await t.query(internal.discogsHelpers.getDripCredentials, { username: "me" })).toBeNull();
  });

  it("the old logins, legacy one included, no longer open the account", async () => {
    const t = makeT();
    await seed(t, "me");
    await run(t);
    for (const sessionToken of ["me-0", "legacy-me"]) {
      expect(await t.query(api.users.getLatestUser, { sessionToken })).toBeNull();
    }
  });
});

describe("coming back", () => {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json", "X-Discogs-Ratelimit-Remaining": "60" },
    });
  const info = (id: number) => ({
    id, title: `Title ${id}`, year: 1990, artists: [{ name: `Artist ${id}`, anv: "" }],
    labels: [{ name: "L", catno: "CAT" }], formats: [{ name: "Vinyl", qty: "1" }], cover_image: "c", thumb: "t",
  });
  const owned = [[1, 10], [1, 11], [2, 20]].map(([id, instance_id]) => ({
    id, instance_id, rating: 0, date_added: "2024-01-01T00:00:00-08:00", basic_information: info(id),
  }));

  /** Discogs still has the same three copies and one want. */
  function stubDiscogs() {
    vi.stubEnv("DISCOGS_CONSUMER_KEY", "key");
    vi.stubEnv("DISCOGS_CONSUMER_SECRET", "secret");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/collection/folders")) return json({ folders: [{ id: 0, name: "All", count: 3 }, { id: 1, name: "Uncategorized", count: 3 }] });
        if (url.includes("/collection/fields")) return json({ fields: [] });
        if (url.includes("/collection/folders/1/releases")) return json({ pagination: { pages: 1, page: 1, items: 3 }, releases: owned });
        if (url.includes("/wants")) return json({ pagination: { pages: 1, page: 1, items: 1 }, wants: [{ id: 5, date_added: "2024-01-01T00:00:00-08:00", basic_information: info(5) }] });
        if (url.includes("/collection/value")) return json({ minimum: "$1", median: "$2", maximum: "$3" });
        return json({ username: "me", num_collection: 3, num_wantlist: 1 });
      })
    );
  }

  it("a login and a sync put verdicts, plays, sessions and shared links back in place", async () => {
    const t = makeT();
    await seed(t, "me");
    const made = async () => {
      const { purge_tags, last_played, stacks, want_priorities } = await dump(t, "me");
      return { purge_tags, last_played, stacks, want_priorities };
    };
    const shared = async () => ({
      manual: await t.query(api.stacks.getShared, { share_id: "share-me" }),
      auto: await t.query(api.stacks.getShared, { share_id: "auto-me" }),
    });
    const madeBefore = await made();
    const sharedBefore = await shared();
    expect(sharedBefore.manual!.albums.map((a) => a.title)).toEqual(["Title 1", "Title 2"]);
    expect(sharedBefore.auto!.albums).toHaveLength(3);

    await run(t);
    // Same answer as a revoked or unknown link: "no longer shared".
    expect(await shared()).toEqual({ manual: null, auto: null });

    vi.setSystemTime(NOW + 40 * DAY);
    const { session_token: sessionToken, is_new } = await login(t, "me");
    expect(is_new).toBe(false);
    expect(await shared()).toEqual({ manual: null, auto: null }); // not synced yet

    stubDiscogs();
    const result = await t.action(api.discogs.syncSelf, { sessionToken });
    expect(result).toMatchObject({ albumCount: 3, wantCount: 1, needsReconnect: false });

    const after = await dump(t, "me");
    expect(after.collection.map((r) => r.instanceId)).toEqual([10, 11, 20]);
    expect(after.collection_removals).toEqual([]);
    expect(await made()).toEqual(madeBefore);
    // Nothing points at a copy that isn't there, and the rule engine, which
    // folds verdicts and plays onto copies, finds them on copy 11 alone.
    const orphans = await t.query(internal.copyMigration.orphans, { username: "me" });
    expect(orphans.purgeTags).toEqual({ total: 1, releaseOnly: [], missingCopy: [] });
    expect(orphans.plays).toMatchObject({ total: 1, releaseOnly: 0, missingCopy: 0 });
    expect(orphans.sessions).toEqual([]);
    for (const condition of [
      { field: "purgeTag", op: "is", value: "cut" },
      { field: "playCount", op: "atLeast", value: 1 },
    ]) {
      const { copyIds } = await t.query(api.stacks.previewRule, {
        sessionToken,
        rule: { match: "all", conditions: [condition], sort: "artist-az", rotation: "off" },
      });
      expect(copyIds, condition.field).toEqual([11]);
    }
    expect(await shared()).toEqual(sharedBefore);

    // Active again, so the next runs leave it alone...
    const rebuilt = await dump(t);
    expect((await run(t)).due).toEqual([]);
    expect(await dump(t)).toEqual(rebuilt);
    // ...until another 12 months go by.
    vi.setSystemTime(inactiveFrom(NOW + 40 * DAY));
    expect((await run(t)).cleared).toEqual(["me"]);
    expect(await made()).toEqual(madeBefore);
    expect(await shared()).toEqual({ manual: null, auto: null });
  });
});
