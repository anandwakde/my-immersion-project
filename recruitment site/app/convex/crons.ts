import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// 03:30 UTC = 9:00 in India: remind owners about requirement follow-ups due.
crons.cron("requirement follow-up reminders", "30 3 * * *", internal.tracker.sendFollowUpReminders, {});

export default crons;
