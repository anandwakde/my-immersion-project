import { defineApp } from "convex/server";
import { v } from "convex/values";
import migrations from "@convex-dev/migrations/convex.config.js";

const app = defineApp({
  env: {
    OPENAI_API_KEY: v.optional(v.string()),
    // Google-search API (serper.dev) used by outreach "Check contacts".
    SERPER_API_KEY: v.optional(v.string()),
    // Firecrawl API key for the weekly payments prospecting (bank and
    // decision-maker search with work emails). Unset = the job does nothing.
    FIRECRAWL_API_KEY: v.optional(v.string()),
    // Optional knobs for that job: banks per week (default 10), credit cap
    // per week (default 80), "1" to pause it, whose list it fills (email of
    // a portal user; default ADMIN_EMAIL), countries (comma-separated codes).
    PROSPECTING_BANKS_PER_WEEK: v.optional(v.string()),
    PROSPECTING_MAX_CREDITS: v.optional(v.string()),
    PROSPECTING_PAUSED: v.optional(v.string()),
    PROSPECTING_OWNER_EMAIL: v.optional(v.string()),
    PROSPECTING_COUNTRIES: v.optional(v.string()),
    ADMIN_EMAIL: v.optional(v.string()),
    RESEND_API_KEY: v.optional(v.string()),
    // The web app's own origin (e.g. https://…vercel.app) — used to build
    // links in emails. Also read by Convex Auth.
    SITE_URL: v.optional(v.string()),
    // "log" records every email in the in-app Email log without sending it
    // (local development and testing); anything else sends for real.
    EMAIL_MODE: v.optional(v.string()),
  },
});
app.use(migrations);

export default app;
