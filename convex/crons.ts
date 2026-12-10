import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Per-album market-value drip (Spec 6). Runs once a day at a low-traffic hour;
// each run fetches a small batch of stale prices per user (see marketValueDrip
// in convex/discogs.ts), so the ~monthly refresh never competes with a user's
// own sync against the 60/min Discogs budget.
crons.daily(
  "market value drip",
  { hourUTC: 9, minuteUTC: 0 },
  internal.discogs.marketValueDrip
);

// Inactive accounts (audit D-06): after 12 months without use, delete the
// account's cached Discogs data and token. Does nothing unless the
// HG_INACTIVE_CLEANUP env var says "report" or "clear" (inactiveAccounts.ts).
crons.monthly(
  "inactive account cleanup",
  { day: 1, hourUTC: 10, minuteUTC: 0 },
  internal.inactiveAccounts.run
);

export default crons;
