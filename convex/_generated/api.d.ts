/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin from "../admin.js";
import type * as albumFields from "../albumFields.js";
import type * as authHelper from "../authHelper.js";
import type * as bugReports from "../bugReports.js";
import type * as cacheRows from "../cacheRows.js";
import type * as clientConfig from "../clientConfig.js";
import type * as collection from "../collection.js";
import type * as copies from "../copies.js";
import type * as copyMigration from "../copyMigration.js";
import type * as coverIdentity from "../coverIdentity.js";
import type * as coverScans from "../coverScans.js";
import type * as crons from "../crons.js";
import type * as discogs from "../discogs.js";
import type * as discogsHelpers from "../discogsHelpers.js";
import type * as followed_items from "../followed_items.js";
import type * as following from "../following.js";
import type * as following_feed from "../following_feed.js";
import type * as inactiveAccounts from "../inactiveAccounts.js";
import type * as last_played from "../last_played.js";
import type * as marketValue from "../marketValue.js";
import type * as market_values from "../market_values.js";
import type * as minNativeBuild from "../minNativeBuild.js";
import type * as oauth from "../oauth.js";
import type * as oauthCallback from "../oauthCallback.js";
import type * as preferences from "../preferences.js";
import type * as purge_tags from "../purge_tags.js";
import type * as stackRules from "../stackRules.js";
import type * as stacks from "../stacks.js";
import type * as syncStatus from "../syncStatus.js";
import type * as userAgent from "../userAgent.js";
import type * as userProfileOutcome from "../userProfileOutcome.js";
import type * as users from "../users.js";
import type * as vision from "../vision.js";
import type * as want_priorities from "../want_priorities.js";
import type * as wantlist from "../wantlist.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  admin: typeof admin;
  albumFields: typeof albumFields;
  authHelper: typeof authHelper;
  bugReports: typeof bugReports;
  cacheRows: typeof cacheRows;
  clientConfig: typeof clientConfig;
  collection: typeof collection;
  copies: typeof copies;
  copyMigration: typeof copyMigration;
  coverIdentity: typeof coverIdentity;
  coverScans: typeof coverScans;
  crons: typeof crons;
  discogs: typeof discogs;
  discogsHelpers: typeof discogsHelpers;
  followed_items: typeof followed_items;
  following: typeof following;
  following_feed: typeof following_feed;
  inactiveAccounts: typeof inactiveAccounts;
  last_played: typeof last_played;
  marketValue: typeof marketValue;
  market_values: typeof market_values;
  minNativeBuild: typeof minNativeBuild;
  oauth: typeof oauth;
  oauthCallback: typeof oauthCallback;
  preferences: typeof preferences;
  purge_tags: typeof purge_tags;
  stackRules: typeof stackRules;
  stacks: typeof stacks;
  syncStatus: typeof syncStatus;
  userAgent: typeof userAgent;
  userProfileOutcome: typeof userProfileOutcome;
  users: typeof users;
  vision: typeof vision;
  want_priorities: typeof want_priorities;
  wantlist: typeof wantlist;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
