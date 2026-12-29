import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// 03:30 UTC = 9:00 in India: remind owners about requirement follow-ups due.
crons.cron("requirement follow-up reminders", "30 3 * * *", internal.tracker.sendFollowUpReminders, {});
// 03:35 UTC = 9:05 in India: remind owners about outreach follow-ups due.
crons.cron("outreach follow-up reminders", "35 3 * * *", internal.outreach.sendFollowUpReminders, {});
// 03:00 UTC Monday = 8:30 Monday in India: weekly payments prospecting
// (finds bank decision-makers with work emails; capped in credits).
crons.cron("weekly payments prospecting", "0 3 * * 1", internal.prospecting.weeklyStart, {});

export default crons;
