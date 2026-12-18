import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// 03:30 UTC = 9:00 in India: remind owners about requirement follow-ups due.
crons.cron("requirement follow-up reminders", "30 3 * * *", internal.tracker.sendFollowUpReminders, {});
// 03:35 UTC = 9:05 in India: remind owners about outreach follow-ups due.
crons.cron("outreach follow-up reminders", "35 3 * * *", internal.outreach.sendFollowUpReminders, {});

export default crons;
